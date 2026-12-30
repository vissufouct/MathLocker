/**
 * Core offline driving intelligence engine for Road Companion.
 * Handles GPS accuracy gating, road-segment speed-limit matching (with the town / N1 limit as fallback),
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
  reversePack,
  angleDiffDeg,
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

// Open-road limit on the N1/EN1, used wherever no mapped limit is known outside a town.
export const N1_LIMIT_KMH = 100;

const LIMIT_REPEAT_MS = 20 * 60 * 1000; // Same limit is not repeated within this window
const LIMIT_INCREASE_DELAY_MS = 60 * 1000; // A higher limit is only spoken once the lower one has settled
const LIMIT_HOLD_MS = 60 * 1000; // Last known limit stays on the card this long during poor GPS
const SPEEDING_REPEAT_MS = 120 * 1000;
const POI_GAP_MS = 3 * 60 * 1000;
const POI_CATEGORY_GAP_MS = 10 * 60 * 1000;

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
  allowUnvalidatedNumericVoice: true, // Speak limits as numbers; when false only sign reminders are spoken (the card always shows a number)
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

export const CAUTION_LABELS_PT = {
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
    this._forwardPack = options.pack ?? null;
    this._reversePack = null;
    this.pack = this._forwardPack; // Corridor oriented in the direction of travel
    this._customDestination = Boolean(options.destination);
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
    this._forwardPack = pack;
    this._reversePack = null;
    this._setDirection(false);
  }

  _setDirection(reversed) {
    this.reversed = Boolean(reversed && this._forwardPack);
    if (this.reversed && !this._reversePack) {
      this._reversePack = reversePack(this._forwardPack);
    }
    this.pack = this.reversed ? this._reversePack : this._forwardPack;
    this.directionConfirmed = false;
    this.oppositeStreak = 0;
    if (this.pack?.destination && !this._customDestination) {
      this.destination = this.pack.destination;
    }
  }

  /**
   * Detects travel against the corridor orientation (e.g. Maxixe -> Maputo) from heading vs route bearing.
   * The first clear fix of a trip decides immediately; afterwards three consecutive fixes are needed (U-turn).
   */
  _updateDirection(routeMatch, headingDeg, speedKmh) {
    if (!routeMatch.onRoute || routeMatch.distMeters > 200) return false;
    if (headingDeg == null || speedKmh == null || speedKmh < 20) return false;
    const diff = angleDiffDeg(headingDeg, routeMatch.segmentBearingDeg);
    if (diff <= 60) {
      this.directionConfirmed = true;
      this.oppositeStreak = 0;
      return false;
    }
    if (diff < 120) return false;
    this.oppositeStreak++;
    if (this.directionConfirmed && this.oppositeStreak < 3) return false;
    this._setDirection(!this.reversed);
    this.directionConfirmed = true;
    return true;
  }

  /**
   * Single source of truth for the limit at a location (card, voice and speeding warnings).
   * Always returns a number: mapped value, else the in-town legal limit, else the N1 limit,
   * never above what the vehicle category / novice driver is allowed.
   */
  resolveLocationLimit({ mappedLimitKmh = null, v3OsmKmh = null, inTown = false } = {}) {
    const cat = resolveVehicleCategory(this.settings.vehicleCategory || this.settings.vehicleClass);
    const outsideCap = this.settings.noviceDriver ? Math.min(cat.outsideKmh, 90) : cat.outsideKmh;
    const osmKmh = mappedLimitKmh ?? v3OsmKmh;
    if (osmKmh != null) {
      return {
        kmh: Math.min(osmKmh, inTown && osmKmh <= 60 ? cat.insideKmh : outsideCap),
        basis: 'osm-mapped',
      };
    }
    if (inTown) return { kmh: cat.insideKmh, basis: 'town-art33' };
    return { kmh: Math.min(N1_LIMIT_KMH, outsideCap), basis: 'open-road' };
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
    this._setDirection(false);
    this.prevFix = null;
    this.lastSpokenLimit = null; // { kmh, at }
    this.lastLimitInput = null; // { mappedLimitKmh, v3OsmKmh, inTown, at }
    this.recentSpeeds = [];

    // Speed limit confirmation & hysteresis state
    this.confirmedLimitKmh = null;
    this.pendingLimitKmh = null;
    this.pendingLimitCount = 0;
    this.unmappedStreak = 0;

    // Speeding alert state
    this.speedingStreak = 0;
    this.speedingActive = false;
    this.lastSpeedingAlertAt = 0;
    this.lastSpeedingAlertKmh = 0;

    // Settlement geofence hysteresis state
    this.insideSettlements = new Set();
    this.lastSettlementAnnouncedAt = new Map();

    // POI & early-warning announcement deduplication state
    this.announcedPoiAt = new Map();
    this.lastPoiAlertAt = null;
    this.lastPoiCategoryAlertAt = new Map();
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

  /** Decides whether a limit is worth speaking, so the driver only hears actual changes. */
  _claimLimitSpeech(kmh, now) {
    const last = this.lastSpokenLimit;
    if (last) {
      const age = now - last.at;
      if (kmh === last.kmh && age < LIMIT_REPEAT_MS) return false;
      if (kmh > last.kmh && age < LIMIT_INCREASE_DELAY_MS) return false;
    }
    this.lastSpokenLimit = { kmh, at: now };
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
    const matchRoute = () => (this.pack?.routePoints?.length >= 2
      ? matchPointToRoute(lat, lon, this.pack.routePoints, this.pack.cumDistKm)
      : { onRoute: false, reason: 'no-corridor-pack' });
    let routeMatch = matchRoute();

    const isPt = isPortugueseLang(this.settings.language);

    if (gpsQuality !== 'poor' && this._updateDirection(routeMatch, headingDeg, speedKmh)) {
      routeMatch = matchRoute();
      const destName = this.destination?.name ?? '';
      alerts.push({
        id: `al-${now}-direction`,
        category: 'direction',
        priority: 2,
        dedupKey: `direction:${destName}`,
        shortLabel: isPt ? `Sentido: ${destName}` : `Heading to ${destName}`,
        text: isPt ? `Sentido actualizado: a caminho de ${destName}.` : `Direction updated: heading to ${destName}.`,
        timestamp: now,
      });
    }

    // 3b. Settlement geofence membership with enter/exit hysteresis (alerts are emitted in step 6)
    let nearestSettlement = null;
    let currentSettlement = null;
    const enteredSettlements = [];
    const settlements = (this.pack?.settlements ?? []).filter(
      s => this.settings.includeVillages || s.isMajor,
    );
    if (accuracy == null || accuracy <= 150) {
      for (const s of settlements) {
        const dM = haversineMeters(lat, lon, s.lat, s.lon);
        const enterR = s.enterRadiusMeters ?? (s.isMajor ? 2600 : 1200);
        const exitR = s.exitRadiusMeters ?? Math.round(enterR * 1.35);
        if (!this.insideSettlements.has(s.id) && dM <= enterR) {
          this.insideSettlements.add(s.id);
          enteredSettlements.push(s);
        } else if (dM >= exitR) {
          this.insideSettlements.delete(s.id);
        }
        const inside = this.insideSettlements.has(s.id);
        const info = {
          ...s,
          distanceKm: Number((dM / 1000).toFixed(1)),
          distanceMeters: Math.round(dM),
          inside,
        };
        if (!nearestSettlement || dM < nearestSettlement.distanceMeters) nearestSettlement = info;
        if (inside && (!currentSettlement || dM < currentSettlement.distanceMeters)) currentSettlement = info;
      }
    }
    const inTown = Boolean(currentSettlement);

    // 3c. V3.0 inventory match. Its geometry follows the surveyed direction (Xai-Xai -> Inhambane),
    // so values only apply when travelling that way.
    let matchedCorridorSegment = null;
    if (this.blueprint?.corridor_n1_n5?.length && gpsQuality !== 'poor') {
      const v3Match = matchRoadSegment(lat, lon, headingDeg, speedKmh, this.blueprint.corridor_n1_n5, {
        maxSnapMeters: 85,
        maxAlignmentDeg: 55,
        directional: true,
      });
      if (v3Match.matched) {
        matchedCorridorSegment = {
          ...v3Match.segment,
          snapDistanceMeters: Math.round(v3Match.distMeters),
        };
      }
    }
    const v3OsmKmh = matchedCorridorSegment?.osm_maxspeed_kmh ?? null;

    // 4. Mapped speed limit matching (mappedLimitKmh stays null when unmapped; fallback is in 4b)
    let roadMatch = { matched: false, reason: 'no-corridor-pack' };
    let mappedLimitKmh = null;
    let limitStatus = 'unknown';
    let matchedRoadName = null;
    let speeding = false;
    let segIsVerified = false;
    const speakNumbers = Boolean(this.settings.allowUnvalidatedNumericVoice);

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

      segIsVerified = Boolean(
        roadMatch.segment?.voice_alert_numeric_enabled === true ||
        roadMatch.segment?.status === 'verified' ||
        roadMatch.segment?.verified_at,
      );
      const numericVoiceAllowed = segIsVerified || speakNumbers;

      if (roadMatch.matched && roadMatch.segment?.maxSpeedKmh != null) {
        const isN1 = /^E?N1$/i.test(roadMatch.segment.ref || roadMatch.segment.name || '');
        const candidateLimit = isN1
          ? Math.min(roadMatch.segment.maxSpeedKmh, N1_LIMIT_KMH)
          : roadMatch.segment.maxSpeedKmh;
        matchedRoadName = roadMatch.segment.name || roadMatch.segment.ref || 'Estrada mapeada';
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

          if (this.settings.speedLimitAlerts && previousLimit !== candidateLimit) {
            // V3.0 rule: never announce authorization to accelerate on exit without verified signage
            const isUnverifiedIncrease =
              previousLimit != null &&
              candidateLimit > previousLimit &&
              !segIsVerified;

            const limitKmh = this.resolveLocationLimit({ mappedLimitKmh: candidateLimit, inTown }).kmh;
            if (isUnverifiedIncrease) {
              this.lastSpokenLimit = { kmh: limitKmh, at: now }; // Silent, but a later drop must be spoken
            } else if (numericVoiceAllowed) {
              if (this._claimLimitSpeech(limitKmh, now)) {
                alerts.push({
                  id: `al-${now}-limit`,
                  category: 'speed_limit',
                  priority: 2,
                  dedupKey: `speed-limit:${limitKmh}`,
                  shortLabel: isPt ? `Limite ${limitKmh} km/h` : `Limit ${limitKmh} km/h`,
                  text: isPt
                    ? `Limite: ${limitKmh} quilómetros por hora. Respeite a sinalização.`
                    : `Limit: ${limitKmh} kilometres per hour. Follow posted road signs.`,
                  timestamp: now,
                  meta: { limitKmh, road: matchedRoadName, verified: segIsVerified },
                });
              } else if (limitKmh > this.lastSpokenLimit.kmh) {
                this.lastSpokenLimit = { kmh: limitKmh, at: now };
              }
            } else if (this._canEmit('speed-sign-check', now, 5 * 60 * 1000)) {
              alerts.push({
                id: `al-${now}-sign-check`,
                category: 'speed_limit',
                priority: 2,
                dedupKey: 'speed-sign-check',
                shortLabel: isPt ? 'Respeite a sinalização' : 'Follow road signs',
                text: isPt ? 'Atenção, respeite a sinalização.' : 'Attention, follow road signs.',
                timestamp: now,
                meta: { limitKmh: null, osmReferenceKmh: candidateLimit, road: matchedRoadName, verified: false, nonNumericV3: true },
              });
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
          this.confirmedLimitKmh = null;
          mappedLimitKmh = null;
          limitStatus = 'unknown';
        } else {
          mappedLimitKmh = this.confirmedLimitKmh;
          limitStatus = segIsVerified ? 'verified' : 'mapped';
        }
      }
    }

    // 4b. Limit at this location. During poor GPS the last known one is held briefly instead of guessing anew.
    let limitInput = { mappedLimitKmh, v3OsmKmh, inTown };
    if (gpsQuality !== 'poor') {
      this.lastLimitInput = { ...limitInput, at: now };
    } else if (this.lastLimitInput && now - this.lastLimitInput.at <= LIMIT_HOLD_MS) {
      const { at, ...held } = this.lastLimitInput;
      limitInput = held;
    }
    const locationLimit = this.resolveLocationLimit(limitInput);

    // 5. Speeding warning with tolerance & hysteresis. With numeric voice off, only the general
    // ceiling (N1 / vehicle category / novice driver) or a verified limit is enforced.
    if (gpsQuality !== 'poor' && speedKmh != null) {
      const useLocal = speakNumbers || (segIsVerified && mappedLimitKmh != null);
      const limitKmh = useLocal ? locationLimit.kmh : Math.min(N1_LIMIT_KMH, legalOutsideCap);
      const tol = Math.max(0, Number(this.settings.speedingToleranceKmh ?? 5));

      if (speedKmh >= limitKmh + tol) {
        speeding = true;
        this.speedingStreak++;
        if (
          this.settings.speedingAlerts &&
          this.speedingStreak >= 2 &&
          (!this.speedingActive ||
            now - this.lastSpeedingAlertAt >= SPEEDING_REPEAT_MS ||
            speedKmh >= this.lastSpeedingAlertKmh + 15)
        ) {
          this.speedingActive = true;
          this.lastSpeedingAlertAt = now;
          this.lastSpeedingAlertKmh = speedKmh;
          const atPersonalCap = limitKmh === legalOutsideCap && limitKmh < N1_LIMIT_KMH && mappedLimitKmh !== limitKmh;
          const noviceCap = atPersonalCap && novice && limitKmh === 90;
          const vehicleCap = atPersonalCap && !noviceCap;
          const reasonPt = noviceCap
            ? 'Limite legal máximo para condutor recém-habilitado é 90.'
            : vehicleCap
              ? `Limite legal máximo da categoria é ${limitKmh}.`
              : `O limite aqui é ${limitKmh}.`;
          const reasonEn = noviceCap
            ? 'Novice driver maximum is 90.'
            : vehicleCap
              ? `Vehicle category maximum is ${limitKmh}.`
              : `The limit here is ${limitKmh}.`;
          alerts.push({
            id: `al-${now}-speeding`,
            category: 'speeding',
            priority: 1,
            dedupKey: `speeding:${limitKmh}`,
            shortLabel: isPt
              ? `Velocidade ${speedKmh} (limite ${limitKmh} km/h)`
              : `Speed ${speedKmh} (limit ${limitKmh} km/h)`,
            text: isPt
              ? `Atenção: velocidade ${speedKmh} quilómetros por hora. ${reasonPt}`
              : `Attention: speed ${speedKmh} kilometres per hour. ${reasonEn}`,
            timestamp: now,
            meta: { speedKmh, limitKmh, noviceCap, vehicleCap },
          });
        }
      } else {
        this.speedingStreak = 0;
        if (speedKmh <= limitKmh + Math.max(0, tol - 4)) {
          this.speedingActive = false;
        }
      }
    } else {
      this.speedingStreak = 0;
      this.speedingActive = false;
    }

    // 6. Settlement entry alerts
    for (const s of enteredSettlements) {
      const lastAnn = this.lastSettlementAnnouncedAt.get(s.id);
      if (!this.settings.settlementAlerts || (lastAnn != null && now - lastAnn < 15 * 60 * 1000)) continue;
      this.lastSettlementAnnouncedAt.set(s.id, now);
      const districtNote = s.district ? `, ${s.district}` : '';
      const townKmh = this.resolveLocationLimit({ ...limitInput, inTown: true }).kmh;
      if (speakNumbers) this.lastSpokenLimit = { kmh: townKmh, at: now };
      const limitPt = speakNumbers ? ` Limite: ${townKmh} quilómetros por hora.` : '';
      const limitEn = speakNumbers ? ` Limit: ${townKmh} kilometres per hour.` : '';
      const limitShort = speakNumbers ? ` (${townKmh} km/h)` : '';
      alerts.push({
        id: `al-${now}-settle-${s.id}`,
        category: 'settlement',
        priority: 2,
        dedupKey: `settlement:${s.id}`,
        shortLabel: isPt ? `A entrar em ${s.name}${limitShort}` : `Entering ${s.name}${limitShort}`,
        text: isPt
          ? `A entrar em ${s.name}${districtNote}.${limitPt} Respeite a sinalização.`
          : `Entering ${s.name}${districtNote}.${limitEn} Follow road signs.`,
        timestamp: now,
        meta: { settlement: s, approxSpeedKmh: townKmh },
      });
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
      servicesDisclosure = 'Sem dados de serviços para este corredor.';
    } else if (!routeMatch.onRoute && nextServices.length === 0) {
      servicesDisclosure = 'Fora da rota guardada: sem serviços conhecidos à frente.';
    } else if (!routeMatch.onRoute) {
      servicesDisclosure = 'Fora da rota guardada: serviços estimados pela direcção.';
    } else if (nextServices.length === 0) {
      servicesDisclosure = 'Sem serviços das categorias escolhidas nos próximos 65 km.';
    }

    // Announce approaching service ahead (within 0.2..3.5 km ahead, once per 30 min per POI, with estimate minutes)
    if (this.settings.poiAlerts && gpsQuality !== 'poor' && nextServices.length > 0) {
      for (const poi of nextServices) {
        const triggerKm = poi.category === 'restaurant' ? 2.0 : 3.5;
        if (poi.distanceAheadKm >= 0.2 && poi.distanceAheadKm <= triggerKm) {
          const lastPoiAnn = this.announcedPoiAt.get(poi.id);
          const lastCatAnn = this.lastPoiCategoryAlertAt.get(poi.category);
          if (
            (lastPoiAnn == null || now - lastPoiAnn >= 30 * 60 * 1000) &&
            (this.lastPoiAlertAt == null || now - this.lastPoiAlertAt >= POI_GAP_MS) &&
            (lastCatAnn == null || now - lastCatAnn >= POI_CATEGORY_GAP_MS)
          ) {
            this.announcedPoiAt.set(poi.id, now);
            this.lastPoiAlertAt = now;
            this.lastPoiCategoryAlertAt.set(poi.category, now);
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
        locationLimit.kmh,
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
          const speakNumeric = upcomingVerified || speakNumbers;
          const upcomingApproxKmh = Math.min(upcomingSpeedChange.maxSpeedKmh, legalOutsideCap);
          alerts.push({
            id: `al-${now}-early-speed`,
            category: 'early_speed',
            priority: 1,
            dedupKey: `early-speed:${upcomingSpeedChange.maxSpeedKmh}`,
            shortLabel: speakNumeric
              ? (isPt
                  ? `À frente (${distText}, ${etaText}): limite ${upcomingApproxKmh} km/h`
                  : `Ahead (${distText}, ${etaText}): limit ${upcomingApproxKmh} km/h`)
              : (isPt
                  ? `Possível redução à frente (${distText}, ${etaText}) — respeite a sinalização`
                  : `Possible speed reduction ahead (${distText}, ${etaText}) — follow road signs`),
            text: speakNumeric
              ? (isPt
                  ? `Aviso antecipado: o limite baixa para ${upcomingApproxKmh} quilómetros por hora a ${distText}, ${etaText}. Atenção aos sinais de trânsito.`
                  : `Early warning: limit drops to ${upcomingApproxKmh} in ${distText}, ${etaText}. Watch for road signs.`)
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
          const speakApprox = speakNumbers;
          alerts.push({
            id: `al-${now}-approach-${s.id}`,
            category: 'early_speed',
            priority: 2,
            dedupKey: `approach-town:${s.id}`,
            shortLabel: speakApprox
              ? (isPt
                  ? `Aproximação de localidade: ${s.name} (${distText}, ${etaText} · ${legalInsideKmh} km/h)`
                  : `Approaching locality: ${s.name} (${distText}, ${etaText} · ${legalInsideKmh} km/h)`)
              : (isPt
                  ? `Aproximação de localidade: ${s.name} (${distText}, ${etaText})`
                  : `Approaching locality: ${s.name} (${distText}, ${etaText})`),
            text: speakApprox
              ? (isPt
                  ? `Atenção, aproximação de localidade: ${s.name}, a ${distText}, ${etaText}. Limite em localidade: ${legalInsideKmh} quilómetros por hora. Respeite a sinalização.`
                  : `Attention, approaching locality: ${s.name}, in ${distText}, ${etaText}. Town limit: ${legalInsideKmh} kilometres per hour. Follow road signs.`)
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

    // 7d. Speak the limit where nothing is mapped (or only the V3.0 inventory knows it), when it changed
    if (
      gpsQuality !== 'poor' &&
      this.settings.speedLimitAlerts &&
      speakNumbers &&
      mappedLimitKmh == null &&
      !alerts.some(a => a.category === 'speed_limit' || a.category === 'settlement') &&
      this._claimLimitSpeech(locationLimit.kmh, now)
    ) {
      const { kmh, basis } = locationLimit;
      const town = basis === 'town-art33' ? currentSettlement?.name : null;
      alerts.push({
        id: `al-${now}-limit-ref`,
        category: 'speed_limit',
        priority: 3,
        dedupKey: `speed-limit:${kmh}`,
        shortLabel: isPt
          ? `Limite ${kmh} km/h${town ? ` (${town})` : ''}`
          : `Limit ${kmh} km/h${town ? ` (${town})` : ''}`,
        text: isPt
          ? `Limite${town ? ` em ${town}` : ''}: ${kmh} quilómetros por hora. Respeite a sinalização.`
          : `Limit${town ? ` in ${town}` : ''}: ${kmh} kilometres per hour. Follow road signs.`,
        timestamp: now,
        meta: { approxSpeedKmh: kmh, basis },
      });
    }

    const historicalRestriction = this.blueprint?.historicalRestrictions?.[0] ?? null;

    const blueprintContext = {
      version: this.blueprint?.version || '3.0.0',
      vehicleCategory: vehicleCat,
      noviceDriver: novice,
      legalInsideKmh,
      legalOutsideKmh: legalOutsideCap,
      approxLocationSpeedKmh: locationLimit.kmh,
      approxLocationSpeedBasis: locationLimit.basis,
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
      limitInput,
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
