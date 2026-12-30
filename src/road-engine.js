/**
 * Core offline driving intelligence engine for Road Companion.
 * Handles GPS accuracy gating, atlas position, speeding alerts with tolerance & hysteresis,
 * settlement geofences with hysteresis, route-ahead POI prioritisation with opening-hours disclosure,
 * and alert deduplication. What may be called a speed limit is decided only in speed-policy.js.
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
import { AtlasTracker, MATCH_DEFAULTS } from './atlas-index.js';
import {
  resolveVehicleCategory,
  resolveSpeedContext,
  findVerifiedReduction,
  statutoryVehicleCeiling,
} from './speed-policy.js';

const LIMIT_REPEAT_MS = 20 * 60 * 1000; // The same sign value is not repeated within this window
const SIGN_REMINDER_GAP_MS = 5 * 60 * 1000; // Generic "follow road signs" reminders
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
    this.evidence = options.evidence ?? [];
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
    this.setAtlas(options.atlas ?? null);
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

  /** Atlas index (AtlasIndex) or null. Position on the atlas works with or without a corridor pack. */
  setAtlas(index) {
    this.atlasTracker = index ? new AtlasTracker(index, { maxAccuracyM: this._atlasAccuracyM() }) : null;
  }

  /** The user may ask for stricter GPS, never for looser matching than the default. */
  _atlasAccuracyM() {
    return Math.min(MATCH_DEFAULTS.maxAccuracyM, this.settings.maxAccuracyMeters ?? MATCH_DEFAULTS.maxAccuracyM);
  }

  /** Reviewed road sign records. Each one is validated again on every use. */
  setEvidence(records) {
    this.evidence = Array.isArray(records) ? records : [];
  }

  _vehicleProfile() {
    return {
      category: this.settings.vehicleCategory || this.settings.vehicleClass,
      novice: Boolean(this.settings.noviceDriver),
    };
  }

  /** Speed context with no usable position: before the first fix, and when the GPS signal is lost. */
  resolveWithoutPosition(gpsState = 'good') {
    return resolveSpeedContext({ vehicleProfile: this._vehicleProfile(), gpsState, now: Date.now() });
  }

  /** Call when the GPS stops answering: whatever was known about the road no longer holds. */
  invalidateLocation() {
    this.atlasTracker?.reset();
    this.speedingStreak = 0;
    this.speedingActive = false;
    return this.resolveWithoutPosition('poor');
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
    if (this.atlasTracker) this.atlasTracker.opt.maxAccuracyM = this._atlasAccuracyM();
  }

  resetTripState() {
    this._setDirection(false);
    this.prevFix = null;
    this.atlasTracker?.reset();
    this.recentSpeeds = [];
    this.lastSnapshot = null;

    // Last verified sign value in force: { kmh, evidenceId, spokenAt }
    this.lastPosted = null;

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

  /** Repeats the last snapshot for a fix that cannot be trusted, without any limit or new alert. */
  _rejectFix(reason, now) {
    const speedContext = this.invalidateLocation();
    this.lastSnapshot = this.lastSnapshot
      && { ...this.lastSnapshot, speedContext, speeding: null, gpsQuality: 'poor', alerts: [], rejectedFix: reason };
    return this.lastSnapshot ?? { rejectedFix: reason, speedContext, alerts: [], position: null, gpsQuality: 'poor' };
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

    if (!Number.isFinite(now) || !Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) {
      return this._rejectFix('invalid', now);
    }
    if (this.prevFix && now < this.prevFix.timestamp) return this._rejectFix('out-of-order', now);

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

    // 3c. V3.0 inventory match (N5 and stretches without the atlas). Its geometry follows the surveyed direction (Xai-Xai -> Inhambane),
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

    // 4. Position on the V4 atlas, then the single speed policy decision
    const reported = rawFix.headingDeg != null && Number.isFinite(rawFix.headingDeg) ? headingDeg : null;
    const n5Ways = this.blueprint?.corridor_n1_n5?.filter(w => w.road_id !== 'N1') ?? [];
    const otherRoad = this.atlasTracker && gpsQuality !== 'poor'
      ? matchRoadSegment(lat, lon, headingDeg, speedKmh, n5Ways, { maxSnapMeters: 60, maxAlignmentDeg: 50 })
      : { matched: false };
    const atlasMatch = this.atlasTracker?.update(
      { lat, lon, accuracy, headingDeg: reported, speedKmh, timestamp: now },
      { otherRoadM: otherRoad.matched ? otherRoad.distMeters : null },
    ) ?? null;

    const roadMatch = gpsQuality === 'poor' || !this.pack?.roadSegments?.length
      ? { matched: false, reason: gpsQuality === 'poor' ? 'poor-gps' : 'no-corridor-pack' }
      : matchRoadSegment(lat, lon, headingDeg, speedKmh, this.pack.roadSegments, {
        maxSnapMeters: Math.min(80, Math.max(45, (accuracy ?? 20) * 1.4)),
        maxAlignmentDeg: 55,
      });
    const matchedRoadName = roadMatch.matched ? roadMatch.segment.name || roadMatch.segment.ref || 'Estrada mapeada' : null;

    // Older sources are only consulted where the atlas has no position: they never fill its unknowns
    const references = atlasMatch?.matchStatus === 'confident' ? [] : [
      { kmh: matchedCorridorSegment?.osm_maxspeed_kmh, source: 'OSM V3' },
      { kmh: roadMatch.segment?.maxSpeedKmh, source: roadMatch.segment?.maxSpeedSource?.startsWith('TomTom') ? 'TomTom' : 'OSM' },
    ];
    const vehicleProfile = this._vehicleProfile();
    const speedContext = resolveSpeedContext({
      match: atlasMatch,
      evidence: this.evidence,
      references,
      vehicleProfile,
      gpsState: gpsQuality === 'poor' ? 'poor' : 'good',
      now,
    });
    const vehicleCat = resolveVehicleCategory(vehicleProfile.category);
    const { postedLimitKmh, statutoryVehicleCeilingKmh: ceilingKmh } = speedContext;
    const verified = speedContext.numericRoadLimitVoiceAllowed;

    const pushSignReminder = () => {
      if (!this.settings.speedLimitAlerts || !this._canEmit('sign-reminder', now, SIGN_REMINDER_GAP_MS)) return;
      alerts.push({
        id: `al-${now}-sign-check`,
        category: 'speed_limit',
        priority: 3,
        dedupKey: 'sign-reminder',
        shortLabel: isPt ? 'Respeite a sinalização' : 'Follow road signs',
        text: isPt ? 'Atenção, respeite a sinalização.' : 'Attention, follow road signs.',
        timestamp: now,
      });
    };

    // 4b. Verified sign: announced when it starts to apply. A higher value only changes the card.
    if (verified) {
      const last = this.lastPosted;
      const increase = last != null && postedLimitKmh > last.kmh;
      const repeat = last != null && postedLimitKmh === last.kmh && now - last.spokenAt < LIMIT_REPEAT_MS;
      const speak = this.settings.speedLimitAlerts && !increase && !repeat;
      if (speak) {
        alerts.push({
          id: `al-${now}-limit`,
          category: 'speed_limit',
          priority: 2,
          dedupKey: `posted:${speedContext.evidenceId}`,
          evidenceId: speedContext.evidenceId,
          shortLabel: isPt ? `Limite sinalizado: ${postedLimitKmh} km/h` : `Posted limit: ${postedLimitKmh} km/h`,
          text: isPt
            ? `Limite sinalizado: ${postedLimitKmh} quilómetros por hora.`
            : `Posted limit: ${postedLimitKmh} kilometres per hour.`,
          timestamp: now,
        });
      }
      this.lastPosted = { kmh: postedLimitKmh, evidenceId: speedContext.evidenceId, spokenAt: speak || increase ? now : last?.spokenAt ?? now };
    } else if (this.lastPosted && atlasMatch?.matchStatus === 'confident') {
      this.lastPosted = null; // Drove out of the verified stretch
      pushSignReminder();
    }

    // 5. Speeding, with tolerance & hysteresis. Two separate events: over a verified sign, or over the
    // absolute legal maximum of the category/driver, which says nothing about the road being driven.
    let speeding = null;
    if (gpsQuality !== 'poor' && speedKmh != null) {
      const kind = verified && postedLimitKmh <= ceilingKmh ? 'posted' : 'ceiling';
      const limitKmh = kind === 'posted' ? postedLimitKmh : ceilingKmh;
      const tol = Math.max(0, Number(this.settings.speedingToleranceKmh ?? 5));

      if (speedKmh >= limitKmh + tol) {
        speeding = kind;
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
          const novice = kind === 'ceiling' && ceilingKmh < statutoryVehicleCeiling({ category: vehicleCat.id });
          const [reasonPt, reasonEn, labelPt, labelEn] = kind === 'posted'
            ? [`Limite sinalizado: ${limitKmh} quilómetros por hora.`, `Posted limit: ${limitKmh} kilometres per hour.`, `limite sinalizado ${limitKmh}`, `posted limit ${limitKmh}`]
            : novice
              ? ['Está acima do máximo legal para condutor recém-habilitado.', 'You are above the legal maximum for a novice driver.', 'acima do máximo de recém-habilitado', 'above the novice driver maximum']
              : ['Está acima do máximo legal da categoria do seu veículo.', 'You are above the legal maximum for your vehicle category.', 'acima do máximo da categoria', 'above the vehicle category maximum'];
          alerts.push({
            id: `al-${now}-speeding`,
            category: 'speeding',
            priority: 1,
            dedupKey: `speeding:${kind}:${speedContext.evidenceId ?? ''}`,
            ...(kind === 'posted' ? { evidenceId: speedContext.evidenceId } : {}),
            shortLabel: isPt ? `Velocidade ${speedKmh} km/h (${labelPt})` : `Speed ${speedKmh} km/h (${labelEn})`,
            text: isPt
              ? `Atenção: velocidade ${speedKmh} quilómetros por hora. ${reasonPt}`
              : `Attention: speed ${speedKmh} kilometres per hour. ${reasonEn}`,
            timestamp: now,
            meta: { speedKmh, kind, novice },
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
      alerts.push({
        id: `al-${now}-settle-${s.id}`,
        category: 'settlement',
        priority: 2,
        dedupKey: `settlement:${s.id}`,
        shortLabel: isPt ? `A entrar em ${s.name}` : `Entering ${s.name}`,
        text: isPt
          ? `A entrar em ${s.name}${districtNote}. Respeite a sinalização.`
          : `Entering ${s.name}${districtNote}. Follow road signs.`,
        timestamp: now,
        meta: { settlement: s },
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
    let verifiedReduction = null;

    if (gpsQuality !== 'poor') {
      const baseLookaheadM = Math.max(350, Math.min(1800, Number(this.settings.earlyWarningMeters ?? 800)));
      const effectiveLookaheadKm =
        speedKmh != null && speedKmh >= 85
          ? Math.max(baseLookaheadM / 1000, 1.2)
          : baseLookaheadM / 1000;

      verifiedReduction = findVerifiedReduction({
        context: speedContext,
        match: atlasMatch,
        evidence: this.evidence,
        vehicleProfile,
        lookaheadM: effectiveLookaheadKm * 1000,
        isConnected: (...a) => this.atlasTracker.index.isConnected(...a),
        now,
      });
      if (this.settings.earlySpeedWarning && verifiedReduction
        && this._canEmit(`verified-ahead:${verifiedReduction.evidenceId}`, now, 10 * 60 * 1000)) {
        const aheadKm = verifiedReduction.distanceAheadM / 1000;
        const distText = formatDistSpeech(verifiedReduction.distanceAheadM, aheadKm, isPt);
        const etaText = formatEtaSpeech(aheadKm, smoothedSpeedKmh, isPt);
        const kmh = verifiedReduction.valueKmh;
        alerts.push({
          id: `al-${now}-early-verified`,
          category: 'early_speed',
          priority: 1,
          dedupKey: `verified-ahead:${verifiedReduction.evidenceId}`,
          evidenceId: verifiedReduction.evidenceId,
          shortLabel: isPt ? `À frente (${distText}): limite sinalizado ${kmh} km/h` : `Ahead (${distText}): posted limit ${kmh} km/h`,
          text: isPt
            ? `Aviso antecipado: limite sinalizado de ${kmh} quilómetros por hora a ${distText}, ${etaText}.`
            : `Early warning: posted limit of ${kmh} kilometres per hour in ${distText}, ${etaText}.`,
          timestamp: now,
        });
      }

      // An unverified drop on the map is only a reason for an occasional reminder, never a number
      upcomingSpeedChange = verified ? null : findUpcomingSpeedChange(
        routeMatch,
        speedContext.osmReferenceKmh,
        this.pack?.roadSegments,
        { minAheadKm: 0.08, lookaheadKm: effectiveLookaheadKm },
      );
      if (this.settings.earlySpeedWarning && upcomingSpeedChange && this._canEmit('sign-reminder', now, SIGN_REMINDER_GAP_MS)) {
        const distText = formatDistSpeech(upcomingSpeedChange.distanceAheadMeters, upcomingSpeedChange.distanceAheadKm, isPt);
        const etaText = formatEtaSpeech(upcomingSpeedChange.distanceAheadKm, smoothedSpeedKmh, isPt);
        alerts.push({
          id: `al-${now}-early-speed`,
          category: 'early_speed',
          priority: 2,
          dedupKey: 'possible-reduction',
          shortLabel: isPt
            ? `Possível redução à frente (${distText}, ${etaText})`
            : `Possible speed reduction ahead (${distText}, ${etaText})`,
          text: isPt
            ? `Atenção, possível redução de velocidade a ${distText}, ${etaText}. Respeite a sinalização.`
            : `Attention, possible speed reduction ahead in ${distText}, ${etaText}. Follow road signs.`,
          timestamp: now,
          meta: { unverified: true },
        });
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
          alerts.push({
            id: `al-${now}-approach-${s.id}`,
            category: 'early_speed',
            priority: 2,
            dedupKey: `approach-town:${s.id}`,
            shortLabel: isPt
              ? `Aproximação de localidade: ${s.name} (${distText}, ${etaText})`
              : `Approaching locality: ${s.name} (${distText}, ${etaText})`,
            text: isPt
              ? `Atenção, aproximação de localidade: ${s.name}, a ${distText}, ${etaText}. Reduza se necessário e respeite a sinalização.`
              : `Attention, approaching locality: ${s.name}, in ${distText}, ${etaText}. Slow down if needed and follow road signs.`,
            timestamp: now,
            meta: {
              settlement: s,
              edgeAheadKm: upcomingSettlement.edgeAheadKm,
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

    const historicalRestriction = this.blueprint?.historicalRestrictions?.[0] ?? null;

    const blueprintContext = {
      version: this.blueprint?.version || '3.0.0',
      vehicleCategory: vehicleCat,
      noviceDriver: vehicleProfile.novice,
      legalInsideKmh: vehicleCat.insideKmh,
      legalOutsideKmh: ceilingKmh,
      matchedCorridorSegment,
      historicalRestriction,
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

    this.lastSnapshot = {
      position,
      gpsQuality,
      routeMatch,
      roadMatch,
      atlasMatch,
      speedContext,
      verifiedReduction,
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
    return this.lastSnapshot;
  }
}
