import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import {
  haversineMeters,
  matchPointToRoute,
  matchRoadSegment,
  rankServicesAhead,
  computeDestinationEstimate,
  locateIncidentsAhead,
  computeTrafficQueryWindow,
  initialBearingDeg,
  reversePack,
} from '../src/geo.js';
import { RoadEngine, VEHICLE_CATEGORIES, estimateArrivalMinutes, formatEtaSpeech } from '../src/road-engine.js';
import {
  evaluateTrafficState,
  TrafficManager,
  normalizeTomTomIncidents,
  normalizeHereTraffic,
} from '../src/traffic.js';
import { buildSimulationTracks } from '../src/simulator.js';
import { localizePack } from '../src/locale-pt.js';
import { buildGpxExport } from '../src/storage.js';

const pack = JSON.parse(
  await fs.readFile(new URL('../data/mozambique-en1-maxixe.json', import.meta.url), 'utf8'),
);
const blueprint = JSON.parse(
  await fs.readFile(new URL('../data/mozambique-speed-blueprint-v3.json', import.meta.url), 'utf8'),
);

test('Bundled Mozambique EN1 corridor pack has genuine OSM data and attribution', () => {
  assert.ok(pack.routePoints.length > 100);
  assert.ok(pack.roadSegments.length > 50);
  assert.ok(pack.settlements.length > 20);
  assert.ok(pack.pois.length > 100);
  assert.match(pack.attribution, /OpenStreetMap/i);
  assert.match(pack.destination.name, /Maxixe/i);
  assert.ok(pack.downloadedAt);
  assert.ok(pack.version);
});

test('Never infers unknown legal speed limit on unmapped road stretch', () => {
  const engine = new RoadEngine({ pack });
  // Choose an unmapped point far from any maxspeed segment
  const snap = engine.processFix({
    lat: -24.42,
    lon: 34.95,
    accuracy: 10,
    speedMps: 85 / 3.6,
    headingDeg: 45,
    timestamp: 1000000,
  });

  assert.equal(snap.mappedLimitKmh, null);
  assert.equal(snap.limitStatus, 'unknown');
  assert.equal(snap.speeding, false);
});

test('Suppresses uncertain speed-limit and speeding alerts when GPS accuracy is poor', () => {
  const seg = pack.roadSegments.find(s => s.maxSpeedKmh <= 60 && s.points.length >= 2);
  assert.ok(seg, 'Expected a <=60 km/h mapped segment in EN1 pack');

  const engine = new RoadEngine({ pack, settings: { maxAccuracyMeters: 50 } });
  const mid = seg.points[0];

  // Poor accuracy (±95m) right on top of a mapped 60 km/h segment while going 100 km/h
  const snap = engine.processFix({
    lat: mid[0],
    lon: mid[1],
    accuracy: 95,
    speedMps: 100 / 3.6,
    headingDeg: null,
    timestamp: 1000000,
  });

  assert.equal(snap.gpsQuality, 'poor');
  assert.equal(snap.mappedLimitKmh, null);
  assert.equal(snap.limitStatus, 'uncertain-gps');
  assert.equal(snap.speeding, false);
  assert.equal(snap.alerts.filter(a => a.category === 'speed_limit' || a.category === 'speeding').length, 0);
});

test('Matches mapped speed limit, announces approximate location speed by default, warns after confirmation, and supports strict non-numeric mode', () => {
  const seg = pack.roadSegments.find(s => s.maxSpeedKmh === 60 && s.points.length >= 2)
    || pack.roadSegments.find(s => s.maxSpeedKmh <= 80 && s.points.length >= 2);
  assert.ok(seg);
  const pt = seg.points[0];

  // 1. Strict V3.0 non-numeric opt-out (allowUnvalidatedNumericVoice: false): non-numeric reminder, NO numeric speeding alert on unvalidated OSM
  const strictEngine = new RoadEngine({ pack, blueprint, settings: { speedingToleranceKmh: 5, allowUnvalidatedNumericVoice: false } });
  const v3s1 = strictEngine.processFix({ lat: pt[0], lon: pt[1], accuracy: 8, speedMps: (seg.maxSpeedKmh + 15) / 3.6, timestamp: 1000000 });
  const v3s2 = strictEngine.processFix({ lat: pt[0], lon: pt[1], accuracy: 8, speedMps: (seg.maxSpeedKmh + 15) / 3.6, timestamp: 1003000 });
  assert.equal(v3s1.alerts.filter(a => a.category === 'speed_limit' && a.meta?.nonNumericV3).length, 1);
  assert.equal(v3s2.alerts.filter(a => a.category === 'speeding').length, 0);

  // 2. Default (allowUnvalidatedNumericVoice: true): announces approximate location speed, warns after confirmation, deduplicates
  const engine = new RoadEngine({ pack, blueprint, settings: { speedingToleranceKmh: 5 } });

  // Fix 1: enters mapped limit zone at safe speed -> announces mapped limit once
  const s1 = engine.processFix({
    lat: pt[0],
    lon: pt[1],
    accuracy: 8,
    speedMps: (seg.maxSpeedKmh - 5) / 3.6,
    timestamp: 1000000,
  });
  assert.equal(s1.mappedLimitKmh, seg.maxSpeedKmh);
  assert.equal(s1.alerts.filter(a => a.category === 'speed_limit').length, 1);

  // Fix 2: same zone -> no duplicate speed_limit alert
  const s2 = engine.processFix({
    lat: pt[0],
    lon: pt[1],
    accuracy: 8,
    speedMps: (seg.maxSpeedKmh + 12) / 3.6,
    timestamp: 1003000,
  });
  assert.equal(s2.alerts.filter(a => a.category === 'speed_limit').length, 0);
  // First speeding fix (streak=1) does not fire yet to suppress 1-fix spikes
  assert.equal(s2.alerts.filter(a => a.category === 'speeding').length, 0);

  // Fix 3: sustained speeding (streak=2) -> fires speeding warning once
  const s3 = engine.processFix({
    lat: pt[0],
    lon: pt[1],
    accuracy: 8,
    speedMps: (seg.maxSpeedKmh + 12) / 3.6,
    timestamp: 1006000,
  });
  assert.equal(s3.speeding, true);
  assert.equal(s3.alerts.filter(a => a.category === 'speeding').length, 1);

  // Fix 4 (3s later): suppressed by cooldown
  const s4 = engine.processFix({
    lat: pt[0],
    lon: pt[1],
    accuracy: 8,
    speedMps: (seg.maxSpeedKmh + 15) / 3.6,
    timestamp: 1009000,
  });
  assert.equal(s4.alerts.filter(a => a.category === 'speeding').length, 0);
});

test('Settlement geofence hysteresis announces town entry once despite edge oscillation and filters villages by default', () => {
  const town = pack.settlements.find(s => s.isMajor && s.name.toLowerCase().includes('inharrime'))
    || pack.settlements.find(s => s.isMajor);
  assert.ok(town);

  const engine = new RoadEngine({ pack, settings: { includeVillages: false } });
  const enterDeg = town.enterRadiusMeters / 111132;

  // Outside
  let s = engine.processFix({ lat: town.lat - enterDeg * 1.6, lon: town.lon, accuracy: 10, timestamp: 1000000 });
  assert.equal(s.alerts.filter(a => a.category === 'settlement').length, 0);

  // Enters (< enterRadius) -> announces ONCE
  s = engine.processFix({ lat: town.lat - enterDeg * 0.8, lon: town.lon, accuracy: 10, timestamp: 1005000 });
  const townAlerts = s.alerts.filter(a => a.category === 'settlement' && a.meta.settlement.id === town.id);
  assert.equal(townAlerts.length, 1);
  assert.equal(s.currentSettlement?.id, town.id);

  // Jitters back outside enterRadius (1.1x) but still inside exitRadius (1.35x) -> remains inside, NO re-entry alert
  s = engine.processFix({ lat: town.lat - enterDeg * 1.1, lon: town.lon, accuracy: 10, timestamp: 1010000 });
  assert.equal(s.alerts.filter(a => a.category === 'settlement').length, 0);
  assert.equal(s.currentSettlement?.id, town.id);

  // Re-approaches inside enterRadius (0.7x) -> still NO duplicate alert!
  s = engine.processFix({ lat: town.lat - enterDeg * 0.7, lon: town.lon, accuracy: 10, timestamp: 1015000 });
  assert.equal(s.alerts.filter(a => a.category === 'settlement').length, 0);

  // Verify small village is ignored when includeVillages=false
  const village = pack.settlements.find(v => !v.isMajor);
  if (village) {
    const sv = engine.processFix({ lat: village.lat, lon: village.lon, accuracy: 10, timestamp: 1020000 });
    assert.equal(sv.alerts.filter(a => a.meta?.settlement?.id === village.id).length, 0);

    // Enable villages and verify village now announces
    engine.updateSettings({ includeVillages: true });
    const sv2 = engine.processFix({ lat: village.lat, lon: village.lon, accuracy: 10, timestamp: 1025000 });
    assert.equal(sv2.alerts.filter(a => a.meta?.settlement?.id === village.id).length, 1);
  }
});

test('Prioritises services AHEAD along the route, ignores services behind, and distinguishes unverified opening hours', () => {
  // Place driver at km ~215 (just north of Xai-Xai heading toward Maxixe)
  const idx = pack.cumDistKm.findIndex(km => km >= 215);
  const [lat, lon] = pack.routePoints[idx];
  const routeMatch = matchPointToRoute(lat, lon, pack.routePoints, pack.cumDistKm);
  assert.equal(routeMatch.onRoute, true);

  const syntheticPois = [
    {
      id: 'behind-close',
      name: 'Station Behind Driver',
      category: 'fuel',
      lat: lat - 0.004,
      lon: lon - 0.004,
      routeKm: routeMatch.routeKm - 1.5, // 1.5 km BEHIND
      corridorOffsetMeters: 50,
      openingHours: '24/7',
      openingHoursVerified: true,
    },
    {
      id: 'ahead-detour',
      name: 'Off-Road Detour Fuel',
      category: 'fuel',
      lat: lat + 0.02,
      lon: lon + 0.02,
      routeKm: routeMatch.routeKm + 2.5,
      corridorOffsetMeters: 2200, // 2.2 km off highway
      openingHours: null,
      openingHoursVerified: false,
    },
    {
      id: 'ahead-on-en1',
      name: 'On-Highway EN1 Fuel',
      category: 'fuel',
      lat: lat + 0.03,
      lon: lon + 0.03,
      routeKm: routeMatch.routeKm + 3.2,
      corridorOffsetMeters: 60, // right on EN1
      openingHours: null,
      openingHoursVerified: false,
    },
  ];

  const ranked = rankServicesAhead({ lat, lon, headingDeg: 45, speedKmh: 80 }, routeMatch, syntheticPois, pack.destination);
  // Behind driver MUST be excluded
  assert.equal(ranked.some(p => p.id === 'behind-close'), false);
  // On-highway EN1 service (score 3.2 + 0.13 = 3.33) MUST beat off-road detour (score 2.5 + 4.84 = 7.34)
  assert.equal(ranked[0].id, 'ahead-on-en1');
  assert.equal(ranked[0].openingHoursVerified, false);
  assert.equal(ranked[0].distanceBasis, 'route');
});

test('Traffic manager marks stale reports honestly, never claims road is clear offline, and recovers on reconnect', async () => {
  const now = 2_000_000;
  const freshReport = {
    source: 'TestFeed',
    fetchedAt: now - 3 * 60 * 1000, // 3m ago
    items: [{ id: 'inc-1', title: 'Bridge works', road: 'EN1' }],
  };

  // Fresh & online -> live
  const stLive = evaluateTrafficState(freshReport, { now, isOnline: true, feedUrl: 'https://example.test/feed', staleMinutes: 15 });
  assert.equal(stLive.status, 'live');
  assert.equal(stLive.isLive, true);

  // Offline with cached report -> NOT live, explicitly warns cannot assume no new incidents
  const stOfflineCached = evaluateTrafficState(freshReport, { now, isOnline: false, feedUrl: 'https://example.test/feed', staleMinutes: 15 });
  assert.equal(stOfflineCached.status, 'offline-cached');
  assert.equal(stOfflineCached.isLive, false);
  assert.match(stOfflineCached.summary, /pode haver novos incidentes/i);

  // Aged 25 minutes while online -> STALE, never live
  const stStale = evaluateTrafficState(
    { ...freshReport, fetchedAt: now - 25 * 60 * 1000 },
    { now, isOnline: true, feedUrl: 'https://example.test/feed', staleMinutes: 15 },
  );
  assert.equal(stStale.status, 'stale');
  assert.equal(stStale.isLive, false);
  assert.equal(stStale.isStale, true);

  // Offline with no cache -> never assumes clear
  const stOfflineNone = evaluateTrafficState(null, { now, isOnline: false, feedUrl: 'https://example.test/feed', staleMinutes: 15 });
  assert.equal(stOfflineNone.status, 'offline-none');
  assert.match(stOfflineNone.summary, /Não assuma que a estrada está livre/i);

  // Disconnect/reconnect recovery with deduplication
  let calls = 0;
  const manager = new TrafficManager({
    feedUrl: 'https://example.test/traffic.json',
    fetchImpl: async () => {
      calls++;
      if (calls === 1) throw new Error('network down');
      return {
        ok: true,
        json: async () => ({
          incidents: [
            { id: 'dup-1', title: 'Flooding near Inharrime' },
            { id: 'dup-1', title: 'Flooding near Inharrime' },
          ],
        }),
      };
    },
  });

  const failedState = await manager.refresh(true);
  assert.equal(failedState.status, 'error');
  assert.equal(manager.retryAttempt, 1);

  const recovered = await manager.refresh(true);
  assert.equal(recovered.status, 'live');
  assert.equal(recovered.items.length, 1); // deduplicated!
  manager.destroy();
});

test('Destination ETA labels route-corridor vs straight-line estimates honestly', () => {
  const [lat, lon] = pack.routePoints[Math.floor(pack.routePoints.length / 2)];
  const routeMatch = matchPointToRoute(lat, lon, pack.routePoints, pack.cumDistKm);
  const estOnRoute = computeDestinationEstimate({ lat, lon, timestamp: 1000000 }, routeMatch, pack, pack.destination, 80);
  assert.equal(estOnRoute.available, true);
  assert.equal(estOnRoute.reliableRoute, true);
  assert.equal(estOnRoute.basis, 'cached-route-corridor');

  const offRouteMatch = matchPointToRoute(-19.84, 34.84, pack.routePoints, pack.cumDistKm);
  const estOffRoute = computeDestinationEstimate({ lat: -19.84, lon: 34.84, timestamp: 1000000 }, offRouteMatch, pack, pack.destination, 80);
  assert.equal(estOffRoute.reliableRoute, false);
  assert.equal(estOffRoute.basis, 'straight-line-fallback');
});

test('Built-in simulation tracks build cleanly and GPX export produces valid XML', () => {
  const tracks = buildSimulationTracks(pack);
  assert.ok(tracks.length >= 3);
  for (const t of tracks) {
    assert.ok(t.fixes.length >= 5);
  }
  const gpx = buildGpxExport([{ lat: -23.8597, lon: 35.3472, timestamp: Date.now(), speedKmh: 60, accuracy: 8 }]);
  assert.match(gpx, /<gpx version="1\.1"/);
  assert.match(gpx, /lat="-23\.859700"/);
});

test('Emits calm early warning ahead of mapped speed-limit drop (V3.0 non-numeric default + opt-in numeric) and deduplicates it', () => {
  // Find a main-corridor 60 km/h segment along EN1 (> 300 km where 80->60 transitions occur)
  const targetSeg = pack.roadSegments.find(
    s => s.isOnMainCorridor && s.maxSpeedKmh === 60 && (s.routeStartKm ?? s.routeKm) > 340,
  );
  assert.ok(targetSeg, 'Expected a main-corridor 60 km/h segment near Quissico/Inharrime');

  const targetKm = targetSeg.routeStartKm ?? targetSeg.routeKm;
  // Place vehicle ~0.65 km BEFORE the 60 km/h segment moving at 90 km/h
  const approachIdx = pack.cumDistKm.findIndex(km => km >= targetKm - 0.65);
  assert.ok(approachIdx >= 0);
  const [lat, lon] = pack.routePoints[approachIdx];

  // 1. Default mode (allowUnvalidatedNumericVoice: true): always speaks approximate speed + ETA minutes in pt-PT and en-GB
  const engine = new RoadEngine({
    pack,
    blueprint,
    settings: { earlySpeedWarning: true, earlyWarningMeters: 900 },
  });
  assert.equal(engine.settings.language, 'pt-PT');
  assert.equal(engine.settings.allowUnvalidatedNumericVoice, true);
  const snap1 = engine.processFix({
    lat,
    lon,
    accuracy: 10,
    speedMps: 90 / 3.6,
    headingDeg: 40,
    timestamp: 1000000,
  });

  // 2. Strict non-numeric opt-out (allowUnvalidatedNumericVoice: false): non-numeric warning with ETA minutes
  const engineStrict = new RoadEngine({
    pack,
    blueprint,
    settings: { earlySpeedWarning: true, earlyWarningMeters: 900, allowUnvalidatedNumericVoice: false },
  });
  const snapStrict = engineStrict.processFix({
    lat,
    lon,
    accuracy: 10,
    speedMps: 90 / 3.6,
    headingDeg: 40,
    timestamp: 1000000,
  });
  assert.ok(snapStrict.upcomingSpeedChange, 'Expected upcomingSpeedChange lookahead');
  const strictAlerts = snapStrict.alerts.filter(a => a.category === 'early_speed');
  assert.ok(strictAlerts.length >= 1);
  assert.equal(strictAlerts[0].meta?.nonNumericV3, true);
  assert.match(strictAlerts[0].text, /possível redução de velocidade.*minuto.*Respeite a sinalização/i);

  assert.equal(snap1.upcomingSpeedChange.maxSpeedKmh, 60);
  const earlyAlerts = snap1.alerts.filter(a => a.category === 'early_speed');
  assert.ok(earlyAlerts.length >= 1);
  assert.match(earlyAlerts[0].text, /Aviso antecipado.*60.*minuto.*sinais de trânsito/i);

  // Verify English second-language option speaks English
  const engineEn = new RoadEngine({
    pack,
    blueprint,
    settings: { language: 'en-GB', earlySpeedWarning: true, earlyWarningMeters: 900, allowUnvalidatedNumericVoice: true },
  });
  const snapEn = engineEn.processFix({
    lat,
    lon,
    accuracy: 10,
    speedMps: 90 / 3.6,
    headingDeg: 40,
    timestamp: 1000000,
  });
  const earlyEn = snapEn.alerts.filter(a => a.category === 'early_speed');
  assert.ok(earlyEn.length >= 1);
  assert.match(earlyEn[0].text, /Early warning.*60.*minute.*Watch for road signs/i);

  // Next fix 3 seconds later -> must NOT re-spam early speed warning
  const snap2 = engine.processFix({
    lat,
    lon,
    accuracy: 10,
    speedMps: 88 / 3.6,
    headingDeg: 40,
    timestamp: 1003000,
  });
  assert.equal(
    snap2.alerts.filter(a => a.dedupKey === earlyAlerts[0].dedupKey).length,
    0,
  );
});

test('Emits approaching town early warning before town geofence entry without fabricating legal speed limit', () => {
  const town = pack.settlements.find(s => s.isMajor && s.routeKm > 250 && s.routeKm < 440);
  assert.ok(town);
  const edgeKm = town.routeKm - (town.enterRadiusMeters / 1000);
  // Pick a point outside the town's circular geofence (> enterRadiusMeters away) yet within lookahead
  let idx = pack.cumDistKm.findIndex(
    (km, i) =>
      km >= edgeKm - 1.3 &&
      km <= edgeKm - 0.2 &&
      haversineMeters(pack.routePoints[i][0], pack.routePoints[i][1], town.lat, town.lon) > town.enterRadiusMeters + 150,
  );
  if (idx < 0) {
    idx = pack.cumDistKm.findIndex(
      (km, i) =>
        km >= edgeKm - 2.0 &&
        haversineMeters(pack.routePoints[i][0], pack.routePoints[i][1], town.lat, town.lon) > town.enterRadiusMeters + 150,
    );
  }
  assert.ok(idx >= 0, 'Expected approach vertex outside town geofence');
  const [lat, lon] = pack.routePoints[idx];

  const engine = new RoadEngine({ pack, settings: { earlySpeedWarning: true, earlyWarningMeters: 1500 } });
  const snap = engine.processFix({
    lat,
    lon,
    accuracy: 10,
    speedMps: 95 / 3.6,
    headingDeg: 45,
    timestamp: 1000000,
  });

  assert.ok(snap.upcomingSettlement, 'Expected upcomingSettlement approach warning');
  assert.equal(snap.upcomingSettlement.settlement.id, town.id);
  assert.ok(
    snap.alerts.some(a => a.category === 'early_speed' && a.text.includes(town.name)),
    'Expected voice early warning mentioning town name',
  );
});

test('TomTom Incidents v5 + Flow v4 and HERE v7 normalize cleanly and locate only incidents AHEAD along EN1', () => {
  // Position driver at km >= 350 along EN1
  const idx = pack.cumDistKm.findIndex(km => km >= 350);
  const [lat, lon] = pack.routePoints[idx];
  const routeMatch = matchPointToRoute(lat, lon, pack.routePoints, pack.cumDistKm);

  const aheadIdx = pack.cumDistKm.findIndex(km => km >= pack.cumDistKm[idx] + 5);
  const behindIdx = pack.cumDistKm.findIndex(km => km >= pack.cumDistKm[idx] - 8);
  const [aheadLat, aheadLon] = pack.routePoints[aheadIdx];
  const [behindLat, behindLon] = pack.routePoints[behindIdx];
  const expectedAheadKm = pack.cumDistKm[aheadIdx] - pack.cumDistKm[idx];

  const tomtomPayload = {
    incidents: [
      {
        type: 'Feature',
        geometry: { type: 'Point', coordinates: [aheadLon, aheadLat] },
        properties: {
          id: 'tt-ahead-1',
          iconCategory: 9,
          magnitudeOfDelay: 2,
          delay: 480,
          roadNumbers: ['EN1'],
          from: 'Quissico',
          to: 'Inharrime',
          events: [{ description: 'Roadworks single lane', code: 701, iconCategory: 9 }],
        },
      },
      {
        type: 'Feature',
        geometry: { type: 'Point', coordinates: [behindLon, behindLat] },
        properties: {
          id: 'tt-behind-1',
          iconCategory: 1,
          magnitudeOfDelay: 3,
          delay: 600,
          roadNumbers: ['EN1'],
          events: [{ description: 'Passed accident behind vehicle' }],
        },
      },
      {
        type: 'Feature',
        geometry: { type: 'Point', coordinates: [aheadLon + 0.3, aheadLat] }, // ~30 km off EN1
        properties: {
          id: 'tt-offroad-1',
          iconCategory: 6,
          magnitudeOfDelay: 1,
          events: [{ description: 'Unrelated distant jam' }],
        },
      },
    ],
  };

  const tomtomFlow = {
    flowSegmentData: {
      currentSpeed: 32,
      freeFlowSpeed: 80,
      currentTravelTime: 240,
      freeFlowTravelTime: 96,
      confidence: 0.82,
      roadClosure: false,
    },
  };

  const normalizedTT = normalizeTomTomIncidents(tomtomPayload, tomtomFlow, 3.0);
  assert.equal(normalizedTT.flow.congested, true);
  assert.equal(normalizedTT.flow.currentSpeedKmh, 32);

  const located = locateIncidentsAhead(
    { lat, lon, headingDeg: 40, speedKmh: 80 },
    routeMatch,
    normalizedTT.items,
    pack,
    pack.destination,
  );
  // Only the EN1 incident AHEAD should remain (behind and distant off-road incidents filtered out!)
  assert.equal(located.length, 1);
  assert.equal(located[0].id, 'tt-ahead-1');
  assert.equal(located[0].delayMinutes, 8);
  assert.equal(located[0].positionBasis, 'route-ahead');
  assert.ok(Math.abs(located[0].distanceAheadKm - expectedAheadKm) < 0.3);

  // HERE v7 normalization check
  const hereNormalized = normalizeHereTraffic(
    {
      sourceUpdated: '2026-12-30T09:00:00Z',
      results: [
        {
          location: {
            description: { value: 'EN1' },
            shape: { links: [{ points: [{ lat: aheadLat, lng: aheadLon }] }] },
          },
          incidentDetails: {
            id: 'here-1',
            type: 'CONSTRUCTION',
            criticality: 'major',
            roadClosed: false,
            description: { value: 'Bridge repair on EN1' },
          },
        },
      ],
    },
    {
      results: [
        { currentFlow: { speed: 10, freeFlow: 22.22, jamFactor: 6.2, confidence: 0.8 } },
      ],
    },
    3.0,
  );
  assert.equal(hereNormalized.items.length, 1);
  assert.equal(hereNormalized.flow.congested, true);
  assert.equal(hereNormalized.flow.currentSpeedKmh, 36);

  // Query window check: stays safely below TomTom's 10,000 km² bbox limit
  const win = computeTrafficQueryWindow({ lat, lon }, routeMatch, pack, pack.destination);
  const [minLon, minLat, maxLon, maxLat] = win.bbox;
  assert.ok(maxLat - minLat <= 0.85);
  assert.ok(maxLon - minLon <= 0.85);
  assert.ok(win.probePoint.aheadKm >= 1.5);
});

test('Announces approaching well-known beach and resort entrances ahead on EN1, ignores passed ones, and respects checkbox toggle', () => {
  assert.ok(Array.isArray(pack.beachEntrances) && pack.beachEntrances.length >= 8);
  const lindela = pack.beachEntrances.find(e => e.id === 'beach-ent-lindela-tofo-barra');
  assert.ok(lindela, 'Expected Lindela Tofo/Barra/Guinjata EN242 entrance');

  // Position driver ~1.4 km BEFORE Lindela turnoff
  const idx = pack.cumDistKm.findIndex(km => km >= lindela.routeKm - 1.4);
  const [lat, lon] = pack.routePoints[idx];

  // With checkbox OFF -> must NOT announce beach/resort entrance
  const engineOff = new RoadEngine({ pack, settings: { beachResortAlerts: false } });
  const snapOff = engineOff.processFix({ lat, lon, accuracy: 10, speedMps: 80 / 3.6, headingDeg: 25, timestamp: 1000000 });
  assert.equal(snapOff.alerts.filter(a => a.category === 'beach_resort').length, 0);

  // With checkbox ON -> announces approaching Tofo/Barra turnoff ONCE and excludes passed entrances (like Bilene/Závora)
  const engineOn = new RoadEngine({ pack, settings: { beachResortAlerts: true } });
  const snapOn = engineOn.processFix({ lat, lon, accuracy: 10, speedMps: 80 / 3.6, headingDeg: 25, timestamp: 1000000 });
  assert.equal(snapOn.nextBeachEntrance?.id, lindela.id);
  assert.equal(snapOn.upcomingBeachEntrances.some(e => e.id === 'beach-ent-bilene'), false);
  const beachAlerts = snapOn.alerts.filter(a => a.category === 'beach_resort');
  assert.equal(beachAlerts.length, 1);
  assert.match(beachAlerts[0].text, /Tofo.*Barra/i);

  // Next fix 4 seconds later -> deduplicated (no spam)
  const snapNext = engineOn.processFix({ lat, lon, accuracy: 10, speedMps: 78 / 3.6, headingDeg: 25, timestamp: 1004000 });
  assert.equal(snapNext.alerts.filter(a => a.category === 'beach_resort').length, 0);
});

test('Mozambique V3.0 georeferenced inventory has exact 68 N1/N5 ways, 52 national refs (4931 total), 9 Art. 33 categories, and Baixa de Nguluzane historical restriction', () => {
  assert.equal(blueprint.version, '3.0.0');
  // A published checksum must be a real SHA-256, or absent
  const sha = blueprint.provenance.geofabrikSha256;
  assert.ok(sha === null || /^[0-9a-f]{64}$/.test(sha));
  assert.equal(blueprint.corridor_n1_n5.length, 68);
  assert.equal(blueprint.national_coverage.length, 52);
  assert.equal(blueprint.national_examples.length, 7);
  assert.equal(blueprint.legalFramework.vehicleCategories.length, 9);
  assert.equal(VEHICLE_CATEGORIES.length, 9);

  const numericCorridor = blueprint.corridor_n1_n5.filter(s => s.osm_maxspeed_kmh != null);
  const n5Corridor = blueprint.corridor_n1_n5.filter(s => s.road_id === 'N5');
  assert.equal(numericCorridor.length, 36);
  assert.equal(n5Corridor.length, 8);
  assert.equal(n5Corridor.every(s => s.osm_maxspeed_kmh === null), true);

  for (const seg of blueprint.corridor_n1_n5) {
    assert.equal(seg.voice_alert_numeric_enabled, false);
    assert.equal(seg.verified_at, null);
    assert.equal(seg.status, 'unvalidated');
    assert.ok(Array.isArray(seg.points) && seg.points.length >= 2);
  }

  const natTotal = blueprint.national_coverage.reduce((sum, r) => sum + r.total_ways, 0);
  const natNum = blueprint.national_coverage.reduce((sum, r) => sum + r.numeric_ways, 0);
  const natNonNum = blueprint.national_coverage.reduce((sum, r) => sum + r.non_numeric_ways, 0);
  assert.equal(natTotal, 4931);
  assert.equal(natNum, 2245);
  assert.equal(natNonNum, 2686);

  const hist = blueprint.historicalRestrictions.find(h => h.id === 'hist-n1-baixa-nguluzane');
  assert.ok(hist);
  assert.equal(hist.reported_limit_kmh, 30);
  assert.equal(hist.voice_alert_numeric_enabled, false);
  assert.equal(hist.auto_activate, false);
  assert.equal(hist.status, 'historical_unconfirmed');
});

test('Blueprint V3.0 matches N1/N5 corridor ways by geometry+direction, enforces non-numeric voice rule with ETA minutes, and never announces unverified speed increases', () => {
  // 1. Geometry + direction match on V3.0 Matimbine 30 km/h way (#10, way 1084075020)
  const way10 = blueprint.corridor_n1_n5.find(s => s.osm_way_id === 1084075020);
  assert.ok(way10);
  const [midLat, midLon] = way10.points[Math.floor(way10.points.length / 2)];
  const v3Engine = new RoadEngine({ pack, blueprint });
  const snapWay = v3Engine.processFix({ lat: midLat, lon: midLon, accuracy: 8, speedMps: 50 / 3.6, headingDeg: 85, timestamp: 1000000 });
  assert.equal(snapWay.blueprintContext.matchedCorridorSegment?.osm_way_id, 1084075020);
  assert.equal(snapWay.blueprintContext.matchedCorridorSegment?.osm_maxspeed_kmh, 30);
  assert.equal(snapWay.blueprintContext.matchedCorridorSegment?.nearby_zone, 'Matimbine');
  assert.equal(snapWay.blueprintContext.matchedCorridorSegment?.voice_alert_numeric_enabled, false);

  // 2. Provisional locality approach voice alert includes ETA minutes
  const town = pack.settlements.find(s => s.isMajor && s.routeKm > 250 && s.routeKm < 440);
  assert.ok(town);
  const edgeKm = town.routeKm - (town.enterRadiusMeters / 1000);
  const idx = pack.cumDistKm.findIndex(
    (km, i) =>
      km >= edgeKm - 1.5 &&
      km <= edgeKm - 0.2 &&
      haversineMeters(pack.routePoints[i][0], pack.routePoints[i][1], town.lat, town.lon) > town.enterRadiusMeters + 150,
  );
  assert.ok(idx >= 0);
  const [lat, lon] = pack.routePoints[idx];

  const engine = new RoadEngine({ pack, blueprint, settings: { earlySpeedWarning: true, earlyWarningMeters: 1500 } });
  const snap = engine.processFix({ lat, lon, accuracy: 10, speedMps: 80 / 3.6, headingDeg: 45, timestamp: 1000000 });
  const approachAlert = snap.alerts.find(a => a.category === 'early_speed' && a.meta?.provisionalRule);
  assert.ok(approachAlert, 'Expected V3.0 non-numeric locality approach alert');
  assert.match(approachAlert.text, /Atenção, aproximação de localidade:/i);
  assert.match(approachAlert.text, /minuto/i);
  assert.match(approachAlert.text, /Respeite a sinalização\./i);

  // 3. Unverified speed-limit increase on exit (e.g. 60 -> 80) MUST NEVER announce authorization to accelerate
  const syntheticPack = {
    destination: { name: 'Maxixe', lat: -23.8597, lon: 35.3472 },
    routePoints: [[-25.0, 33.6], [-24.99, 33.61], [-24.98, 33.62]],
    cumDistKm: [0, 1.5, 3.0],
    roadSegments: [
      { id: 'seg-in', name: 'EN1', maxSpeedKmh: 60, points: [[-25.0, 33.6], [-24.995, 33.605]], status: 'unvalidated' },
      { id: 'seg-out', name: 'EN1', maxSpeedKmh: 80, points: [[-24.99, 33.61], [-24.98, 33.62]], status: 'unvalidated' },
    ],
    settlements: [],
    pois: [],
  };
  const exitEngine = new RoadEngine({ pack: syntheticPack, blueprint, settings: { allowUnvalidatedNumericVoice: true } });
  const sIn = exitEngine.processFix({ lat: -25.0, lon: 33.6, accuracy: 8, speedMps: 55 / 3.6, timestamp: 2000000 });
  assert.equal(sIn.mappedLimitKmh, 60);
  assert.equal(sIn.alerts.filter(a => a.category === 'speed_limit').length, 1);

  const sOut = exitEngine.processFix({ lat: -24.985, lon: 33.615, accuracy: 8, speedMps: 70 / 3.6, timestamp: 2010000 });
  assert.equal(sOut.mappedLimitKmh, 80);
  assert.equal(sOut.alerts.filter(a => a.category === 'speed_limit').length, 0);
});

test('Blueprint V3.0 enforces all 9 Art. 33 vehicle categories (e.g. Tractor 30/40, Sidecar 50/70, Light Goods 60/100) and Novice Driver (<1 yr) 90 km/h cap', () => {
  // Agricultural tractor: 30 inside / 40 outside
  const engineTractor = new RoadEngine({
    pack,
    blueprint,
    settings: { vehicleCategory: 'tractor_agricola', noviceDriver: false, speedingToleranceKmh: 5 },
  });
  const t1 = engineTractor.processFix({ lat: -24.42, lon: 34.95, accuracy: 10, speedMps: 50 / 3.6, timestamp: 1000000 });
  assert.equal(t1.blueprintContext.legalInsideKmh, 30);
  assert.equal(t1.blueprintContext.legalOutsideKmh, 40);
  const t2 = engineTractor.processFix({ lat: -24.419, lon: 34.951, accuracy: 10, speedMps: 50 / 3.6, timestamp: 1003000 });
  assert.equal(t2.speeding, true);
  assert.ok(t2.alerts.some(a => a.category === 'speeding' && a.meta?.vehicleCap && a.meta.limitKmh === 40));

  // Motorcycle with sidecar: 50 inside / 70 outside
  const engineSidecar = new RoadEngine({ pack, blueprint, settings: { vehicleCategory: 'motociclo_com_carro' } });
  const sc = engineSidecar.processFix({ lat: -24.42, lon: 34.95, accuracy: 10, speedMps: 60 / 3.6, timestamp: 1000000 });
  assert.equal(sc.blueprintContext.legalInsideKmh, 50);
  assert.equal(sc.blueprintContext.legalOutsideKmh, 70);

  // Novice driver (< 1 year) legal cap: 90 km/h max even on unmapped open road
  const engineNovice = new RoadEngine({
    pack,
    blueprint,
    settings: { vehicleCategory: 'ligeiro_passageiros_sem_reboque', noviceDriver: true, speedingToleranceKmh: 5 },
  });
  const fix1 = engineNovice.processFix({ lat: -24.42, lon: 34.95, accuracy: 10, speedMps: 100 / 3.6, timestamp: 1000000 });
  assert.equal(fix1.blueprintContext.legalOutsideKmh, 90);
  const fix2 = engineNovice.processFix({ lat: -24.419, lon: 34.951, accuracy: 10, speedMps: 100 / 3.6, timestamp: 1003000 });
  assert.equal(fix2.speeding, true);
  const noviceAlert = fix2.alerts.find(a => a.category === 'speeding' && a.meta?.noviceCap);
  assert.ok(noviceAlert, 'Expected novice 90 km/h legal cap speeding alert');
  assert.match(noviceAlert.text, /condutor recém-habilitado é 90/i);
});

test('Estimated minutes helper formats Portuguese and English cleanly and appears in beach, speed-drop, and service announcements', () => {
  assert.equal(formatEtaSpeech(0.5, 80, true), 'menos de 1 minuto');
  assert.equal(formatEtaSpeech(0.5, 80, false), 'less than 1 minute');
  assert.equal(formatEtaSpeech(1.3, 75, true), 'cerca de 1 minuto');
  assert.equal(formatEtaSpeech(4.0, 80, true), 'cerca de 3 minutos');
  assert.equal(formatEtaSpeech(4.0, 80, false), 'about 3 minutes');
  assert.ok(estimateArrivalMinutes(7.5, 75) > 5.5 && estimateArrivalMinutes(7.5, 75) < 6.5);

  // Verify beach entrance announcement includes estimated minutes
  const lindela = pack.beachEntrances.find(e => e.id === 'beach-ent-lindela-tofo-barra');
  const idx = pack.cumDistKm.findIndex(km => km >= lindela.routeKm - 1.8);
  const [lat, lon] = pack.routePoints[idx];
  const engine = new RoadEngine({ pack, blueprint, settings: { beachResortAlerts: true } });
  const snap = engine.processFix({ lat, lon, accuracy: 10, speedMps: 75 / 3.6, headingDeg: 25, timestamp: 1000000 });
  const beachAlert = snap.alerts.find(a => a.category === 'beach_resort');
  assert.ok(beachAlert);
  assert.match(beachAlert.text, /minuto/i);
});

test('Always announces approximate speed of the location on unmapped roads, town approaches, and town entries', () => {
  // 1. Unmapped open road -> announces the N1 limit (100), including for passenger cars
  const engineOpen = new RoadEngine({ pack, blueprint, settings: { vehicleCategory: 'ligeiro_passageiros_sem_reboque' } });
  const openSnap = engineOpen.processFix({ lat: -24.42, lon: 34.95, accuracy: 10, speedMps: 75 / 3.6, timestamp: 1000000 });
  assert.equal(openSnap.blueprintContext.approxLocationSpeedKmh, 100);
  const openAlert = openSnap.alerts.find(a => a.category === 'speed_limit');
  assert.ok(openAlert, 'Expected approximate speed announcement on unmapped road');
  assert.match(openAlert.text, /^Limite: 100 quilómetros por hora/i);

  // 2. Entering a town -> announces approximate town speed (60 for light vehicle, 50 for motorcycle)
  const town = pack.settlements.find(s => s.isMajor && s.name.toLowerCase().includes('inharrime')) || pack.settlements.find(s => s.isMajor);
  const engineMoto = new RoadEngine({ pack, blueprint, settings: { vehicleCategory: 'motociclo_simples' } });
  const townSnap = engineMoto.processFix({ lat: town.lat, lon: town.lon, accuracy: 10, speedMps: 45 / 3.6, timestamp: 2000000 });
  const townAlert = townSnap.alerts.find(a => a.category === 'settlement');
  assert.ok(townAlert, 'Expected settlement entry alert');
  assert.match(townAlert.text, /Limite: 50 quilómetros por hora/i);

  // 3. Approaching a locality -> announces approximate locality speed + ETA minutes
  const edgeKm = town.routeKm - (town.enterRadiusMeters / 1000);
  const idx = pack.cumDistKm.findIndex(
    (km, i) =>
      km >= edgeKm - 1.5 &&
      km <= edgeKm - 0.2 &&
      haversineMeters(pack.routePoints[i][0], pack.routePoints[i][1], town.lat, town.lon) > town.enterRadiusMeters + 150,
  );
  const [aLat, aLon] = pack.routePoints[idx];
  const engineApp = new RoadEngine({ pack, blueprint, settings: { earlyWarningMeters: 1500 } });
  const appSnap = engineApp.processFix({ lat: aLat, lon: aLon, accuracy: 10, speedMps: 80 / 3.6, headingDeg: 45, timestamp: 3000000 });
  const appAlert = appSnap.alerts.find(a => a.category === 'early_speed' && a.meta?.provisionalRule);
  assert.ok(appAlert);
  assert.match(appAlert.text, /Limite em localidade: 60 quilómetros por hora/i);
  assert.match(appAlert.text, /minuto/i);
});

/** Drives the whole corridor at 80 km/h and returns every snapshot. */
function driveCorridor(points, settings = {}) {
  const engine = new RoadEngine({ pack, blueprint, settings });
  const snaps = [];
  for (let i = 0; i < points.length - 1; i++) {
    const [lat, lon] = points[i];
    const [nLat, nLon] = points[i + 1];
    snaps.push(engine.processFix({
      lat, lon, accuracy: 8, speedMps: 80 / 3.6,
      headingDeg: initialBearingDeg(lat, lon, nLat, nLon),
      timestamp: 1000000 + i * 30000,
    }));
  }
  return snaps;
}

test('Return trip Maxixe -> Maputo: detects direction, counts down to Maputo and only offers services still ahead', () => {
  const snaps = driveCorridor([...pack.routePoints].reverse());
  assert.equal(snaps[0].alerts.filter(a => a.category === 'direction').length, 1);
  assert.equal(snaps.flatMap(s => s.alerts).filter(a => a.category === 'direction').length, 1);
  assert.equal(snaps[0].destinationEstimate.destinationName, 'Maputo');
  assert.ok(snaps[0].destinationEstimate.remainingKm > 465);
  assert.ok(snaps.at(-1).destinationEstimate.remainingKm < 2);

  const kmOf = new Map(pack.pois.map(p => [p.id, p.routeKm]));
  const totalKm = pack.cumDistKm.at(-1);
  for (const s of snaps) {
    if (!s.nextService) continue;
    assert.ok(kmOf.get(s.nextService.id) <= totalKm - s.routeMatch.routeKm + 0.3, `${s.nextService.name} is behind`);
  }
});

test('U-turn needs three opposite fixes, and a new trip starts from the original direction', () => {
  const engine = new RoadEngine({ pack, blueprint });
  const [lat, lon] = pack.routePoints[300];
  const bearing = matchPointToRoute(lat, lon, pack.routePoints, pack.cumDistKm).segmentBearingDeg;
  const fix = (headingDeg, t) => engine.processFix({ lat, lon, accuracy: 8, speedMps: 60 / 3.6, headingDeg, timestamp: t });
  fix(bearing, 1000);
  assert.equal(engine.reversed, false);
  fix(bearing + 180, 2000);
  fix(bearing + 180, 3000);
  assert.equal(engine.reversed, false);
  fix(bearing + 180, 4000);
  assert.equal(engine.reversed, true);
  engine.resetTripState();
  assert.equal(engine.reversed, false);
});

test('reversePack is its own inverse and keeps segment start before end', () => {
  const rev = reversePack(pack);
  assert.ok(rev.roadSegments.every(s => s.routeStartKm <= s.routeEndKm));
  assert.ok(rev.cumDistKm.every((km, i) => i === 0 || km >= rev.cumDistKm[i - 1]));
  const back = reversePack(rev);
  assert.deepEqual(back.routePoints, pack.routePoints);
  assert.ok(back.pois.every((p, i) => Math.abs(p.routeKm - pack.pois[i].routeKm) < 0.002));
});

test('Limit card always has a number and nothing ever says more than 100 km/h', () => {
  assert.equal(new RoadEngine().resolveLocationLimit().kmh, 100);
  for (const allowUnvalidatedNumericVoice of [true, false]) {
    for (const s of driveCorridor(pack.routePoints, { allowUnvalidatedNumericVoice })) {
      const { kmh } = new RoadEngine().resolveLocationLimit(s.limitInput);
      assert.ok(Number.isFinite(kmh) && kmh > 0 && kmh <= 100);
    }
  }
  const noPack = new RoadEngine().processFix({ lat: -20, lon: 34, accuracy: 10, timestamp: 1 });
  assert.equal(noPack.blueprintContext.approxLocationSpeedKmh, 100);
});

test('Poor GPS holds the last known limit briefly, then falls back', () => {
  const seg = pack.roadSegments.find(s => s.isOnMainCorridor && s.maxSpeedKmh === 40);
  const [lat, lon] = seg.points[0];
  const engine = new RoadEngine({ pack });
  const kmh = (accuracy, timestamp) =>
    engine.processFix({ lat, lon, accuracy, timestamp }).blueprintContext.approxLocationSpeedKmh;
  assert.equal(kmh(8, 1000000), 40);
  assert.equal(kmh(95, 1030000), 40);
  assert.notEqual(kmh(95, 1100000), 40);
});

test('With numeric voice off no limit is spoken as a number, including town entries', () => {
  const alerts = driveCorridor(pack.routePoints, { allowUnvalidatedNumericVoice: false }).flatMap(s => s.alerts);
  assert.ok(alerts.some(a => a.category === 'settlement'));
  assert.equal(alerts.filter(a => /quilómetros por hora/.test(a.text)).length, 0);
});

test('Ordinary cars get speeding warnings where no limit is mapped: 60 in town, 100 on the N1', () => {
  const town = { id: 't', name: 'Vila', placeType: 'town', isMajor: true, lat: -24.42, lon: 34.95, enterRadiusMeters: 2600 };
  const run = (settlements, kmh) => {
    const engine = new RoadEngine({ pack: { ...pack, settlements, roadSegments: [] } });
    const at = t => engine.processFix({ lat: -24.42, lon: 34.95, accuracy: 8, speedMps: kmh / 3.6, timestamp: t });
    at(1000);
    return at(4000).alerts.find(a => a.category === 'speeding')?.meta.limitKmh;
  };
  assert.equal(run([town], 80), 60);
  assert.equal(run([], 80), undefined);
  assert.equal(run([], 110), 100);
});

test('V3.0 inventory values only apply in the surveyed direction', () => {
  const way = blueprint.corridor_n1_n5.find(s => s.osm_way_id === 1084075020);
  const [a, b] = way.points;
  const lat = (a[0] + b[0]) / 2;
  const lon = (a[1] + b[1]) / 2;
  const bearing = initialBearingDeg(a[0], a[1], b[0], b[1]);
  const match = headingDeg => new RoadEngine({ pack, blueprint })
    .processFix({ lat, lon, accuracy: 8, speedMps: 50 / 3.6, headingDeg, timestamp: 1000000 })
    .blueprintContext.matchedCorridorSegment?.osm_way_id;
  assert.equal(match(bearing), way.osm_way_id);
  assert.notEqual(match(bearing + 180), way.osm_way_id);
});

test('Alert volume stays reasonable on a compliant full-length drive', () => {
  const engine = new RoadEngine({ pack, blueprint });
  let count = 0;
  let kmh = 60;
  let t = 1000000;
  for (let i = 0; i < pack.routePoints.length - 1; i++) {
    const [lat, lon] = pack.routePoints[i];
    const [nLat, nLon] = pack.routePoints[i + 1];
    for (let k = 0; k < 5; k++) {
      const f = k / 5;
      t += 5000;
      const snap = engine.processFix({
        lat: lat + (nLat - lat) * f, lon: lon + (nLon - lon) * f, accuracy: 8, speedMps: kmh / 3.6,
        headingDeg: initialBearingDeg(lat, lon, nLat, nLon), timestamp: t,
      });
      kmh = snap.blueprintContext.approxLocationSpeedKmh - 2;
      count += snap.alerts.length;
    }
  }
  assert.ok(count < 280, `${count} alerts`);
});

test('Portuguese labels cover all bundled beaches and are safe to reapply', () => {
  const once = localizePack(pack);
  assert.ok(once.beachEntrances.every(e => !/Turnoff|Beach|turn /.test(e.name + e.junctionHint)));
  assert.equal(once.pois.some(p => /unnamed in OSM/.test(p.name)), false);
  assert.equal(once.destination.name, 'Maxixe, Inhambane');
  assert.deepEqual(localizePack(once), once);
});
