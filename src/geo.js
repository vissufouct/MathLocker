/**
 * Pure geospatial math and route-matching helpers for Road Companion.
 * Zero external dependencies; runs identically in Browser and Node tests.
 */

const EARTH_RADIUS_M = 6371000;
const DEG_TO_RAD = Math.PI / 180;
const RAD_TO_DEG = 180 / Math.PI;

export function haversineMeters(lat1, lon1, lat2, lon2) {
  const dLat = (lat2 - lat1) * DEG_TO_RAD;
  const dLon = (lon2 - lon1) * DEG_TO_RAD;
  const rLat1 = lat1 * DEG_TO_RAD;
  const rLat2 = lat2 * DEG_TO_RAD;
  const sinLat = Math.sin(dLat / 2);
  const sinLon = Math.sin(dLon / 2);
  const a = sinLat * sinLat + Math.cos(rLat1) * Math.cos(rLat2) * sinLon * sinLon;
  return 2 * EARTH_RADIUS_M * Math.atan2(Math.sqrt(a), Math.sqrt(Math.max(0, 1 - a)));
}

export function initialBearingDeg(lat1, lon1, lat2, lon2) {
  const rLat1 = lat1 * DEG_TO_RAD;
  const rLat2 = lat2 * DEG_TO_RAD;
  const dLon = (lon2 - lon1) * DEG_TO_RAD;
  const y = Math.sin(dLon) * Math.cos(rLat2);
  const x =
    Math.cos(rLat1) * Math.sin(rLat2) -
    Math.sin(rLat1) * Math.cos(rLat2) * Math.cos(dLon);
  return ((Math.atan2(y, x) * RAD_TO_DEG) + 360) % 360;
}

export function angleDiffDeg(a, b) {
  const diff = Math.abs(((a - b + 540) % 360) - 180);
  return diff;
}

export function bidirectionalAlignmentDeg(headingDeg, segmentBearingDeg) {
  const forward = angleDiffDeg(headingDeg, segmentBearingDeg);
  const reverse = angleDiffDeg(headingDeg, (segmentBearingDeg + 180) % 360);
  return Math.min(forward, reverse);
}

/**
 * Projects point (lat, lon) onto segment A -> B using local tangent-plane approximation.
 */
export function projectPointToSegment(lat, lon, aLat, aLon, bLat, bLon) {
  const cosLat = Math.cos(((aLat + bLat) * 0.5) * DEG_TO_RAD);
  const mPerDegLat = 111132.92;
  const mPerDegLon = 111319.49 * Math.max(0.01, cosLat);

  const ax = 0;
  const ay = 0;
  const bx = (bLon - aLon) * mPerDegLon;
  const by = (bLat - aLat) * mPerDegLat;
  const px = (lon - aLon) * mPerDegLon;
  const py = (lat - aLat) * mPerDegLat;

  const segLenSq = bx * bx + by * by;
  let t = 0;
  if (segLenSq > 1e-6) {
    t = Math.max(0, Math.min(1, ((px - ax) * bx + (py - ay) * by) / segLenSq));
  }

  const projX = ax + t * bx;
  const projY = ay + t * by;
  const dx = px - projX;
  const dy = py - projY;
  const distMeters = Math.hypot(dx, dy);

  const projLat = aLat + t * (bLat - aLat);
  const projLon = aLon + t * (bLon - aLon);
  const segmentBearingDeg = segLenSq > 1e-6 ? initialBearingDeg(aLat, aLon, bLat, bLon) : 0;

  return {
    distMeters,
    fraction: t,
    projLat,
    projLon,
    segmentBearingDeg,
    segmentLengthMeters: Math.sqrt(segLenSq),
  };
}

/**
 * Computes cumulative distance array in km for a polyline of [lat, lon] points.
 */
export function buildCumulativeDistKm(points) {
  if (!points || points.length === 0) return [];
  const cum = [0];
  for (let i = 1; i < points.length; i++) {
    const segM = haversineMeters(
      points[i - 1][0],
      points[i - 1][1],
      points[i][0],
      points[i][1],
    );
    cum.push(cum[i - 1] + segM / 1000);
  }
  return cum;
}

/**
 * Returns the same corridor pack oriented the other way (e.g. Maxixe -> Maputo), so every
 * "ahead along the route" helper works unchanged on the return trip. Does not mutate the input.
 */
export function reversePack(pack) {
  if (!pack?.routePoints?.length) return pack;
  const cum = pack.cumDistKm?.length === pack.routePoints.length
    ? pack.cumDistKm
    : buildCumulativeDistKm(pack.routePoints);
  const totalKm = cum[cum.length - 1];
  const flip = km => (km == null ? km : Number((totalKm - km).toFixed(3)));
  const flipItem = item => {
    const out = { ...item, routeKm: flip(item.routeKm) };
    if (item.routeStartKm != null || item.routeEndKm != null) {
      out.routeStartKm = flip(item.routeEndKm ?? item.routeStartKm);
      out.routeEndKm = flip(item.routeStartKm ?? item.routeEndKm);
    }
    return out;
  };
  const flipAll = list => (list ? list.map(flipItem).reverse() : list);
  return {
    ...pack,
    origin: pack.destination,
    destination: pack.origin ?? pack.destination,
    routePoints: [...pack.routePoints].reverse(),
    cumDistKm: cum.map(flip).reverse(),
    roadSegments: flipAll(pack.roadSegments),
    settlements: flipAll(pack.settlements),
    pois: flipAll(pack.pois),
    cautionZones: flipAll(pack.cautionZones),
    beachEntrances: flipAll(pack.beachEntrances),
  };
}

/**
 * Matches a GPS point to a route polyline.
 */
export function matchPointToRoute(lat, lon, routePoints, cumDistKm, options = {}) {
  const maxOnRouteMeters = options.maxOnRouteMeters ?? 1500;
  if (!routePoints || routePoints.length < 2) {
    return { onRoute: false, reason: 'no-route-geometry' };
  }

  const cum = cumDistKm && cumDistKm.length === routePoints.length
    ? cumDistKm
    : buildCumulativeDistKm(routePoints);

  let bestDist = Infinity;
  let bestIdx = 0;
  let bestProj = null;

  for (let i = 0; i < routePoints.length - 1; i++) {
    const a = routePoints[i];
    const b = routePoints[i + 1];
    // Fast bounding check (~0.05 deg ~ 5.5 km) before projection when we already have a close hit
    if (bestDist < 2000) {
      const minLat = Math.min(a[0], b[0]) - 0.03;
      const maxLat = Math.max(a[0], b[0]) + 0.03;
      const minLon = Math.min(a[1], b[1]) - 0.03;
      const maxLon = Math.max(a[1], b[1]) + 0.03;
      if (lat < minLat || lat > maxLat || lon < minLon || lon > maxLon) continue;
    }

    const proj = projectPointToSegment(lat, lon, a[0], a[1], b[0], b[1]);
    if (proj.distMeters < bestDist) {
      bestDist = proj.distMeters;
      bestIdx = i;
      bestProj = proj;
    }
  }

  const totalKm = cum[cum.length - 1];
  const segStartKm = cum[bestIdx];
  const segEndKm = cum[bestIdx + 1];
  const routeKm = segStartKm + bestProj.fraction * (segEndKm - segStartKm);
  const remainingKm = Math.max(0, totalKm - routeKm);

  return {
    onRoute: bestDist <= maxOnRouteMeters,
    distMeters: bestDist,
    routeKm,
    totalKm,
    remainingKm,
    segIndex: bestIdx,
    segmentBearingDeg: bestProj.segmentBearingDeg,
    projLat: bestProj.projLat,
    projLon: bestProj.projLon,
  };
}

/**
 * Matches a GPS position to a mapped road segment with an explicit speed limit.
 * Never infers speed limits if no mapped segment matches confidently.
 */
export function matchRoadSegment(lat, lon, headingDeg, speedKmh, roadSegments, options = {}) {
  const maxSnapMeters = options.maxSnapMeters ?? 65;
  const maxAlignmentDeg = options.maxAlignmentDeg ?? 55;
  const minSpeedForHeadingKmh = options.minSpeedForHeadingKmh ?? 10;

  if (!roadSegments || roadSegments.length === 0) {
    return { matched: false, reason: 'no-mapped-segments' };
  }

  const checkHeading =
    headingDeg != null &&
    Number.isFinite(headingDeg) &&
    speedKmh != null &&
    speedKmh >= minSpeedForHeadingKmh;

  let best = null;

  for (const seg of roadSegments) {
    if (!seg.points || seg.points.length < 2) continue;
    // Quick bbox reject on endpoints/min-max
    let segBestDist = Infinity;
    let segBestBearing = 0;

    for (let i = 0; i < seg.points.length - 1; i++) {
      const a = seg.points[i];
      const b = seg.points[i + 1];
      if (Math.abs(lat - a[0]) > 0.04 && Math.abs(lat - b[0]) > 0.04) continue;
      if (Math.abs(lon - a[1]) > 0.04 && Math.abs(lon - b[1]) > 0.04) continue;

      const proj = projectPointToSegment(lat, lon, a[0], a[1], b[0], b[1]);
      if (proj.distMeters < segBestDist) {
        segBestDist = proj.distMeters;
        segBestBearing = proj.segmentBearingDeg;
      }
    }

    if (segBestDist > maxSnapMeters) continue;

    let alignmentDeg = 0;
    if (checkHeading) {
      alignmentDeg = options.directional
        ? angleDiffDeg(headingDeg, segBestBearing)
        : bidirectionalAlignmentDeg(headingDeg, segBestBearing);
      if (alignmentDeg > maxAlignmentDeg) continue;
    }

    // Score prefers closer distance and better heading alignment
    const score = segBestDist + alignmentDeg * 0.5;
    if (!best || score < best.score) {
      best = {
        matched: true,
        segment: seg,
        distMeters: segBestDist,
        alignmentDeg,
        score,
      };
    }
  }

  if (!best) {
    return { matched: false, reason: 'no-confident-segment-match' };
  }
  return best;
}

/**
 * Ranks POIs prioritising services AHEAD along the route rather than raw straight-line proximity.
 */
export function rankServicesAhead(position, routeMatch, pois, destination, options = {}) {
  const maxAheadKm = options.maxAheadKm ?? 65;
  const maxCorridorOffsetM = options.maxCorridorOffsetM ?? 3500;
  const allowedCategories = options.allowedCategories ?? null; // Set or null

  if (!pois || pois.length === 0) return [];

  const { lat, lon, headingDeg, speedKmh } = position;
  const refBearing =
    headingDeg != null && Number.isFinite(headingDeg) && (speedKmh ?? 0) >= 8
      ? headingDeg
      : destination
        ? initialBearingDeg(lat, lon, destination.lat, destination.lon)
        : null;

  const ranked = [];

  for (const poi of pois) {
    if (allowedCategories && !allowedCategories.has(poi.category)) continue;

    const straightMeters = haversineMeters(lat, lon, poi.lat, poi.lon);
    const straightKm = straightMeters / 1000;

    if (routeMatch && routeMatch.onRoute && poi.routeKm != null) {
      const aheadKm = poi.routeKm - routeMatch.routeKm;
      const offsetM = poi.corridorOffsetMeters ?? straightMeters;

      // Ignore services already passed behind the vehicle (> 250m behind)
      if (aheadKm < -0.25) continue;
      if (aheadKm > maxAheadKm) continue;
      if (offsetM > maxCorridorOffsetM) continue;

      const effectiveAheadKm = Math.max(0, aheadKm);
      // Penalize off-highway detours so right-on-route services rank higher
      const detourPenaltyKm = (offsetM / 1000) * 2.2;
      const rankScore = effectiveAheadKm + detourPenaltyKm;

      ranked.push({
        ...poi,
        distanceAheadKm: Number(effectiveAheadKm.toFixed(1)),
        straightDistanceKm: Number(straightKm.toFixed(1)),
        corridorOffsetMeters: Math.round(offsetM),
        distanceBasis: 'route',
        rankScore,
      });
    } else {
      // Off-corridor fallback: use bearing toward destination or travel heading
      if (straightKm > maxAheadKm) continue;
      let angleOff = 0;
      if (refBearing != null) {
        const bearingToPoi = initialBearingDeg(lat, lon, poi.lat, poi.lon);
        angleOff = angleDiffDeg(refBearing, bearingToPoi);
        // Exclude services behind driver unless right next to them (< 400m)
        if (angleOff > 75 && straightMeters > 400) continue;
      }

      const lateralPenaltyKm = straightKm * Math.sin(angleOff * DEG_TO_RAD) * 1.5;
      const rankScore = straightKm + lateralPenaltyKm;

      ranked.push({
        ...poi,
        distanceAheadKm: Number(straightKm.toFixed(1)),
        straightDistanceKm: Number(straightKm.toFixed(1)),
        bearingOffsetDeg: Math.round(angleOff),
        distanceBasis: 'bearing-estimate',
        rankScore,
      });
    }
  }

  ranked.sort((a, b) => a.rankScore - b.rankScore);
  return ranked;
}

/**
 * Estimates remaining distance and ETA to destination.
 * Always explicitly labels whether the estimate is route-corridor based or straight-line fallback.
 */
export function computeDestinationEstimate(position, routeMatch, pack, destination, recentSpeedKmh) {
  if (!destination) {
    return { available: false, reason: 'no-destination' };
  }

  const straightKm = haversineMeters(
    position.lat,
    position.lon,
    destination.lat,
    destination.lon,
  ) / 1000;

  let remainingKm = null;
  let basis = 'straight-line-fallback';
  let reliableRoute = false;

  if (routeMatch && routeMatch.onRoute && Number.isFinite(routeMatch.remainingKm)) {
    remainingKm = routeMatch.remainingKm;
    basis = 'cached-route-corridor';
    reliableRoute = true;
  } else {
    // Do not pretend straight-line distance is a road route
    remainingKm = straightKm;
    basis = 'straight-line-fallback';
    reliableRoute = false;
  }

  // Average speed estimate: blend current smoothed speed (when cruising) with EN1 historical average (~70 km/h)
  const packAvgKmh =
    pack?.coverage?.corridorLengthKm && pack?.coverage?.estimatedDurationSec
      ? (pack.coverage.corridorLengthKm / (pack.coverage.estimatedDurationSec / 3600))
      : 72;

  let speedForEtaKmh = packAvgKmh;
  if (recentSpeedKmh != null && recentSpeedKmh >= 25 && recentSpeedKmh <= 130) {
    speedForEtaKmh = recentSpeedKmh * 0.45 + packAvgKmh * 0.55;
  }

  const etaMinutes = Math.max(1, Math.round((remainingKm / Math.max(20, speedForEtaKmh)) * 60));
  const etaDate = new Date((position.timestamp ?? Date.now()) + etaMinutes * 60000);

  return {
    available: true,
    reliableRoute,
    basis,
    destinationName: destination.name,
    remainingKm: Number(remainingKm.toFixed(1)),
    straightKm: Number(straightKm.toFixed(1)),
    etaMinutes,
    etaIso: etaDate.toISOString(),
    assumedSpeedKmh: Math.round(speedForEtaKmh),
  };
}

/**
 * Finds the next mapped speed-limit change ahead along the route for early warning.
 * Prioritises speed DROPS (or any mapped <= 80 km/h zone when coming from an unmapped stretch)
 * so the driver gets calm advance notice before hitting lower-speed road signs.
 */
export function findUpcomingSpeedChange(routeMatch, currentLimitKmh, roadSegments, options = {}) {
  if (!routeMatch?.onRoute || !roadSegments?.length) return null;
  const minAheadKm = options.minAheadKm ?? 0.08;
  const lookaheadKm = options.lookaheadKm ?? 1.2;

  let best = null;
  for (const seg of roadSegments) {
    if (seg.maxSpeedKmh == null) continue;
    // Ignore side-street segments off the main highway corridor during lookahead
    if (seg.isOnMainCorridor === false || (seg.corridorOffsetMeters != null && seg.corridorOffsetMeters > 140)) {
      continue;
    }

    const startKm = seg.routeStartKm ?? seg.routeKm;
    if (startKm == null) continue;
    const aheadKm = startKm - routeMatch.routeKm;
    if (aheadKm < minAheadKm || aheadKm > lookaheadKm) continue;

    // Early warning focuses on:
    // 1. Speed drops when current limit is known
    // 2. Any mapped speed zone <= 80 km/h when currently in an unknown/unmapped stretch
    const isDrop = currentLimitKmh != null && seg.maxSpeedKmh < currentLimitKmh;
    const isMappedZoneFromUnknown = currentLimitKmh == null && seg.maxSpeedKmh <= 80;
    if (!isDrop && !isMappedZoneFromUnknown) continue;

    if (!best || aheadKm < best.distanceAheadKm) {
      best = {
        segment: seg,
        maxSpeedKmh: seg.maxSpeedKmh,
        distanceAheadKm: Number(aheadKm.toFixed(2)),
        distanceAheadMeters: Math.round(aheadKm * 1000),
        isDrop,
        source: seg.maxSpeedSource || 'OpenStreetMap',
      };
    }
  }
  return best;
}

/**
 * Finds the next major town/settlement entry boundary ahead along the route (before entering geofence),
 * giving early warning to watch for reduced town speed signs even where OSM lacks maxspeed tags.
 */
export function findUpcomingSettlementApproach(routeMatch, settlements, insideIds, options = {}) {
  if (!routeMatch?.onRoute || !settlements?.length) return null;
  const minAheadKm = options.minAheadKm ?? 0.15;
  const lookaheadKm = options.lookaheadKm ?? 1.5;

  let best = null;
  for (const s of settlements) {
    if (insideIds?.has(s.id)) continue;
    if (s.routeKm == null) continue;
    const enterRadiusKm = (s.enterRadiusMeters ?? 2500) / 1000;
    const edgeAheadKm = (s.routeKm - enterRadiusKm) - routeMatch.routeKm;
    const centerAheadKm = s.routeKm - routeMatch.routeKm;

    // Trigger when approaching the town edge (0.15..1.5 km before geofence entry)
    if (edgeAheadKm < minAheadKm || edgeAheadKm > lookaheadKm) continue;
    if (centerAheadKm < 0.2) continue;

    if (!best || edgeAheadKm < best.edgeAheadKm) {
      best = {
        settlement: s,
        edgeAheadKm: Number(edgeAheadKm.toFixed(2)),
        edgeAheadMeters: Math.round(edgeAheadKm * 1000),
        centerAheadKm: Number(centerAheadKm.toFixed(1)),
      };
    }
  }
  return best;
}

/**
 * Finds the next road caution feature ahead along the route (toll plaza, speed bump, school, signals, camera).
 */
export function findUpcomingCautionZone(routeMatch, cautionZones, options = {}) {
  if (!routeMatch?.onRoute || !cautionZones?.length) return null;
  const minAheadKm = options.minAheadKm ?? 0.08;
  const lookaheadKm = options.lookaheadKm ?? 1.0;

  let best = null;
  for (const z of cautionZones) {
    if (z.routeKm == null) continue;
    const aheadKm = z.routeKm - routeMatch.routeKm;
    if (aheadKm < minAheadKm || aheadKm > lookaheadKm) continue;
    if (!best || aheadKm < best.distanceAheadKm) {
      best = {
        zone: z,
        distanceAheadKm: Number(aheadKm.toFixed(2)),
        distanceAheadMeters: Math.round(aheadKm * 1000),
      };
    }
  }
  return best;
}

/**
 * Projects live/cached traffic incidents onto the active route and ranks incidents AHEAD of the driver.
 * Filters out incidents already passed behind or far off the active highway corridor.
 */
export function locateIncidentsAhead(position, routeMatch, incidents, pack, destination, options = {}) {
  const maxAheadKm = options.maxAheadKm ?? 60;
  const maxCorridorOffsetM = options.maxCorridorOffsetM ?? 2500;
  if (!incidents?.length) return [];

  const located = [];
  const hasPos = position && Number.isFinite(position.lat) && Number.isFinite(position.lon);
  const refBearing =
    hasPos && position.headingDeg != null && (position.speedKmh ?? 0) >= 8
      ? position.headingDeg
      : hasPos && destination
        ? initialBearingDeg(position.lat, position.lon, destination.lat, destination.lon)
        : null;

  for (const inc of incidents) {
    const hasCoords = Number.isFinite(inc.lat) && Number.isFinite(inc.lon);

    if (!hasPos || !hasCoords) {
      located.push({
        ...inc,
        distanceAheadKm: null,
        corridorOffsetMeters: null,
        positionBasis: hasCoords ? 'no-gps' : 'unlocated',
        isAhead: true,
      });
      continue;
    }

    const straightM = haversineMeters(position.lat, position.lon, inc.lat, inc.lon);
    const straightKm = straightM / 1000;

    if (routeMatch?.onRoute && pack?.routePoints?.length >= 2) {
      const incMatch = matchPointToRoute(inc.lat, inc.lon, pack.routePoints, pack.cumDistKm, {
        maxOnRouteMeters: maxCorridorOffsetM,
      });
      if (!incMatch.onRoute) continue; // Off corridor (e.g. parallel side town road)

      const aheadKm = incMatch.routeKm - routeMatch.routeKm;
      // Ignore incidents already passed (> 400m behind) or too far ahead
      if (aheadKm < -0.4 || aheadKm > maxAheadKm) continue;

      located.push({
        ...inc,
        distanceAheadKm: Number(Math.max(0, aheadKm).toFixed(1)),
        straightDistanceKm: Number(straightKm.toFixed(1)),
        corridorOffsetMeters: Math.round(incMatch.distMeters),
        routeKm: Number(incMatch.routeKm.toFixed(1)),
        positionBasis: 'route-ahead',
        isAhead: true,
      });
    } else {
      if (straightKm > maxAheadKm) continue;
      if (refBearing != null && straightM > 500) {
        const bearing = initialBearingDeg(position.lat, position.lon, inc.lat, inc.lon);
        if (angleDiffDeg(refBearing, bearing) > 85) continue;
      }
      located.push({
        ...inc,
        distanceAheadKm: Number(straightKm.toFixed(1)),
        straightDistanceKm: Number(straightKm.toFixed(1)),
        corridorOffsetMeters: null,
        positionBasis: 'bearing-ahead',
        isAhead: true,
      });
    }
  }

  located.sort((a, b) => {
    if (a.distanceAheadKm == null && b.distanceAheadKm == null) return 0;
    if (a.distanceAheadKm == null) return 1;
    if (b.distanceAheadKm == null) return -1;
    return a.distanceAheadKm - b.distanceAheadKm;
  });

  return located;
}

/**
 * Computes a rolling ahead-of-vehicle bounding box (strictly < 9,000 km² for TomTom v5 compliance)
 * and a flow probe point ~3 km ahead along the route for real-time traffic queries.
 */
export function computeTrafficQueryWindow(position, routeMatch, pack, destination, options = {}) {
  const aheadKm = options.aheadKm ?? 45;
  const probeAheadKm = options.probeAheadKm ?? 3.0;

  if (!position || !Number.isFinite(position.lat) || !Number.isFinite(position.lon)) {
    // Fallback to Maxixe approach window if no GPS fix yet
    const lat = destination?.lat ?? -23.8597;
    const lon = destination?.lon ?? 35.3472;
    return {
      bbox: [lon - 0.35, lat - 0.35, lon + 0.35, lat + 0.35],
      center: { lat, lon },
      probePoint: { lat, lon, aheadKm: 0 },
      radiusMeters: 35000,
    };
  }

  let samplePts = [[position.lat, position.lon]];
  let probePoint = { lat: position.lat, lon: position.lon, aheadKm: 0 };

  if (routeMatch?.onRoute && pack?.routePoints?.length >= 2 && pack?.cumDistKm?.length) {
    const startKm = Math.max(0, routeMatch.routeKm - 3);
    const endKm = routeMatch.routeKm + aheadKm;
    const probeTargetKm = routeMatch.routeKm + probeAheadKm;
    let bestProbeDiff = Infinity;

    for (let i = 0; i < pack.routePoints.length; i++) {
      const km = pack.cumDistKm[i];
      if (km >= startKm && km <= endKm) {
        samplePts.push(pack.routePoints[i]);
      }
      const diff = Math.abs(km - probeTargetKm);
      if (km >= routeMatch.routeKm && diff < bestProbeDiff) {
        bestProbeDiff = diff;
        probePoint = {
          lat: pack.routePoints[i][0],
          lon: pack.routePoints[i][1],
          aheadKm: Number((km - routeMatch.routeKm).toFixed(1)),
        };
      }
    }
  } else {
    // Off-route: build box spanning 25 km radius around current position shifted slightly toward destination
    const pad = 0.25;
    samplePts.push([position.lat - pad, position.lon - pad], [position.lat + pad, position.lon + pad]);
  }

  let minLat = Infinity, maxLat = -Infinity, minLon = Infinity, maxLon = -Infinity;
  for (const [lat, lon] of samplePts) {
    if (lat < minLat) minLat = lat;
    if (lat > maxLat) maxLat = lat;
    if (lon < minLon) minLon = lon;
    if (lon > maxLon) maxLon = lon;
  }

  // Pad by ~8 km (0.08 deg) and clamp max span to 0.85 deg (~90 km x 90 km <= 8,100 km² < TomTom 10,000 km² max)
  const pad = 0.08;
  minLat -= pad;
  maxLat += pad;
  minLon -= pad;
  maxLon += pad;

  const midLat = (minLat + maxLat) / 2;
  const midLon = (minLon + maxLon) / 2;
  if (maxLat - minLat > 0.82) {
    minLat = midLat - 0.41;
    maxLat = midLat + 0.41;
  }
  if (maxLon - minLon > 0.82) {
    minLon = midLon - 0.41;
    maxLon = midLon + 0.41;
  }

  return {
    bbox: [
      Number(minLon.toFixed(5)),
      Number(minLat.toFixed(5)),
      Number(maxLon.toFixed(5)),
      Number(maxLat.toFixed(5)),
    ],
    center: { lat: Number(midLat.toFixed(5)), lon: Number(midLon.toFixed(5)) },
    probePoint,
    radiusMeters: 35000,
  };
}

/**
 * Ranks well-known beach and resort turnoffs/entrances AHEAD along the route.
 * Excludes entrances already passed behind the vehicle.
 */
export function findUpcomingBeachEntrances(position, routeMatch, beachEntrances, destination, options = {}) {
  const maxAheadKm = options.maxAheadKm ?? 120;
  if (!beachEntrances?.length) return [];

  const { lat, lon, headingDeg, speedKmh } = position;
  const refBearing =
    headingDeg != null && Number.isFinite(headingDeg) && (speedKmh ?? 0) >= 8
      ? headingDeg
      : destination
        ? initialBearingDeg(lat, lon, destination.lat, destination.lon)
        : null;

  const upcoming = [];

  for (const ent of beachEntrances) {
    const straightKm = haversineMeters(lat, lon, ent.lat, ent.lon) / 1000;

    if (routeMatch?.onRoute && ent.routeKm != null) {
      const aheadKm = ent.routeKm - routeMatch.routeKm;
      if (aheadKm < -0.3 || aheadKm > maxAheadKm) continue;
      upcoming.push({
        ...ent,
        distanceAheadKm: Number(Math.max(0, aheadKm).toFixed(1)),
        distanceAheadMeters: Math.round(Math.max(0, aheadKm) * 1000),
        distanceBasis: 'route',
      });
    } else {
      if (straightKm > maxAheadKm) continue;
      if (refBearing != null && straightKm > 0.5) {
        const bearing = initialBearingDeg(lat, lon, ent.lat, ent.lon);
        if (angleDiffDeg(refBearing, bearing) > 75) continue;
      }
      upcoming.push({
        ...ent,
        distanceAheadKm: Number(straightKm.toFixed(1)),
        distanceAheadMeters: Math.round(straightKm * 1000),
        distanceBasis: 'bearing-estimate',
      });
    }
  }

  upcoming.sort((a, b) => a.distanceAheadKm - b.distanceAheadKm);
  return upcoming;
}


