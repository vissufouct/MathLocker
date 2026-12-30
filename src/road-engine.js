/**
 * Core offline driving intelligence engine for Road Companion.
 * Handles GPS accuracy gating, road-segment speed-limit matching (never inferring unknown limits),
 * speeding alerts with tolerance & hysteresis, settlement geofences with hysteresis,
 * route-ahead POI prioritisation with opening-hours disclosure, and alert deduplication.
 */

import {
  haversineMeters,
  initialBearingDeg,
  matchPointToRoute,
  matchRoadSegment,
  rankServicesAhead,
  computeDestinationEstimate,
  findUpcomingSpeedChange,
  findUpcomingSettlementApproach,
  findUpcomingCautionZone,
  findUpcomingBeachEntrances,
} from './geo.js';

export const DEFAULT_SETTINGS = {
  language: 'pt-PT',
  voiceURI: '',
  volume: 1.0,
  rate: 1.0,
  muted: false,
  wakeLockEnabled: true,
  theme: 'auto', // 'auto' | 'light' | 'dark'
  maxAccuracyMeters: 50,
  speedLimitAlerts: true,
  earlySpeedWarning: true,
  earlyWarningMeters: 800,
  cautionZoneAlerts: true,
  speedingAlerts: true,
  speedingToleranceKmh: 5,
  settlementAlerts: true,
  includeVillages: false,
  beachResortAlerts: true,
  poiAlerts: true,
  poiCategories: {
    fuel: true,
    restaurant: true,
    rest_stop: true,
    hospital: true,
    repair: true,
  },
  trafficAlerts: true,
  trafficFlowAlerts: true,
  etaUpdates: false,
  storageLimitMb: 50,
  trafficProvider: 'none', // 'none' | 'tomtom' | 'here' | 'custom'
  trafficApiKey: '',
  trafficFeedUrl: '',
  trafficStaleMinutes: 15,
  trafficRefreshMinutes: 3,
};

export const POI_CATEGORY_LABELS = {
  fuel: 'Petrol station',
  restaurant: 'Restaurant',
  rest_stop: 'Rest stop',
  hospital: 'Hospital / clinic',
  repair: 'Vehicle repair',
};

export const POI_CATEGORY_LABELS_PT = {
  fuel: 'Bomba de combustível',
  restaurant: 'Restaurante',
  rest_stop: 'Área de descanso',
  hospital: 'Hospital ou centro de saúde',
  repair: 'Oficina automóvel',
};

const CAUTION_LABELS_PT = {
  toll: 'Portagem',
  speed_bump: 'Lomba redutora de velocidade',
  speed_camera: 'Radar mapeado',
  school: 'Zona escolar junto à estrada',
  signals: 'Semáforos',
};

export function isPortugueseLang(lang) {
  return String(lang || 'pt-PT').toLowerCase().startsWith('pt');
}

function formatDistSpeech(meters, km, isPt) {
  if (meters < 1000) {
    const rounded = Math.max(50, Math.round(meters / 50) * 50);
    return isPt ? `${rounded} metros` : `${rounded} metres`;
  }
  const kmStr = isPt ? km.toFixed(1).replace('.', ',') : km.toFixed(1);
  return isPt ? `${kmStr} quilómetros` : `${kmStr} kilometres`;
}

export class RoadEngine {
  constructor(options = {}) {
    this.pack = options.pack ?? null;
    this.destination = options.destination ?? this.pack?.destination ?? {
      name: 'Maxixe, Inhambane Province',
      lat: -23.8597,
      lon: 35.3472,
    };
    this.settings = {
      ...DEFAULT_SETTINGS,
      ...(options.settings ?? {}),
      poiCategories: {
        ...DEFAULT_SETTINGS.poiCategories,
        ...(options.settings?.poiCategories ?? {}),
      },
    };
    this.resetTripState();
  }

  setPack(pack) {
    this.pack = pack;
    if (pack?.destination && !this._customDestination) {
      this.destination = pack.destination;
    }
  }

  setDestination(destination) {
    this._customDestination = true;
    this.destination = destination;
  }

  updateSettings(partial) {
    this.settings = {
      ...this.settings,
      ...partial,
      poiCategories: {
        ...this.settings.poiCategories,
        ...(partial.poiCategories ?? {}),
      },
    };
  }

  resetTripState() {
    this.prevFix = null;
    this.recentSpeeds = [];

    // Speed limit confirmation & hysteresis state
    this.confirmedLimitKmh = null;
    this.pendingLimitKmh = null;
    this.pendingLimitCount = 0;
    this.unmappedStreak = 0;
    this.wasKnownLimit = false;

    // Speeding alert state
    this.speedingStreak = 0;
    this.speedingActive = false;
    this.lastSpeedingAlertAt = 0;

    // Settlement geofence hysteresis state
    this.insideSettlements = new Set();
    this.lastSettlementAnnouncedAt = new Map();

    // POI & early-warning announcement deduplication state
    this.announcedPoiAt = new Map();
    this.announcedEarlySpeedAt = new Map();
    this.announcedTownApproachAt = new Map();
    this.announcedCautionAt = new Map();
    this.announcedBeachAt = new Map();

    // Generic alert dedup map (dedupKey -> timestamp)
    this.alertCooldowns = new Map();
  }

  _canEmit(dedupKey, now, cooldownMs) {
    const last = this.alertCooldowns.get(dedupKey);
    if (last != null && now - last < cooldownMs) return false;
    this.alertCooldowns.set(dedupKey, now);
    return true;
  }

  /**
   * Processes one GPS fix and returns a complete snapshot of telemetry, road context, and any new alerts.
   * Purely synchronous and offline — never blocks on network requests.
   */
  processFix(rawFix) {
    const now = rawFix.timestamp ?? Date.now();
    const lat = Number(rawFix.lat);
    const lon = Number(rawFix.lon);
    const accuracy = rawFix.accuracy != null && Number.isFinite(rawFix.accuracy)
      ? Math.max(0, Number(rawFix.accuracy))
      : null;

    const alerts = [];

    // 1. Speed & heading resolution
    let speedKmh = null;
    let speedSource = 'unavailable';
    if (rawFix.speedMps != null && Number.isFinite(rawFix.speedMps) && rawFix.speedMps >= 0) {
      speedKmh = Math.round(rawFix.speedMps * 3.6);
      if (speedKmh < 2) speedKmh = 0;
      speedSource = 'gps';
    } else if (this.prevFix) {
      const dtSec = (now - this.prevFix.timestamp) / 1000;
      const prevAccOk = (this.prevFix.accuracy ?? 999) <= 35;
      const currAccOk = (accuracy ?? 999) <= 35;
      if (dtSec >= 1 && dtSec <= 15 && prevAccOk && currAccOk) {
        const movedM = haversineMeters(this.prevFix.lat, this.prevFix.lon, lat, lon);
        const derivedKmh = (movedM / dtSec) * 3.6;
        if (derivedKmh <= 180) {
          speedKmh = derivedKmh < 3 ? 0 : Math.round(derivedKmh);
          speedSource = 'derived';
        }
      }
    }

    let headingDeg =
      rawFix.headingDeg != null && Number.isFinite(rawFix.headingDeg)
        ? ((rawFix.headingDeg % 360) + 360) % 360
        : null;
    if (headingDeg == null && this.prevFix) {
      const movedM = haversineMeters(this.prevFix.lat, this.prevFix.lon, lat, lon);
      if (movedM >= 12) {
        headingDeg = initialBearingDeg(this.prevFix.lat, this.prevFix.lon, lat, lon);
      } else {
        headingDeg = this.prevFix.headingDeg ?? null;
      }
    }

    if (speedKmh != null) {
      this.recentSpeeds.push(speedKmh);
      if (this.recentSpeeds.length > 8) this.recentSpeeds.shift();
    }
    const smoothedSpeedKmh = this.recentSpeeds.length
      ? this.recentSpeeds.reduce((a, b) => a + b, 0) / this.recentSpeeds.length
      : null;

    // 2. GPS accuracy gating
    const maxAcc = this.settings.maxAccuracyMeters ?? 50;
    let gpsQuality = 'good';
    if (accuracy == null) {
      gpsQuality = 'unknown';
    } else if (accuracy > maxAcc) {
      gpsQuality = 'poor';
    } else if (accuracy > maxAcc * 0.6) {
      gpsQuality = 'moderate';
    }

    const position = { lat, lon, accuracy, speedKmh, speedSource, headingDeg, timestamp: now };

    // 3. Route matching
    const routeMatch = this.pack?.routePoints?.length >= 2
      ? matchPointToRoute(lat, lon, this.pack.routePoints, this.pack.cumDistKm)
      : { onRoute: false, reason: 'no-corridor-pack' };

    const isPt = isPortugueseLang(this.settings.language);

    // 4. Mapped speed limit matching (NEVER infer unknown legal limits)
    let roadMatch = { matched: false, reason: 'no-corridor-pack' };
    let mappedLimitKmh = null;
    let limitStatus = 'unknown';
    let matchedRoadName = null;
    let speeding = false;

    if (!this.pack || !this.pack.roadSegments || this.pack.roadSegments.length === 0) {
      limitStatus = 'no-data';
    } else if (gpsQuality === 'poor') {
      limitStatus = 'uncertain-gps';
      // Suppress uncertain speed alerts; reset pending transition
      this.pendingLimitKmh = null;
      this.pendingLimitCount = 0;
      this.speedingStreak = 0;
      this.speedingActive = false;
    } else {
      const snapRadius = Math.min(80, Math.max(45, (accuracy ?? 20) * 1.4));
      roadMatch = matchRoadSegment(lat, lon, headingDeg, speedKmh, this.pack.roadSegments, {
        maxSnapMeters: snapRadius,
        maxAlignmentDeg: 55,
      });

      if (roadMatch.matched && roadMatch.segment?.maxSpeedKmh != null) {
        const candidateLimit = roadMatch.segment.maxSpeedKmh;
        matchedRoadName = roadMatch.segment.name || roadMatch.segment.ref || 'Mapped road';
        this.unmappedStreak = 0;

        // Require confirmation unless snap is very tight (< 25m) and GPS is good (<= 25m)
        const highConfidence = roadMatch.distMeters <= 25 && (accuracy ?? 99) <= 25;
        if (candidateLimit === this.confirmedLimitKmh) {
          this.pendingLimitKmh = null;
          this.pendingLimitCount = 0;
        } else if (highConfidence || (this.pendingLimitKmh === candidateLimit && this.pendingLimitCount >= 1)) {
          const previousLimit = this.confirmedLimitKmh;
          this.confirmedLimitKmh = candidateLimit;
          this.pendingLimitKmh = null;
          this.pendingLimitCount = 0;
          this.wasKnownLimit = true;

          if (this.settings.speedLimitAlerts && previousLimit !== candidateLimit) {
            const dedupKey = `speed-limit:${candidateLimit}`;
            if (this._canEmit(dedupKey, now, 30000)) {
              alerts.push({
                id: `al-${now}-limit`,
                category: 'speed_limit',
                priority: 2,
                dedupKey,
                shortLabel: isPt
                  ? `Limite mapeado ${candidateLimit} km/h`
                  : `Mapped limit ${candidateLimit} km/h`,
                text: isPt
                  ? `Limite de velocidade mapeado: ${candidateLimit} quilómetros por hora. Respeite os sinais na estrada.`
                  : `Mapped speed limit ${candidateLimit} kilometres per hour. Follow posted road signs.`,
                timestamp: now,
                meta: { limitKmh: candidateLimit, road: matchedRoadName },
              });
            }
          }
        } else {
          this.pendingLimitKmh = candidateLimit;
          this.pendingLimitCount = this.pendingLimitKmh === candidateLimit ? this.pendingLimitCount + 1 : 1;
        }

        if (this.confirmedLimitKmh != null) {
          mappedLimitKmh = this.confirmedLimitKmh;
          limitStatus = 'mapped';
        } else {
          limitStatus = 'unknown';
        }
      } else {
        this.pendingLimitKmh = null;
        this.pendingLimitCount = 0;
        this.unmappedStreak++;

        // Clear confirmed limit after 2 consecutive unmatched fixes so stale limits never linger
        if (this.unmappedStreak >= 2 || this.confirmedLimitKmh == null) {
          if (this.wasKnownLimit && this.confirmedLimitKmh != null) {
            this.confirmedLimitKmh = null;
            if (this.settings.speedLimitAlerts) {
              const dedupKey = 'speed-limit:unknown';
              if (this._canEmit(dedupKey, now, 60000)) {
                alerts.push({
                  id: `al-${now}-limit-unknown`,
                  category: 'speed_limit',
                  priority: 3,
                  dedupKey,
                  shortLabel: isPt ? 'Limite desconhecido' : 'Speed limit unknown',
                  text: isPt
                    ? 'Limite de velocidade mapeado desconhecido nesta zona. Respeite a sinalização local.'
                    : 'Mapped speed limit is now unknown. Follow posted road signs.',
                  timestamp: now,
                });
              }
            }
          }
          mappedLimitKmh = null;
          limitStatus = 'unknown';
        } else {
          mappedLimitKmh = this.confirmedLimitKmh;
          limitStatus = 'mapped';
        }
      }

      // 5. Speeding warning with tolerance & hysteresis
      if (mappedLimitKmh != null && speedKmh != null) {
        const tol = Math.max(0, Number(this.settings.speedingToleranceKmh ?? 5));
        const warnAt = mappedLimitKmh + tol;
        const resetAt = mappedLimitKmh + Math.max(0, tol - 4);

        if (speedKmh >= warnAt) {
          speeding = true;
          this.speedingStreak++;
          if (
            this.settings.speedingAlerts &&
            this.speedingStreak >= 2 &&
            (!this.speedingActive || now - this.lastSpeedingAlertAt >= 45000)
          ) {
            this.speedingActive = true;
            this.lastSpeedingAlertAt = now;
            alerts.push({
              id: `al-${now}-speeding`,
              category: 'speeding',
              priority: 1,
              dedupKey: `speeding:${mappedLimitKmh}`,
              shortLabel: isPt
                ? `Velocidade ${speedKmh} em zona de ${mappedLimitKmh}`
                : `Speed ${speedKmh} in ${mappedLimitKmh} zone`,
              text: isPt
                ? `Atenção: velocidade ${speedKmh} quilómetros por hora. Limite mapeado é de ${mappedLimitKmh}.`
                : `Speed ${speedKmh} kilometres per hour. Mapped limit is ${mappedLimitKmh}.`,
              timestamp: now,
              meta: { speedKmh, limitKmh: mappedLimitKmh },
            });
          }
        } else {
          this.speedingStreak = 0;
          if (speedKmh <= resetAt) {
            this.speedingActive = false;
          }
        }
      } else {
        this.speedingStreak = 0;
        this.speedingActive = false;
      }
    }

    // 6. Settlement geofencing with enter/exit hysteresis
    let nearestSettlement = null;
    let currentSettlement = null;
    const settlements = (this.pack?.settlements ?? []).filter(
      s => this.settings.includeVillages || s.isMajor,
    );

    if (settlements.length > 0 && (accuracy == null || accuracy <= 150)) {
      let bestDistM = Infinity;
      for (const s of settlements) {
        const dM = haversineMeters(lat, lon, s.lat, s.lon);
        if (dM < bestDistM) {
          bestDistM = dM;
          nearestSettlement = {
            ...s,
            distanceKm: Number((dM / 1000).toFixed(1)),
            distanceMeters: Math.round(dM),
            inside: false,
          };
        }

        const isInside = this.insideSettlements.has(s.id);
        const enterR = s.enterRadiusMeters ?? (s.isMajor ? 2600 : 1200);
        const exitR = s.exitRadiusMeters ?? Math.round(enterR * 1.35);

        if (!isInside && dM <= enterR) {
          this.insideSettlements.add(s.id);
          const lastAnn = this.lastSettlementAnnouncedAt.get(s.id);
          if (this.settings.settlementAlerts && (lastAnn == null || now - lastAnn >= 15 * 60 * 1000)) {
            this.lastSettlementAnnouncedAt.set(s.id, now);
            const placeLabel = s.placeType === 'city'
              ? 'city'
              : s.placeType === 'town'
                ? 'town'
                : 'village';
            const districtNote = s.district ? `, ${s.district}` : '';
            alerts.push({
              id: `al-${now}-settle-${s.id}`,
              category: 'settlement',
              priority: 2,
              dedupKey: `settlement:${s.id}`,
              shortLabel: isPt ? `A entrar em ${s.name}` : `Entering ${s.name}`,
              text: isPt ? `A entrar em ${s.name}${districtNote}.` : `Entering ${s.name}${districtNote}.`,
              timestamp: now,
              meta: { settlement: s, placeLabel },
            });
          }
        } else if (isInside && dM >= exitR) {
          this.insideSettlements.delete(s.id);
        }

        if (this.insideSettlements.has(s.id)) {
          if (!currentSettlement || dM < currentSettlement.distanceMeters) {
            currentSettlement = {
              ...s,
              distanceKm: Number((dM / 1000).toFixed(1)),
              distanceMeters: Math.round(dM),
              inside: true,
            };
          }
        }
      }

      if (nearestSettlement && this.insideSettlements.has(nearestSettlement.id)) {
        nearestSettlement.inside = true;
      }
    }

    // 7. Services ahead along route (with opening hours verification)
    const enabledCategories = new Set(
      Object.entries(this.settings.poiCategories || {})
        .filter(([, enabled]) => enabled)
        .map(([k]) => k),
    );

    const hasPoiDataset = Boolean(this.pack?.pois?.length);
    const rankedServices = hasPoiDataset
      ? rankServicesAhead(position, routeMatch, this.pack.pois, this.destination, {
          maxAheadKm: 65,
          maxCorridorOffsetM: 3500,
          allowedCategories: enabledCategories,
        })
      : [];

    const nextServices = rankedServices.slice(0, 6);
    const nextService = nextServices[0] ?? null;

    let servicesDisclosure = null;
    if (!hasPoiDataset) {
      servicesDisclosure = 'No offline service dataset loaded for this corridor.';
    } else if (!routeMatch.onRoute && nextServices.length === 0) {
      servicesDisclosure = 'Outside cached route corridor — no mapped services found ahead.';
    } else if (!routeMatch.onRoute) {
      servicesDisclosure = 'Off cached corridor — services ordered by bearing estimate toward destination.';
    } else if (nextServices.length === 0) {
      servicesDisclosure = 'No mapped services in enabled categories within 65 km ahead.';
    }

    // Announce approaching service ahead (within 0.2..3.5 km ahead, once per 30 min per POI)
    if (this.settings.poiAlerts && gpsQuality !== 'poor' && nextServices.length > 0) {
      for (const poi of nextServices) {
        const triggerKm = poi.category === 'restaurant' ? 2.0 : 3.5;
        if (poi.distanceAheadKm >= 0.2 && poi.distanceAheadKm <= triggerKm) {
          const lastPoiAnn = this.announcedPoiAt.get(poi.id);
          if (lastPoiAnn == null || now - lastPoiAnn >= 30 * 60 * 1000) {
            this.announcedPoiAt.set(poi.id, now);
            const catLabel = isPt
              ? (POI_CATEGORY_LABELS_PT[poi.category] || 'Serviço')
              : (POI_CATEGORY_LABELS[poi.category] || 'Service');
            const distText = formatDistSpeech(poi.distanceAheadKm * 1000, poi.distanceAheadKm, isPt);
            const hoursNote = isPt
              ? (poi.openingHoursVerified ? `Horário indicado: ${poi.openingHours}.` : 'Horário de funcionamento não confirmado.')
              : (poi.openingHoursVerified ? `Listed hours: ${poi.openingHours}.` : 'Opening hours unverified.');
            alerts.push({
              id: `al-${now}-poi-${poi.id}`,
              category: 'poi',
              priority: 3,
              dedupKey: `poi:${poi.id}`,
              shortLabel: `${catLabel}: ${poi.name} (${poi.distanceAheadKm.toFixed(1)} km)`,
              text: isPt
                ? `${catLabel} a ${distText}: ${poi.name}. ${hoursNote}`
                : `${catLabel} ahead in ${distText}: ${poi.name}. ${hoursNote}`,
              timestamp: now,
              meta: { poi },
            });
            break;
          }
        }
      }
    }

    // 7b. Early Warning Lookahead (speed drops, approaching towns, road cautions ahead along route)
    let upcomingSpeedChange = null;
    let upcomingSettlement = null;
    let upcomingCaution = null;
    const matchedLimitSource = roadMatch.matched ? (roadMatch.segment?.maxSpeedSource || 'OpenStreetMap') : null;

    if (routeMatch.onRoute && gpsQuality !== 'poor') {
      const baseLookaheadM = Math.max(350, Math.min(1800, Number(this.settings.earlyWarningMeters ?? 800)));
      const effectiveLookaheadKm =
        speedKmh != null && speedKmh >= 85
          ? Math.max(baseLookaheadM / 1000, 1.2)
          : baseLookaheadM / 1000;

      upcomingSpeedChange = findUpcomingSpeedChange(
        routeMatch,
        mappedLimitKmh,
        this.pack?.roadSegments,
        { minAheadKm: 0.08, lookaheadKm: effectiveLookaheadKm },
      );

      if (this.settings.earlySpeedWarning && upcomingSpeedChange) {
        const key = `${upcomingSpeedChange.segment.id}:${upcomingSpeedChange.maxSpeedKmh}`;
        const lastWarn = this.announcedEarlySpeedAt.get(key);
        if (lastWarn == null || now - lastWarn >= 10 * 60 * 1000) {
          this.announcedEarlySpeedAt.set(key, now);
          const distText = formatDistSpeech(
            upcomingSpeedChange.distanceAheadMeters,
            upcomingSpeedChange.distanceAheadKm,
            isPt,
          );
          alerts.push({
            id: `al-${now}-early-speed`,
            category: 'early_speed',
            priority: 1,
            dedupKey: `early-speed:${upcomingSpeedChange.maxSpeedKmh}`,
            shortLabel: isPt
              ? `À frente (${distText}): limite ${upcomingSpeedChange.maxSpeedKmh} km/h`
              : `Ahead ${distText}: limit ${upcomingSpeedChange.maxSpeedKmh} km/h`,
            text: isPt
              ? `Aviso antecipado: limite mapeado ${upcomingSpeedChange.isDrop ? 'baixa para' : 'é de'} ${upcomingSpeedChange.maxSpeedKmh} quilómetros por hora a ${distText}. Atenção aos sinais de trânsito.`
              : `Early warning: mapped speed limit ${upcomingSpeedChange.isDrop ? 'drops to' : 'is'} ${upcomingSpeedChange.maxSpeedKmh} in ${distText}. Watch for road signs.`,
            timestamp: now,
            meta: { upcomingSpeedChange },
          });
        }
      }

      upcomingSettlement = findUpcomingSettlementApproach(
        routeMatch,
        settlements,
        this.insideSettlements,
        { minAheadKm: 0.15, lookaheadKm: Math.max(1.2, effectiveLookaheadKm) },
      );

      if (this.settings.earlySpeedWarning && this.settings.settlementAlerts && upcomingSettlement) {
        const s = upcomingSettlement.settlement;
        const lastTownWarn = this.announcedTownApproachAt.get(s.id);
        if (lastTownWarn == null || now - lastTownWarn >= 15 * 60 * 1000) {
          this.announcedTownApproachAt.set(s.id, now);
          const distText = formatDistSpeech(
            upcomingSettlement.edgeAheadMeters,
            upcomingSettlement.edgeAheadKm,
            isPt,
          );
          alerts.push({
            id: `al-${now}-approach-${s.id}`,
            category: 'early_speed',
            priority: 2,
            dedupKey: `approach-town:${s.id}`,
            shortLabel: isPt
              ? `Aproximação a ${s.name} (${distText}) — atenção aos sinais`
              : `Approaching ${s.name} (${distText}) — check signs`,
            text: isPt
              ? `Aviso antecipado: aproximação a ${s.name} a ${distText}. Atenção à redução de velocidade e aos sinais.`
              : `Early warning: approaching ${s.name} in ${distText}. Watch for reduced town speed signs.`,
            timestamp: now,
            meta: { settlement: s, edgeAheadKm: upcomingSettlement.edgeAheadKm },
          });
        }
      }

      upcomingCaution = findUpcomingCautionZone(routeMatch, this.pack?.cautionZones, {
        minAheadKm: 0.08,
        lookaheadKm: Math.min(1.0, effectiveLookaheadKm),
      });

      if (this.settings.cautionZoneAlerts && upcomingCaution) {
        const z = upcomingCaution.zone;
        const lastHaz = this.announcedCautionAt.get(z.id);
        if (lastHaz == null || now - lastHaz >= 15 * 60 * 1000) {
          this.announcedCautionAt.set(z.id, now);
          const distText = formatDistSpeech(
            upcomingCaution.distanceAheadMeters,
            upcomingCaution.distanceAheadKm,
            isPt,
          );
          const labelPt = CAUTION_LABELS_PT[z.type] || z.label;
          alerts.push({
            id: `al-${now}-caution-${z.id}`,
            category: 'caution',
            priority: 2,
            dedupKey: `caution:${z.id}`,
            shortLabel: isPt ? `${labelPt} a ${distText}` : `${z.label} in ${distText}`,
            text: isPt
              ? `Atenção a ${distText}: ${labelPt}. Verifique os sinais e o trânsito.`
              : `Caution ahead in ${distText}: ${z.label}. Watch for signs and traffic.`,
            timestamp: now,
            meta: { zone: z, distanceAheadKm: upcomingCaution.distanceAheadKm },
          });
        }
      }
    }

    // 7c. Well-known Beaches & Resorts Entrances / Turnoffs Ahead
    const upcomingBeachEntrances = this.pack?.beachEntrances?.length
      ? findUpcomingBeachEntrances(position, routeMatch, this.pack.beachEntrances, this.destination, {
          maxAheadKm: 120,
        })
      : [];
    const nextBeachEntrance = upcomingBeachEntrances[0] ?? null;

    if (
      this.settings.beachResortAlerts &&
      gpsQuality !== 'poor' &&
      nextBeachEntrance &&
      nextBeachEntrance.distanceAheadKm >= 0 &&
      nextBeachEntrance.distanceAheadKm <= 2.5
    ) {
      const lastBeachAnn = this.announcedBeachAt.get(nextBeachEntrance.id);
      if (lastBeachAnn == null || now - lastBeachAnn >= 30 * 60 * 1000) {
        this.announcedBeachAt.set(nextBeachEntrance.id, now);
        const distPhrase =
          nextBeachEntrance.distanceAheadMeters < 100
            ? (isPt ? 'agora' : 'now')
            : isPt
              ? `a ${formatDistSpeech(nextBeachEntrance.distanceAheadMeters, nextBeachEntrance.distanceAheadKm, true)}`
              : `in ${formatDistSpeech(nextBeachEntrance.distanceAheadMeters, nextBeachEntrance.distanceAheadKm, false)}`;
        const hint = nextBeachEntrance.junctionHint ? ` ${nextBeachEntrance.junctionHint}.` : '';
        alerts.push({
          id: `al-${now}-beach-${nextBeachEntrance.id}`,
          category: 'beach_resort',
          priority: 2,
          dedupKey: `beach:${nextBeachEntrance.id}`,
          shortLabel: isPt
            ? `Entrada praia/estância (${nextBeachEntrance.distanceAheadKm.toFixed(1)} km): ${nextBeachEntrance.shortName || nextBeachEntrance.name}`
            : `Beach/Resort turnoff (${nextBeachEntrance.distanceAheadKm.toFixed(1)} km): ${nextBeachEntrance.shortName || nextBeachEntrance.name}`,
          text: isPt
            ? `Entrada para praia e estâncias ${distPhrase}: ${nextBeachEntrance.name}.`
            : `Beach and resort entrance ${distPhrase}: ${nextBeachEntrance.name}.${hint}`,
          timestamp: now,
          meta: { entrance: nextBeachEntrance },
        });
      }
    }

    // 8. Remaining distance & ETA (explicitly labeled as estimates)
    const destinationEstimate = computeDestinationEstimate(
      position,
      routeMatch,
      this.pack,
      this.destination,
      smoothedSpeedKmh,
    );

    this.prevFix = position;

    return {
      position,
      gpsQuality,
      routeMatch,
      roadMatch,
      mappedLimitKmh,
      matchedLimitSource,
      limitStatus,
      matchedRoadName,
      speeding,
      upcomingSpeedChange,
      upcomingSettlement,
      upcomingCaution,
      nextBeachEntrance,
      upcomingBeachEntrances: upcomingBeachEntrances.slice(0, 4),
      currentSettlement,
      nearestSettlement,
      nextService,
      nextServices,
      servicesDisclosure,
      destinationEstimate,
      alerts,
    };
  }
}
