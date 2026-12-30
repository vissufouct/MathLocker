import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import {
  haversineMeters,
  matchPointToRoute,
  matchRoadSegment,
  rankServicesAhead,
  computeDestinationEstimate,
} from '../src/geo.js';
import { RoadEngine } from '../src/road-engine.js';
import { evaluateTrafficState, TrafficManager } from '../src/traffic.js';
import { buildSimulationTracks } from '../src/simulator.js';
import { buildGpxExport } from '../src/storage.js';

const pack = JSON.parse(
  await fs.readFile(new URL('../data/mozambique-en1-maxixe.json', import.meta.url), 'utf8'),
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
