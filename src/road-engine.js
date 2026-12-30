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

export const VEHICLE_CATEGORIES = [
  { id: 'ciclomotor_quadriciclo', labelPt: 'Ciclomotor / quadriciclo', labelEn: 'Moped / quadricycle', insideKmh: 40, outsideKmh: 45 },
  { id: 'motociclo_simples', labelPt: 'Motociclo simples', labelEn: 'Solo motorcycle', insideKmh: 50, outsideKmh: 90 },
  { id: 'motociclo_com_carro', labelPt: 'Motociclo com carro', labelEn: 'Motorcycle with sidecar', insideKmh: 50, outsideKmh: 70 },
  { id: 'ligeiro_passageiros_sem_reboque', labelPt: 'Ligeiro passageiros / misto sem reboque', labelEn: 'Light passenger / mixed (no trailer)', insideKmh: 60, outsideKmh: 120 },
  { id: 'ligeiro_passageiros_com_reboque', labelPt: 'Ligeiro passageiros / misto com reboque', labelEn: 'Light passenger / mixed (with trailer)', insideKmh: 60, outsideKmh: 100 },
  { id: 'ligeiro_mercadorias', labelPt: 'Ligeiro de mercadorias', labelEn: 'Light goods vehicle', insideKmh: 60, outsideKmh: 100 },
  { id: 'pesado_passageiros', labelPt: 'Pesado de passageiros', labelEn: 'Heavy passenger vehicle', insideKmh: 60, outsideKmh: 100 },
  { id: 'pesado_mercadorias_misto', labelPt: 'Pesado de mercadorias / misto', labelEn: 'Heavy goods / mixed vehicle', insideKmh: 60, outsideKmh: 100 },
  { id: 'tractor_agricola', labelPt: 'Tractor agrícola', labelEn: 'Agricultural tractor', insideKmh: 30, outsideKmh: 40 },
];

export function resolveVehicleCategory(categoryOrLegacyClass) {
  if (categoryOrLegacyClass === 'B') {
    return VEHICLE_CATEGORIES.find(c => c.id === 'ligeiro_mercadorias');
  }
  if (categoryOrLegacyClass === 'A' || !categoryOrLegacyClass) {
    return VEHICLE_CATEGORIES.find(c => c.id === 'ligeiro_passageiros_sem_reboque');
  }
  return (
    VEHICLE_CATEGORIES.find(c => c.id === categoryOrLegacyClass) ||
    VEHICLE_CATEGORIES.find(c => c.id === 'ligeiro_passageiros_sem_reboque')
  );
}

export const DEFAULT_SETTINGS = {
  language: 'pt-PT',
  voiceURI: '',
  volume: 1.0,
  rate: 1.0,
  muted: false,
  wakeLockEnabled: true,
  theme: 'auto', // 'auto' | 'light' | 'dark'
  maxAccuracyMeters: 50,
  vehicleCategory: 'ligeiro_passageiros_sem_reboque', // All 9 Art. 33 categories (V3.0)
  noviceDriver: false, // < 1 year licence: 90 km/h legal max cap (Art. 33)
  allowUnvalidatedNumericVoice: true, // Always announce approximate location speed (OSM / Art. 33 reference); signs take precedence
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

/**
 * Computes estimated arrival time in minutes for a distance ahead, blending live moving speed
 * with realistic EN1 reference speed so announcements stay stable and useful.
 */
export function estimateArrivalMinutes(distanceKm, currentSpeedKmh = null, fallbackSpeedKmh = 75) {
  if (!Number.isFinite(distanceKm) || distanceKm <= 0) return 0;
  let speed = fallbackSpeedKmh;
  if (currentSpeedKmh != null && Number.isFinite(currentSpeedKmh) && currentSpeedKmh >= 20 && currentSpeedKmh <= 140) {
    speed = currentSpeedKmh * 0.65 + fallbackSpeedKmh * 0.35;
  }
  return (distanceKm / Math.max(20, speed)) * 60;
}

export function formatEtaSpeech(distanceKm, currentSpeedKmh, isPt, fallbackSpeedKmh = 75) {
  const mins = estimateArrivalMinutes(distanceKm, currentSpeedKmh, fallbackSpeedKmh);
  if (mins < 0.75) {
    return isPt ? 'menos de 1 minuto' : 'less than 1 minute';
  }
  const rounded = Math.round(mins);
  if (rounded <= 1) {
    return isPt ? 'cerca de 1 minuto' : 'about 1 minute';
  }
  if (rounded < 60) {
    return isPt ? `cerca de ${rounded} minutos` : `about ${rounded} minutes`;
  }
  const h = Math.floor(rounded / 60);
  const m = rounded % 60;
  if (isPt) {
    const hLabel = h === 1 ? '1 hora' : `${h} horas`;
    return m ? `cerca de ${hLabel} e ${m} minutos` : `cerca de ${hLabel}`;
  }
  const hLabel = h === 1 ? '1 hour' : `${h} hours`;
  return m ? `about ${hLabel} and ${m} minutes` : `about ${hLabel}`;
}

export class RoadEngine {
  constructor(options = {}) {
    this.pack = options.pack ?? null;
    this.blueprint = options.blueprint ?? null;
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

  setBlueprint(blueprint) {
    this.blueprint = blueprint;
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

    const vehicleCat = resolveVehicleCategory(this.settings.vehicleCategory || this.settings.vehicleClass);
    const novice = Boolean(this.settings.noviceDriver);
    const legalInsideKmh = vehicleCat.insideKmh;
    const legalOutsideCap = novice ? Math.min(vehicleCat.outsideKmh, 90) : vehicleCat.outsideKmh;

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

      const segIsVerified = Boolean(
        roadMatch.segment?.voice_alert_numeric_enabled === true ||
        roadMatch.segment?.status === 'verified' ||
        roadMatch.segment?.verified_at,
      );
      const numericVoiceAllowed = segIsVerified || Boolean(this.settings.allowUnvalidatedNumericVoice);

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
            // V3.0 rule: never announce authorization to accelerate on exit without verified signage
            const isUnverifiedIncrease =
              previousLimit != null &&
              candidateLimit > previousLimit &&
              !segIsVerified;

            if (!isUnverifiedIncrease) {
              if (numericVoiceAllowed) {
                const dedupKey = `speed-limit:${candidateLimit}`;
                if (this._canEmit(dedupKey, now, 30000)) {
                  const effectiveDisplayLimit = Math.min(candidateLimit, legalOutsideCap);
                  const unvalNotePt = segIsVerified ? '' : ' (referência por validar)';
                  const unvalNoteEn = segIsVerified ? '' : ' (unvalidated reference)';
                  alerts.push({
                    id: `al-${now}-limit`,
                    category: 'speed_limit',
                    priority: 2,
                    dedupKey,
                    shortLabel: isPt
                      ? `Velocidade aprox. ${effectiveDisplayLimit} km/h${segIsVerified ? '' : ' (OSM)'}`
                      : `Approx. speed ${effectiveDisplayLimit} km/h${segIsVerified ? '' : ' (OSM)'}`,
                    text: isPt
                      ? `Velocidade aproximada nesta zona: ${effectiveDisplayLimit} quilómetros por hora${unvalNotePt}. Respeite a sinalização.`
                      : `Approximate speed here: ${effectiveDisplayLimit} kilometres per hour${unvalNoteEn}. Follow posted road signs.`,
                    timestamp: now,
                    meta: { limitKmh: effectiveDisplayLimit, road: matchedRoadName, verified: segIsVerified },
                  });
                }
              } else {
                // V3.0 strict non-numeric mode when user opts out of approximate numeric voice
                const dedupKey = `speed-sign-check:${roadMatch.segment.id || candidateLimit}`;
                if (this._canEmit(dedupKey, now, 60000)) {
                  alerts.push({
                    id: `al-${now}-sign-check`,
                    category: 'speed_limit',
                    priority: 2,
                    dedupKey,
                    shortLabel: isPt ? 'Zona por validar — respeite a sinalização' : 'Unvalidated zone — follow road signs',
                    text: isPt
                      ? 'Atenção, respeite a sinalização.'
                      : 'Attention, follow road signs.',
                    timestamp: now,
                    meta: { limitKmh: null, osmReferenceKmh: candidateLimit, road: matchedRoadName, verified: false, nonNumericV3: true },
                  });
                }
              }
            }
          }
        } else {
          this.pendingLimitKmh = candidateLimit;
          this.pendingLimitCount = this.pendingLimitKmh === candidateLimit ? this.pendingLimitCount + 1 : 1;
        }

        if (this.confirmedLimitKmh != null) {
          mappedLimitKmh = this.confirmedLimitKmh;
          limitStatus = segIsVerified ? 'verified' : 'mapped';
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
                const inTown = this.insideSettlements.size > 0;
                const approxRef = inTown ? legalInsideKmh : legalOutsideCap;
                const speakApprox = Boolean(this.settings.allowUnvalidatedNumericVoice);
                alerts.push({
                  id: `al-${now}-limit-unknown`,
                  category: 'speed_limit',
                  priority: 3,
                  dedupKey,
                  shortLabel: speakApprox
                    ? (isPt
                        ? `Não mapeado · ref. aprox. ${approxRef} km/h`
                        : `Unmapped · approx. ref. ${approxRef} km/h`)
                    : (isPt ? 'Limite desconhecido — respeite a sinalização' : 'Speed limit unknown — follow road signs'),
                  text: speakApprox
                    ? (isPt
                        ? `Limite exacto não mapeado. Velocidade aproximada de referência ${inTown ? 'em localidade' : 'fora de localidade'}: ${approxRef} quilómetros por hora. Respeite a sinalização.`
                        : `Exact limit unmapped here. Approximate reference speed ${inTown ? 'in town' : 'outside town'}: ${approxRef} kilometres per hour. Follow road signs.`)
                    : (isPt
                        ? 'Atenção, respeite a sinalização.'
                        : 'Attention, follow road signs.'),
                  timestamp: now,
                  meta: { approxRefKmh: approxRef, nonNumericV3: !speakApprox },
                });
              }
            }
          }
          mappedLimitKmh = null;
          limitStatus = 'unknown';
        } else {
          mappedLimitKmh = this.confirmedLimitKmh;
          limitStatus = segIsVerified ? 'verified' : 'mapped';
        }
      }

      // 5. Speeding warning with tolerance, hysteresis & Blueprint V3.0 rules
      // Numeric speeding alerts ONLY fire from mapped/verified segments (when numeric voice allowed) OR statutory Art. 33 vehicle/novice ceiling.
      const mappedEffective =
        mappedLimitKmh != null && numericVoiceAllowed
          ? Math.min(mappedLimitKmh, legalOutsideCap)
          : null;
      const statutoryCeilingOnly = mappedEffective == null && (novice || vehicleCat.outsideKmh < 120);
      const effectiveSpeedLimit = mappedEffective != null
        ? mappedEffective
        : (statutoryCeilingOnly ? legalOutsideCap : null);

      if (effectiveSpeedLimit != null && speedKmh != null) {
        const tol = Math.max(0, Number(this.settings.speedingToleranceKmh ?? 5));
        const warnAt = effectiveSpeedLimit + tol;
        const resetAt = effectiveSpeedLimit + Math.max(0, tol - 4);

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
            const noviceCap = novice && effectiveSpeedLimit === 90 && (mappedEffective == null || mappedLimitKmh > 90);
            const vehicleCap = !noviceCap && (statutoryCeilingOnly || (mappedLimitKmh != null && legalOutsideCap < mappedLimitKmh));
            alerts.push({
              id: `al-${now}-speeding`,
              category: 'speeding',
              priority: 1,
              dedupKey: `speeding:${effectiveSpeedLimit}`,
              shortLabel: isPt
                ? (noviceCap
                    ? `Velocidade ${speedKmh} (máx. 90 km/h recém-habilitado)`
                    : vehicleCap
                      ? `Velocidade ${speedKmh} (máx. ${effectiveSpeedLimit} km/h categoria)`
                      : `Velocidade ${speedKmh} em zona aprox. ${effectiveSpeedLimit}`)
                : (noviceCap
                    ? `Speed ${speedKmh} (90 km/h novice driver max)`
                    : vehicleCap
                      ? `Speed ${speedKmh} (${effectiveSpeedLimit} km/h vehicle max)`
                      : `Speed ${speedKmh} in approx. ${effectiveSpeedLimit} zone`),
              text: isPt
                ? (noviceCap
                    ? `Atenção: velocidade ${speedKmh} quilómetros por hora. Limite legal máximo para condutor recém-habilitado é 90.`
                    : vehicleCap
                      ? `Atenção: velocidade ${speedKmh} quilómetros por hora. Limite legal máximo da categoria é ${effectiveSpeedLimit}.`
                      : `Atenção: velocidade ${speedKmh} quilómetros por hora. Velocidade aproximada nesta zona é ${effectiveSpeedLimit}.`)
                : (noviceCap
                    ? `Attention: speed ${speedKmh} kilometres per hour. Novice driver maximum is 90.`
                    : vehicleCap
                      ? `Attention: speed ${speedKmh} kilometres per hour. Vehicle category maximum is ${effectiveSpeedLimit}.`
                      : `Speed ${speedKmh} kilometres per hour. Approximate speed here is ${effectiveSpeedLimit}.`),
              timestamp: now,
              meta: { speedKmh, limitKmh: effectiveSpeedLimit, noviceCap, vehicleCap },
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

    // 6. Settlement geofencing with enter/exit hysteresis (always announces approximate town speed)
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
            const approxTownKmh = mappedLimitKmh != null
              ? Math.min(mappedLimitKmh, legalInsideKmh)
              : legalInsideKmh;
            alerts.push({
              id: `al-${now}-settle-${s.id}`,
              category: 'settlement',
              priority: 2,
              dedupKey: `settlement:${s.id}`,
              shortLabel: isPt
                ? `A entrar em ${s.name} (vel. aprox. ${approxTownKmh} km/h)`
                : `Entering ${s.name} (approx. ${approxTownKmh} km/h)`,
              text: isPt
                ? `A entrar em ${s.name}${districtNote}. Velocidade aproximada da localidade: ${approxTownKmh} quilómetros por hora. Respeite a sinalização.`
                : `Entering ${s.name}${districtNote}. Approximate town speed: ${approxTownKmh} kilometres per hour. Follow road signs.`,
              timestamp: now,
              meta: { settlement: s, placeLabel, approxSpeedKmh: approxTownKmh },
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

    // 7. Services ahead along route (with opening hours verification & estimate minutes)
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

    // Announce approaching service ahead (within 0.2..3.5 km ahead, once per 30 min per POI, with estimate minutes)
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
            const etaText = formatEtaSpeech(poi.distanceAheadKm, smoothedSpeedKmh, isPt);
            const hoursNote = isPt
              ? (poi.openingHoursVerified ? `Horário indicado: ${poi.openingHours}.` : 'Horário de funcionamento não confirmado.')
              : (poi.openingHoursVerified ? `Listed hours: ${poi.openingHours}.` : 'Opening hours unverified.');
            alerts.push({
              id: `al-${now}-poi-${poi.id}`,
              category: 'poi',
              priority: 3,
              dedupKey: `poi:${poi.id}`,
              shortLabel: `${catLabel}: ${poi.name} (${poi.distanceAheadKm.toFixed(1)} km · ${etaText})`,
              text: isPt
                ? `${catLabel} a ${distText}, ${etaText}: ${poi.name}. ${hoursNote}`
                : `${catLabel} ahead in ${distText}, ${etaText}: ${poi.name}. ${hoursNote}`,
              timestamp: now,
              meta: { poi },
            });
            break;
          }
        }
      }
    }

    // 7b. Early Warning Lookahead (speed drops, approaching towns via V2.0 provisional rule, road cautions — all with estimate minutes)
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
          const etaText = formatEtaSpeech(upcomingSpeedChange.distanceAheadKm, smoothedSpeedKmh, isPt);
          const upcomingVerified = Boolean(
            upcomingSpeedChange.segment?.voice_alert_numeric_enabled === true ||
            upcomingSpeedChange.segment?.status === 'verified' ||
            upcomingSpeedChange.segment?.verified_at,
          );
          const speakNumeric = upcomingVerified || Boolean(this.settings.allowUnvalidatedNumericVoice);
          const upcomingApproxKmh = Math.min(upcomingSpeedChange.maxSpeedKmh, legalOutsideCap);
          alerts.push({
            id: `al-${now}-early-speed`,
            category: 'early_speed',
            priority: 1,
            dedupKey: `early-speed:${upcomingSpeedChange.maxSpeedKmh}`,
            shortLabel: speakNumeric
              ? (isPt
                  ? `À frente (${distText}, ${etaText}): vel. aprox. ${upcomingApproxKmh} km/h${upcomingVerified ? '' : ' (OSM)'}`
                  : `Ahead (${distText}, ${etaText}): approx. ${upcomingApproxKmh} km/h${upcomingVerified ? '' : ' (OSM)'}`)
              : (isPt
                  ? `Possível redução à frente (${distText}, ${etaText}) — respeite a sinalização`
                  : `Possible speed reduction ahead (${distText}, ${etaText}) — follow road signs`),
            text: speakNumeric
              ? (isPt
                  ? `Aviso antecipado: velocidade aproximada ${upcomingSpeedChange.isDrop ? 'baixa para' : 'é de'} ${upcomingApproxKmh} quilómetros por hora a ${distText}, ${etaText}. Atenção aos sinais de trânsito.`
                  : `Early warning: approximate speed ${upcomingSpeedChange.isDrop ? 'drops to' : 'is'} ${upcomingApproxKmh} in ${distText}, ${etaText}. Watch for road signs.`)
              : (isPt
                  ? `Atenção, possível redução de velocidade a ${distText}, ${etaText}. Respeite a sinalização.`
                  : `Attention, possible speed reduction ahead in ${distText}, ${etaText}. Follow road signs.`),
            timestamp: now,
            meta: { upcomingSpeedChange, approxSpeedKmh: upcomingApproxKmh, verified: upcomingVerified, nonNumericV3: !speakNumeric },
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
          const etaText = formatEtaSpeech(upcomingSettlement.edgeAheadKm, smoothedSpeedKmh, isPt);
          const speakApprox = Boolean(this.settings.allowUnvalidatedNumericVoice);
          alerts.push({
            id: `al-${now}-approach-${s.id}`,
            category: 'early_speed',
            priority: 2,
            dedupKey: `approach-town:${s.id}`,
            shortLabel: speakApprox
              ? (isPt
                  ? `Aproximação de localidade: ${s.name} (${distText}, ${etaText} · vel. aprox. ${legalInsideKmh} km/h)`
                  : `Approaching locality: ${s.name} (${distText}, ${etaText} · approx. ${legalInsideKmh} km/h)`)
              : (isPt
                  ? `Aproximação de localidade: ${s.name} (${distText}, ${etaText})`
                  : `Approaching locality: ${s.name} (${distText}, ${etaText})`),
            text: speakApprox
              ? (isPt
                  ? `Atenção, aproximação de localidade: ${s.name}, a ${distText}, ${etaText}. Velocidade aproximada em localidade: ${legalInsideKmh} quilómetros por hora. Respeite a sinalização.`
                  : `Attention, approaching locality: ${s.name}, in ${distText}, ${etaText}. Approximate town speed: ${legalInsideKmh} kilometres per hour. Follow road signs.`)
              : (isPt
                  ? `Atenção, aproximação de localidade: ${s.name}, a ${distText}, ${etaText}. Respeite a sinalização.`
                  : `Attention, approaching locality: ${s.name}, in ${distText}, ${etaText}. Follow road signs.`),
            timestamp: now,
            meta: {
              settlement: s,
              edgeAheadKm: upcomingSettlement.edgeAheadKm,
              approxSpeedKmh: legalInsideKmh,
              provisionalRule: true,
            },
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
          const etaText = formatEtaSpeech(upcomingCaution.distanceAheadKm, smoothedSpeedKmh, isPt);
          const labelPt = CAUTION_LABELS_PT[z.type] || z.label;
          alerts.push({
            id: `al-${now}-caution-${z.id}`,
            category: 'caution',
            priority: 2,
            dedupKey: `caution:${z.id}`,
            shortLabel: isPt ? `${labelPt} (${distText}, ${etaText})` : `${z.label} (${distText}, ${etaText})`,
            text: isPt
              ? `Atenção a ${distText}, ${etaText}: ${labelPt}. Verifique os sinais e o trânsito.`
              : `Caution ahead in ${distText}, ${etaText}: ${z.label}. Watch for signs and traffic.`,
            timestamp: now,
            meta: { zone: z, distanceAheadKm: upcomingCaution.distanceAheadKm },
          });
        }
      }
    }

    // 7c. Well-known Beaches & Resorts Entrances / Turnoffs Ahead (with estimate minutes)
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
        const etaText = formatEtaSpeech(nextBeachEntrance.distanceAheadKm, smoothedSpeedKmh, isPt);
        const distPhrase =
          nextBeachEntrance.distanceAheadMeters < 100
            ? (isPt ? 'agora' : 'now')
            : isPt
              ? `a ${formatDistSpeech(nextBeachEntrance.distanceAheadMeters, nextBeachEntrance.distanceAheadKm, true)}, ${etaText}`
              : `in ${formatDistSpeech(nextBeachEntrance.distanceAheadMeters, nextBeachEntrance.distanceAheadKm, false)}, ${etaText}`;
        const hint = nextBeachEntrance.junctionHint ? ` ${nextBeachEntrance.junctionHint}.` : '';
        alerts.push({
          id: `al-${now}-beach-${nextBeachEntrance.id}`,
          category: 'beach_resort',
          priority: 2,
          dedupKey: `beach:${nextBeachEntrance.id}`,
          shortLabel: isPt
            ? `Entrada praia/estância (${nextBeachEntrance.distanceAheadKm.toFixed(1)} km · ${etaText}): ${nextBeachEntrance.shortName || nextBeachEntrance.name}`
            : `Beach/Resort turnoff (${nextBeachEntrance.distanceAheadKm.toFixed(1)} km · ${etaText}): ${nextBeachEntrance.shortName || nextBeachEntrance.name}`,
          text: isPt
            ? `Entrada para praia e estâncias ${distPhrase}: ${nextBeachEntrance.name}.`
            : `Beach and resort entrance ${distPhrase}: ${nextBeachEntrance.name}.${hint}`,
          timestamp: now,
          meta: { entrance: nextBeachEntrance },
        });
      }
    }

    // 7d. Mozambique V3.0 Georeferenced Speed-Limit Blueprint Context (geometry + direction + 9 Art. 33 vehicle categories)
    let matchedCorridorSegment = null;
    if (this.blueprint?.corridor_n1_n5?.length && gpsQuality !== 'poor') {
      const v3Match = matchRoadSegment(lat, lon, headingDeg, speedKmh, this.blueprint.corridor_n1_n5, {
        maxSnapMeters: 85,
        maxAlignmentDeg: 55,
      });
      if (v3Match.matched && v3Match.segment) {
        matchedCorridorSegment = {
          ...v3Match.segment,
          snapDistanceMeters: Math.round(v3Match.distMeters),
        };
      }
    }

    const v3OsmKmh = matchedCorridorSegment?.osm_maxspeed_kmh ?? null;
    const approxLocationSpeedKmh =
      mappedLimitKmh != null
        ? Math.min(mappedLimitKmh, legalOutsideCap)
        : v3OsmKmh != null
          ? Math.min(v3OsmKmh, legalOutsideCap)
          : currentSettlement
            ? legalInsideKmh
            : legalOutsideCap;
    const approxLocationSpeedBasis =
      mappedLimitKmh != null || v3OsmKmh != null
        ? 'osm-mapped'
        : currentSettlement
          ? 'town-art33'
          : 'open-road-art33';

    // If entering an unmapped location with no speed_limit or settlement alert emitted yet, announce the approximate speed of this location once per zone
    if (
      gpsQuality !== 'poor' &&
      this.settings.speedLimitAlerts &&
      this.settings.allowUnvalidatedNumericVoice &&
      mappedLimitKmh == null &&
      !alerts.some(a => a.category === 'speed_limit' || a.category === 'settlement')
    ) {
      const zoneTag = currentSettlement?.name || matchedCorridorSegment?.nearby_zone || matchedRoadName || 'estrada';
      const locKey = `approx-loc:${zoneTag}:${approxLocationSpeedKmh}`;
      if (this._canEmit(locKey, now, 10 * 60 * 1000)) {
        const placePhrasePt = currentSettlement
          ? `em ${currentSettlement.name}`
          : matchedCorridorSegment?.nearby_zone
            ? `na zona de ${matchedCorridorSegment.nearby_zone}`
            : 'nesta localização';
        const placePhraseEn = currentSettlement
          ? `in ${currentSettlement.name}`
          : matchedCorridorSegment?.nearby_zone
            ? `near ${matchedCorridorSegment.nearby_zone}`
            : 'at this location';
        alerts.push({
          id: `al-${now}-approx-loc`,
          category: 'speed_limit',
          priority: 3,
          dedupKey: locKey,
          shortLabel: isPt
            ? `Vel. aprox. ${approxLocationSpeedKmh} km/h (${zoneTag} · ref. Art. 33)`
            : `Approx. speed ${approxLocationSpeedKmh} km/h (${zoneTag} · Art. 33 ref.)`,
          text: isPt
            ? `Velocidade aproximada ${placePhrasePt}: cerca de ${approxLocationSpeedKmh} quilómetros por hora. Respeite a sinalização.`
            : `Approximate speed ${placePhraseEn}: about ${approxLocationSpeedKmh} kilometres per hour. Follow road signs.`,
          timestamp: now,
          meta: { approxSpeedKmh: approxLocationSpeedKmh, basis: approxLocationSpeedBasis, zone: zoneTag },
        });
      }
    }

    const historicalRestriction = this.blueprint?.historicalRestrictions?.[0] ?? null;

    const blueprintContext = {
      version: this.blueprint?.version || '3.0.0',
      vehicleCategory: vehicleCat,
      noviceDriver: novice,
      legalInsideKmh,
      legalOutsideKmh: legalOutsideCap,
      approxLocationSpeedKmh,
      approxLocationSpeedBasis,
      matchedCorridorSegment,
      historicalRestriction,
      allowUnvalidatedNumericVoice: Boolean(this.settings.allowUnvalidatedNumericVoice),
      source: this.blueprint?.legalFramework?.source || 'INATRO — Código da Estrada de Moçambique, arts. 29, 32, 33 e 34 (V3.0)',
    };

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
      blueprintContext,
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
