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
} from './geo.js';

export const DEFAULT_SETTINGS = {
  language: 'en-GB',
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
  poiAlerts: true,
  poiCategories: {
    fuel: true,
    restaurant: true,
    rest_stop: true,
    hospital: true,
    repair: true,
  },
  trafficAlerts: true,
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
                shortLabel: `Mapped limit ${candidateLimit} km/h`,
                text: `Mapped speed limit ${candidateLimit} kilometres per hour. Follow posted road signs.`,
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
          // Candidate not yet confirmed — display Unknown rather than premature guess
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
                  shortLabel: 'Speed limit unknown',
                  text: 'Mapped speed limit is now unknown. Follow posted road signs.',
                  timestamp: now,
                });
              }
            }
          }
          mappedLimitKmh = null;
          limitStatus = 'unknown';
        } else {
          // Single-fix brief gap: hold confirmed limit for 1 fix before dropping to unknown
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
              shortLabel: `Speed ${speedKmh} in ${mappedLimitKmh} zone`,
              text: `Speed ${speedKmh} kilometres per hour. Mapped limit is ${mappedLimitKmh}.`,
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
          const lastAnn = this.lastSettlementAnnouncedAt.get(s.id) ?? 0;
          // 15 minute re-entry cooldown per settlement
          if (this.settings.settlementAlerts && now - lastAnn >= 15 * 60 * 1000) {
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
              shortLabel: `Entering ${s.name}`,
              text: `Entering ${s.name}${districtNote}.`,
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

    // Announce approaching service ahead (within 0.3..3.0 km ahead, once per 30 min per POI)
    if (this.settings.poiAlerts && gpsQuality !== 'poor' && nextServices.length > 0) {
      for (const poi of nextServices) {
        const triggerKm = poi.category === 'restaurant' ? 2.0 : 3.5;
        if (poi.distanceAheadKm >= 0.2 && poi.distanceAheadKm <= triggerKm) {
          const lastPoiAnn = this.announcedPoiAt.get(poi.id) ?? 0;
          if (now - lastPoiAnn >= 30 * 60 * 1000) {
            this.announcedPoiAt.set(poi.id, now);
            const catLabel = POI_CATEGORY_LABELS[poi.category] || 'Service';
            const distText =
              poi.distanceAheadKm < 1
                ? `${Math.round(poi.distanceAheadKm * 1000)} metres`
                : `${poi.distanceAheadKm.toFixed(1)} kilometres`;
            const hoursNote = poi.openingHoursVerified
              ? `Listed hours: ${poi.openingHours}.`
              : 'Opening hours unverified.';
            alerts.push({
              id: `al-${now}-poi-${poi.id}`,
              category: 'poi',
              priority: 3,
              dedupKey: `poi:${poi.id}`,
              shortLabel: `${catLabel}: ${poi.name} (${poi.distanceAheadKm.toFixed(1)} km)`,
              text: `${catLabel} ahead in ${distText}: ${poi.name}. ${hoursNote}`,
              timestamp: now,
              meta: { poi },
            });
            break; // At most one POI announcement per fix to avoid chatter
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
      // Scale lookahead up slightly at highway speeds so driver has ~30-40s calm advance notice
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
        const lastWarn = this.announcedEarlySpeedAt.get(key) ?? 0;
        if (now - lastWarn >= 10 * 60 * 1000) {
          this.announcedEarlySpeedAt.set(key, now);
          const distText =
            upcomingSpeedChange.distanceAheadMeters < 1000
              ? `${Math.round(upcomingSpeedChange.distanceAheadMeters / 50) * 50} metres`
              : `${upcomingSpeedChange.distanceAheadKm.toFixed(1)} kilometres`;
          const verb = upcomingSpeedChange.isDrop ? 'drops to' : 'is';
          alerts.push({
            id: `al-${now}-early-speed`,
            category: 'early_speed',
            priority: 1,
            dedupKey: `early-speed:${upcomingSpeedChange.maxSpeedKmh}`,
            shortLabel: `Ahead ${distText}: limit ${upcomingSpeedChange.maxSpeedKmh} km/h`,
            text: `Early warning: mapped speed limit ${verb} ${upcomingSpeedChange.maxSpeedKmh} in ${distText}. Watch for road signs.`,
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
        const lastTownWarn = this.announcedTownApproachAt.get(s.id) ?? 0;
        if (now - lastTownWarn >= 15 * 60 * 1000) {
          this.announcedTownApproachAt.set(s.id, now);
          const distText =
            upcomingSettlement.edgeAheadMeters < 1000
              ? `${Math.round(upcomingSettlement.edgeAheadMeters / 50) * 50} metres`
              : `${upcomingSettlement.edgeAheadKm.toFixed(1)} kilometres`;
          alerts.push({
            id: `al-${now}-approach-${s.id}`,
            category: 'early_speed',
            priority: 2,
            dedupKey: `approach-town:${s.id}`,
            shortLabel: `Approaching ${s.name} (${distText}) — check signs`,
            text: `Early warning: approaching ${s.name} in ${distText}. Watch for reduced town speed signs.`,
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
        const lastHaz = this.announcedCautionAt.get(z.id) ?? 0;
        if (now - lastHaz >= 15 * 60 * 1000) {
          this.announcedCautionAt.set(z.id, now);
          const distText =
            upcomingCaution.distanceAheadMeters < 1000
              ? `${Math.round(upcomingCaution.distanceAheadMeters / 50) * 50} metres`
              : `${upcomingCaution.distanceAheadKm.toFixed(1)} kilometres`;
          alerts.push({
            id: `al-${now}-caution-${z.id}`,
            category: 'caution',
            priority: 2,
            dedupKey: `caution:${z.id}`,
            shortLabel: `${z.label} in ${distText}`,
            text: `Caution ahead in ${distText}: ${z.label}. Watch for signs and traffic.`,
            timestamp: now,
            meta: { zone: z, distanceAheadKm: upcomingCaution.distanceAheadKm },
          });
        }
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
