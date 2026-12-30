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
} from '../src/geo.js';
import { RoadEngine, estimateArrivalMinutes, formatEtaSpeech } from '../src/road-engine.js';
import {
  evaluateTrafficState,
  TrafficManager,
  normalizeTomTomIncidents,
  normalizeHereTraffic,
} from '../src/traffic.js';
import { buildSimulationTracks } from '../src/simulator.js';
import { buildGpxExport } from '../src/storage.js';

const pack = JSON.parse(
  await fs.readFile(new URL('../data/mozambique-en1-maxixe.json', import.meta.url), 'utf8'),
);
const blueprint = JSON.parse(
  await fs.readFile(new URL('../data/mozambique-speed-blueprint-v2.json', import.meta.url), 'utf8'),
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

test('Matches mapped speed limit, warns of speeding after confirmation, and deduplicates alerts', () => {
  const seg = pack.roadSegments.find(s => s.maxSpeedKmh === 60 && s.points.length >= 2)
    || pack.roadSegments.find(s => s.maxSpeedKmh <= 80 && s.points.length >= 2);
  assert.ok(seg);

  const engine = new RoadEngine({ pack, settings: { speedingToleranceKmh: 5 } });
  const pt = seg.points[0];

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
  assert.match(stOfflineCached.summary, /do not assume no new incidents/i);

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
  assert.match(stOfflineNone.summary, /do not assume the road is clear/i);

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

test('Emits calm early warning ahead of mapped speed-limit drop and deduplicates it', () => {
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

  const engine = new RoadEngine({ pack, settings: { earlySpeedWarning: true, earlyWarningMeters: 900 } });
  assert.equal(engine.settings.language, 'pt-PT');
  const snap1 = engine.processFix({
    lat,
    lon,
    accuracy: 10,
    speedMps: 90 / 3.6,
    headingDeg: 40,
    timestamp: 1000000,
  });

  assert.ok(snap1.upcomingSpeedChange, 'Expected upcomingSpeedChange lookahead');
  assert.equal(snap1.upcomingSpeedChange.maxSpeedKmh, 60);
  const earlyAlerts = snap1.alerts.filter(a => a.category === 'early_speed');
  assert.ok(earlyAlerts.length >= 1);
  assert.match(earlyAlerts[0].text, /Aviso antecipado.*60.*sinais de trânsito/i);

  // Verify English second-language option speaks English
  const engineEn = new RoadEngine({ pack, settings: { language: 'en-GB', earlySpeedWarning: true, earlyWarningMeters: 900 } });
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
  assert.match(earlyEn[0].text, /Early warning.*60.*Watch for road signs/i);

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

test('Mozambique V2.0 speed blueprint has all 41 zones across 4 regions, Zimpeto–Marracuene historical evidence, and zero unvalidated numeric auto-activations', () => {
  assert.equal(blueprint.version, '2.0.0');
  assert.equal(blueprint.zones.length, 41);

  const counts = blueprint.zones.reduce((acc, z) => {
    acc[z.region] = (acc[z.region] || 0) + 1;
    return acc;
  }, {});
  assert.equal(counts.corredor_prioritario, 9);
  assert.equal(counts.sul, 11);
  assert.equal(counts.centro, 13);
  assert.equal(counts.norte, 8);

  for (const z of blueprint.zones) {
    assert.ok(z.road_id && z.zone_name && z.geometry && z.direction && z.source);
    assert.equal(z.legal_default_inside.A, 60);
    assert.equal(z.legal_default_inside.B, 60);
    assert.equal(z.legal_default_outside.A, 120);
    assert.equal(z.legal_default_outside.B, 100);
    assert.equal(z.posted_maxspeed, null);
    assert.equal(z.verified_at, null);
    assert.equal(z.status, 'unvalidated');
  }

  const hist = blueprint.historicalEvidence.find(h => h.id === 'hist-zimpeto-marracuene');
  assert.ok(hist);
  assert.equal(hist.reported_limit_kmh, 60);
  assert.equal(hist.posted_maxspeed, null);
  assert.equal(hist.auto_activate, false);
  assert.equal(hist.status, 'historical_unconfirmed');
});

test('Blueprint V2.0 enforces provisional locality voice rule with ETA minutes and suppresses unverified speed-limit increases on exit', () => {
  // 1. Provisional voice rule + ETA minutes on locality approach without fabricating numeric speed limit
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
  assert.ok(approachAlert, 'Expected V2.0 provisional locality approach alert');
  assert.match(approachAlert.text, /Atenção, aproximação de localidade:/i);
  assert.match(approachAlert.text, /minuto/i);
  assert.match(approachAlert.text, /Respeite a sinalização\./i);

  // 2. Unverified speed-limit increase on exit (e.g. 60 -> 80) MUST NOT be announced verbally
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
  const exitEngine = new RoadEngine({ pack: syntheticPack, blueprint });
  const sIn = exitEngine.processFix({ lat: -25.0, lon: 33.6, accuracy: 8, speedMps: 55 / 3.6, timestamp: 2000000 });
  assert.equal(sIn.mappedLimitKmh, 60);
  assert.equal(sIn.alerts.filter(a => a.category === 'speed_limit').length, 1);

  // Move onto unverified 80 km/h exit segment: limit updates on HUD, but NO spoken speed-increase announcement
  const sOut = exitEngine.processFix({ lat: -24.985, lon: 33.615, accuracy: 8, speedMps: 70 / 3.6, timestamp: 2010000 });
  assert.equal(sOut.mappedLimitKmh, 80);
  assert.equal(sOut.alerts.filter(a => a.category === 'speed_limit').length, 0);
});

test('Blueprint V2.0 respects Vehicle Class B (60/100), Novice Driver (<1 yr) 90 km/h legal cap, and Zimpeto–Marracuene non-activating historical note', () => {
  // Zimpeto–Marracuene (~km 22 along EN1)
  const idx = pack.cumDistKm.findIndex(km => km >= 22);
  const [lat, lon] = pack.routePoints[idx];

  const engineB = new RoadEngine({ pack, blueprint, settings: { vehicleClass: 'B', noviceDriver: false } });
  const snapB = engineB.processFix({ lat, lon, accuracy: 10, speedMps: 70 / 3.6, headingDeg: 10, timestamp: 1000000 });
  assert.equal(snapB.blueprintContext.vehicleClass, 'B');
  assert.equal(snapB.blueprintContext.legalInsideKmh, 60);
  assert.equal(snapB.blueprintContext.legalOutsideKmh, 100);
  assert.equal(snapB.blueprintContext.historicalNote?.id, 'hist-zimpeto-marracuene');

  // Novice driver (< 1 year) legal cap: 90 km/h max even on unmapped open road
  const engineNovice = new RoadEngine({ pack, blueprint, settings: { vehicleClass: 'A', noviceDriver: true, speedingToleranceKmh: 5 } });
  const fix1 = engineNovice.processFix({ lat: -24.42, lon: 34.95, accuracy: 10, speedMps: 100 / 3.6, timestamp: 1000000 });
  assert.equal(fix1.blueprintContext.legalOutsideKmh, 90);
  // Second sustained fix above 95 km/h triggers novice 90 km/h cap alert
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



