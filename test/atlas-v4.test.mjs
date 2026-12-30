// V4 atlas, matching and speed policy on SYNTHETIC data (see synthetic-atlas.mjs), to reach cases the real road
// does not offer. The real atlas is covered by atlas-v4-real.test.mjs. Codes such as D01 refer to the V4 brief, section 9.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { buildFromParts, validateDirection } from '../scripts/build-atlas.mjs';
import { AtlasTracker, findCell } from '../src/atlas-index.js';
import { AtlasManager, sha256Hex } from '../src/atlas-loader.js';
import { RoadEngine } from '../src/road-engine.js';
import { SpeechController } from '../src/speech.js';
import { migrateSettings, resolveSpeedContext, validateEvidence } from '../src/speed-policy.js';
import { A, offset, syntheticParts, expectedFor, deliveredFiles, syntheticRuntime, syntheticIndex, proof } from './synthetic-atlas.mjs';

const T0 = Date.parse('2026-06-01T08:00:00Z');
const fixAt = ([lon, lat], i, over = {}) => ({ lat, lon, accuracy: 8, speedKmh: 72, speedMps: 20, headingDeg: 90, timestamp: T0 + i * 1000, ...over });
/** Eastbound along the straight part, 20 m per fix, from `startM`. */
const east = (startM, n, over = {}) => Array.from({ length: n }, (_, i) => fixAt(offset(A, startM + i * 20, 0), i, over));
const track = (fixes, tracker = new AtlasTracker(syntheticIndex())) => fixes.map(f => tracker.update(f));
const numeric = a => /(limite|limit)[^.]*\d+ (quil|kilom)/i.test(a.text);
const engineWith = (evidence, settings = {}) => new RoadEngine({ atlas: syntheticIndex(), evidence, settings });

// --- Import ---

test('D01 build: checks both parts and their union, is repeatable and never touches the source', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'atlas-'));
  const split = path.join(dir, 'split.json');
  const parts = syntheticParts();
  const expected = expectedFor(parts);
  const write = async files => { for (const [name, body] of files) await fs.writeFile(path.join(dir, name), body); };
  const delivered = deliveredFiles(parts, expected);
  await write(delivered);
  const one = await buildFromParts(split, { expected });
  const two = await buildFromParts(split, { expected });
  assert.deepEqual([...one.files], [...two.files]);
  for (const [name, body] of delivered) assert.equal(await fs.readFile(path.join(dir, name), 'utf8'), body);
  assert.equal(one.manifest.source.sha256, expected.sha256);
  assert.equal(one.manifest.verifiedSigns, 0);

  await assert.rejects(buildFromParts(split), /Manifesto diferente/); // the real V4 hash is the default
  await fs.writeFile(path.join(dir, 'synthetic_southbound.json'), delivered.get('synthetic_southbound.json').replace('N1', 'N2'));
  await assert.rejects(buildFromParts(split, { expected }), /não corresponde ao manifesto/);
  // Self-consistent parts that are not the original atlas
  const other = syntheticParts();
  other.southbound.segments[0].road_name_osm = 'outra';
  await write(deliveredFiles(other, expected));
  await assert.rejects(buildFromParts(split, { expected }), /não reproduzem/);
  other.southbound.metadata.title = 'outra';
  await write(deliveredFiles(other, expected));
  await assert.rejects(buildFromParts(split, { expected }), /metadados globais/);
  await fs.rm(dir, { recursive: true });
});

test('D01/D03 build: refuses gaps, swapped coordinates, odd numbers, orphan cells, activated flags and wrong counts', () => {
  const broken = {
    'lacuna': a => { a.cells_100m.splice(5, 1); },
    'geometria inválida': a => { a.segments[0].geometry.coordinates = a.segments[0].geometry.coordinates.map(([x, y]) => [y, x]); },
    'osm_maxspeed_kmh 0': a => { a.segments[0].osm_maxspeed_kmh = 0; },
    'valor diferente': a => { a.cells_100m[0].osm_maxspeed_kmh = 80; },
    'estado verified': a => { a.segments[0].validation_status = 'verified'; },
    'sem segmento': a => { a.cells_100m[0].segment_id = 'X'; },
    'alert_numeric_enabled': a => { a.cells_100m[0].alert_numeric_enabled = true; },
    'verified_posted_limit_kmh': a => { a.segments[0].verified_posted_limit_kmh = 60; },
    'repetido': a => { a.segments[1].segment_id = a.segments[0].segment_id; },
    'direction southbound': a => { a.segments[0].direction = 'southbound'; },
    'index_1km': a => { a.index_1km.northbound[0].mapped_m += 50; },
    'esperados': (a, e) => { e.directions.northbound.cells++; },
  };
  for (const [message, damage] of Object.entries(broken)) {
    const parts = syntheticParts();
    const expected = expectedFor(parts);
    damage(parts.northbound, expected);
    assert.throws(() => validateDirection(parts.northbound, 'northbound', expected), new RegExp(message), message);
  }
});

test('D02 cells: half-open intervals, short last cell and inclusive final end', () => {
  const seg = { id: 'S', cells: [[0, 100, 60], [100, 130.5, null]] };
  assert.equal(findCell(seg, 99.999).cellId, 'S:0');
  assert.equal(findCell(seg, 100).cellId, 'S:100');
  assert.equal(findCell(seg, 130.5).cellId, 'S:100');
  assert.equal(findCell(seg, 130.6), null);
});

// --- Matching ---

test('G01 replay both ways: right direction, chainage always growing, no jump at segment or chunk borders', () => {
  const { manifest, files } = syntheticRuntime();
  assert.ok(manifest.chunks.length >= 4);
  for (const direction of ['northbound', 'southbound']) {
    const pts = manifest.chunks.filter(c => c.direction === direction)
      .flatMap(c => JSON.parse(files.get(c.file)).segments).flatMap(s => s.pts);
    const fixes = [];
    for (let i = 1; i < pts.length; i++) {
      const [a, b] = [pts[i - 1], pts[i]];
      const heading = (Math.atan2((b[0] - a[0]) * Math.cos(a[1] * Math.PI / 180), b[1] - a[1]) * 180 / Math.PI + 360) % 360;
      if (a[0] === b[0] && a[1] === b[1]) continue;
      for (let k = 0; k < 5; k++) fixes.push(fixAt([a[0] + (b[0] - a[0]) * k / 5, a[1] + (b[1] - a[1]) * k / 5], fixes.length, { headingDeg: heading }));
    }
    const out = track(fixes);
    assert.ok(out.slice(3).every(m => m.matchStatus === 'confident' && m.direction === direction));
    assert.ok(out.slice(3).every((m, i) => i === 0 || m.chainageM >= out[i + 2].chainageM - 0.5));
  }
});

test('G02 heading decides the direction; opposite, crossing or missing headings are never guessed', () => {
  assert.equal(track(east(1000, 4)).at(-1).direction, 'northbound');
  assert.equal(track(east(1000, 4).map((f, i) => ({ ...f, ...fixAt(offset(A, 1200 - i * 20, 0), i, { headingDeg: 270 }) }))).at(-1).direction, 'southbound');
  assert.equal(track(east(1000, 4, { headingDeg: 0 })).at(-1).matchStatus, 'ambiguous');
  const parked = Array.from({ length: 6 }, (_, i) => fixAt(offset(A, 1000, i % 2 ? 3 : -3), i, { headingDeg: null, speedKmh: 0 }));
  assert.ok(track(parked).every(m => m.matchStatus === 'ambiguous'));
  // With no compass heading, clear movement is enough
  assert.equal(track(east(1000, 12, { headingDeg: null })).at(-1).direction, 'northbound');
});

test('G03 poor accuracy, long gaps and GPS jumps drop confidence at once; recovery takes three coherent fixes', () => {
  const tracker = new AtlasTracker(syntheticIndex());
  assert.deepEqual(track(east(1000, 3), tracker).map(m => m.matchStatus), ['ambiguous', 'ambiguous', 'confident']);
  const at = (m, i, over) => tracker.update(fixAt(offset(A, m, 0), i, over)).matchStatus;
  assert.equal(at(1060, 3, { accuracy: 80 }), 'poor_gps');
  assert.equal(at(1080, 4), 'ambiguous');
  assert.equal(at(1100, 5), 'ambiguous');
  assert.equal(at(1120, 6), 'confident');
  assert.equal(at(1140, 60), 'ambiguous'); // 54 s gap
  assert.equal(at(1160, 61), 'ambiguous');
  assert.equal(at(1180, 62), 'confident');
  // Stopped at a junction: keeps the place, even with a meaningless heading
  assert.equal(at(1181, 63, { speedKmh: 0, headingDeg: 200 }), 'confident');
});

test('G04 leaving the road, turning back and another known road nearby', () => {
  const tracker = new AtlasTracker(syntheticIndex());
  track(east(1000, 5), tracker);
  assert.equal(tracker.update(fixAt(offset(A, 1100, 90), 5)).matchStatus, 'off_route');
  const back = [6, 7, 8, 9].map(i => tracker.update(fixAt(offset(A, 1100 - (i - 6) * 20, 0), i, { headingDeg: 270 })));
  assert.deepEqual(back.map(m => m.matchStatus), ['ambiguous', 'ambiguous', 'confident', 'confident']);
  assert.equal(back.at(-1).direction, 'southbound');
  assert.equal(tracker.update(fixAt(offset(A, 1020, 0), 10, { headingDeg: 270 }), { otherRoadM: 4 }).matchStatus, 'ambiguous');
});

test('No loaded data is reported as such, and unloaded road does not count as connected', () => {
  assert.equal(track(east(1000, 3), new AtlasTracker(syntheticIndex(() => false))).at(-1).matchStatus, 'no_data');
  const all = syntheticIndex();
  assert.equal(all.isConnected('northbound', 1000, 9000), true);
  const [first] = [...all.chunks.keys()];
  assert.equal(syntheticIndex(c => c.chunkId === first).isConnected('northbound', 1000, 9000), false);
});

// --- Policy ---

test('P01/P02 every atlas cell stays without a limit, whatever OSM, V3 or TomTom say', () => {
  for (const { chunk } of syntheticIndex().chunks.values()) {
    for (const seg of chunk.segments) {
      for (const [startM, , kmh] of seg.cells) {
        const ctx = resolveSpeedContext({
          match: { matchStatus: 'confident', datasetId: 'synthetic', datasetVersion: '0', direction: chunk.direction, chainageM: startM, osmReferenceKmh: kmh },
          references: [{ kmh: 100, source: 'TomTom' }], now: T0,
        });
        assert.equal(ctx.postedLimitKmh, null);
        assert.equal(ctx.effectiveVerifiedCeilingKmh, null);
        assert.equal(ctx.numericRoadLimitVoiceAllowed, false);
      }
    }
  }
});

test('P03 flags, dates, incomplete or unreviewed records are not proof; the old voice preference disappears', () => {
  assert.equal(validateEvidence(proof(), T0).valid, true);
  assert.equal(validateEvidence({ alert_numeric_enabled: true, valueKmh: 60 }, T0).valid, false);
  assert.equal(validateEvidence({ verified_at: '2026-01-01', status: 'verified' }, T0).valid, false);
  for (const key of ['reviewer', 'sourceReference', 'auditTrail', 'validUntil', 'observedAt', 'startLonLat', 'vehicleApplicability', 'datasetVersion']) {
    assert.equal(validateEvidence(proof({ [key]: undefined }), T0).valid, false, key);
  }
  for (const over of [{ reviewStatus: 'pending' }, { alert_numeric_enabled: false }, { valueKmh: 0 }, { valueKmh: '60' }, { sourceType: 'osm' }, { direction: 'both' }]) {
    assert.equal(validateEvidence(proof(over), T0).valid, false, JSON.stringify(over));
  }
  assert.deepEqual(migrateSettings({ allowUnvalidatedNumericVoice: true, volume: 0.4 }), { volume: 0.4 });
  assert.deepEqual(migrateSettings(null), {});
});

test('P04 a proof applies only to its stretch, direction, dataset version, vehicle and dates', () => {
  const ctx = (record, match = {}, extra = {}) => resolveSpeedContext({
    match: { matchStatus: 'confident', datasetId: 'synthetic', datasetVersion: '0', direction: 'northbound', chainageM: 3000, ...match },
    evidence: [record].flat(), now: T0, ...extra,
  });
  assert.equal(ctx(proof()).postedLimitKmh, 60);
  assert.equal(ctx(proof()).evidenceId, 'syn-1');
  assert.equal(ctx(proof(), { direction: 'southbound' }).postedLimitKmh, null);
  assert.equal(ctx(proof(), { chainageM: 4000 }).postedLimitKmh, null);
  assert.equal(ctx(proof(), { datasetVersion: '1' }).postedLimitKmh, null);
  assert.equal(ctx(proof(), { matchStatus: 'ambiguous' }).postedLimitKmh, null);
  assert.equal(ctx(proof(), {}, { gpsState: 'poor' }).postedLimitKmh, null);
  assert.equal(ctx(proof(), {}, { now: Date.parse('2028-01-01') }).evidenceStatus, 'historical');
  assert.equal(ctx(proof({ vehicleApplicability: ['pesado_passageiros'] })).postedLimitKmh, null);
  // Both values are kept; the lower one is the effective ceiling
  const tractor = ctx(proof(), {}, { vehicleProfile: { category: 'tractor_agricola' } });
  assert.deepEqual([tractor.postedLimitKmh, tractor.statutoryVehicleCeilingKmh, tractor.effectiveVerifiedCeilingKmh], [60, 40, 40]);
  // Conflicts give no number; a superseded record never comes back
  assert.equal(ctx([proof(), proof({ evidenceId: 'syn-2', valueKmh: 80 })]).evidenceStatus, 'conflict');
  assert.equal(ctx([proof(), proof({ evidenceId: 'syn-2', valueKmh: 80, supersedes: ['syn-1'] })]).postedLimitKmh, 80);
  assert.equal(ctx([proof(), proof({ evidenceId: 'syn-2', supersedes: ['syn-1'], reviewStatus: 'revoked' })]).postedLimitKmh, null);
});

test('P04/P06 engine: speaks a verified sign once, warns when over it, and withdraws it when leaving or losing GPS', () => {
  const engine = engineWith([proof()]);
  const snaps = east(1900, 115).map(f => engine.processFix(f));
  const spoken = snaps.flatMap(s => s.alerts).filter(numeric);
  assert.deepEqual(spoken.map(a => a.category), ['speed_limit', 'speeding']);
  assert.equal(spoken[0].text, 'Limite sinalizado: 60 quilómetros por hora.');
  assert.equal(spoken[0].evidenceId, 'syn-1');
  assert.ok(snaps.some(s => s.speeding === 'posted'));
  const after = snaps.at(-1);
  assert.equal(after.speedContext.matchStatus, 'confident');
  assert.equal(after.speedContext.postedLimitKmh, null);
  assert.equal(after.speeding, null);

  const lost = engineWith([proof()]);
  const inside = east(2100, 5).map(f => lost.processFix(f)).at(-1);
  assert.equal(inside.speedContext.postedLimitKmh, 60);
  assert.equal(lost.processFix(fixAt(offset(A, 2200, 0), 5, { accuracy: 80 })).speedContext.postedLimitKmh, null);
  assert.equal(lost.invalidateLocation().postedLimitKmh, null);
});

test('P05 only a verified reduction is announced ahead with a number; increases stay silent', () => {
  const next = valueKmh => proof({ evidenceId: 'syn-2', valueKmh, startM: 4000, endM: 4900 });
  const run = evidence => {
    const engine = engineWith(evidence);
    return east(3000, 80, { speedMps: 10, speedKmh: 36 }).flatMap(f => engine.processFix(f).alerts).filter(numeric);
  };
  const down = run([proof({ valueKmh: 80 }), next(50)]);
  assert.deepEqual(down.map(a => a.category), ['speed_limit', 'early_speed', 'speed_limit']);
  assert.match(down[1].text, /limite sinalizado de 50 .* a \d+ metros/i);
  assert.equal(run([proof({ valueKmh: 60 }), next(80)]).length, 1); // only the first sign
  assert.equal(run([next(50)]).filter(a => a.category === 'early_speed').length, 0); // unknown here: not provably a reduction
});

test('The atlas works without a corridor pack, and its unknowns are not filled from older sources', () => {
  const engine = engineWith([]);
  const snap = east(1000, 4).map(f => engine.processFix(f)).at(-1);
  assert.equal(snap.speedContext.osmReferenceKmh, 60);
  assert.equal(snap.speedContext.cellId, 'N-0001:1000');
  const pack = { routePoints: [], roadSegments: [{ id: 'x', maxSpeedKmh: 100, points: [offset(A, 6000, 0), offset(A, 8000, 0)].map(([x, y]) => [y, x]) }] };
  const mixed = new RoadEngine({ atlas: syntheticIndex(), pack });
  const unknown = east(7000, 4).map(f => mixed.processFix(f)).at(-1);
  assert.equal(unknown.roadMatch.matched, true);
  assert.equal(unknown.speedContext.osmReferenceKmh, null);
});

test('P07 the historical Nguluzane notice and the shipped evidence file activate nothing', async () => {
  const read = async f => JSON.parse(await fs.readFile(new URL(`../data/${f}`, import.meta.url), 'utf8'));
  assert.deepEqual((await read('evidence/road-evidence.json')).evidence, []);
  const v3 = await read('mozambique-speed-blueprint-v3.json');
  for (const h of v3.historicalRestrictions) assert.equal(validateEvidence(h, T0).valid, false);
});

test('P06 voice: a queued limit is withdrawn when its proof stops applying', () => {
  const speech = new SpeechController();
  speech.queue = [{ text: 'a', evidenceId: 'syn-1' }, { text: 'b', evidenceId: null }, { text: 'c', evidenceId: 'syn-2' }];
  speech.retractEvidence(['syn-2', null, undefined]);
  assert.deepEqual(speech.queue.map(q => q.text), ['b', 'c']);
});

// --- Offline storage ---

/** In-memory stand-in for the atlas methods of CompanionStorage. */
class MemoryStore {
  chunks = new Map();
  active = null;
  async getActiveAtlas() { return this.active; }
  async setActiveAtlas(a) { this.active = a; }
  async getAtlasChunk(v, id) { return this.chunks.get(`${v}/${id}`)?.data ?? null; }
  async getAtlasChunkHash(v, id) { return this.chunks.get(`${v}/${id}`)?.sha256 ?? null; }
  async saveAtlasChunk(v, id, sha256, data) {
    if (this.full) throw Object.assign(new Error('cheio'), { name: 'QuotaExceededError' });
    this.chunks.set(`${v}/${id}`, { sha256, data });
  }
  async assertAtlasFits() {}
  async deleteOtherAtlasChunks(v) { for (const k of this.chunks.keys()) if (!k.startsWith(`${v}/`)) this.chunks.delete(k); }
  async clearAtlas() { this.chunks.clear(); this.active = null; }
}
function server(files) {
  const calls = [];
  const fetchImpl = async url => {
    const name = url.split('/').at(-1);
    calls.push(name);
    const body = files.get(name);
    return body === undefined ? new Response('', { status: 404 }) : new Response(body);
  };
  return { calls, fetchImpl };
}

test('D04 install: verifies, resumes, adds regions, restores offline and loads only nearby chunks', async () => {
  const { manifest, files } = syntheticRuntime();
  const store = new MemoryStore();
  const { calls, fetchImpl } = server(files);
  let index = null;
  const atlas = new AtlasManager({ store, fetchImpl, onChange: i => { index = i; } });
  const west = await atlas.install('west');
  assert.equal(west.complete, false);
  assert.ok(west.storedChunks > 0 && west.storedChunks < west.totalChunks);
  const before = calls.length;
  const full = await atlas.install('n1');
  assert.equal(full.complete, true);
  assert.equal(calls.length - before, 1 + manifest.chunks.length - west.storedChunks);

  const offline = new AtlasManager({ store, fetchImpl: async () => { throw new Error('offline'); }, onChange: i => { index = i; } });
  assert.equal((await offline.init()).complete, true);
  await offline.ensureAround(A[1], A[0]);
  assert.ok(index.chunks.size > 0);
  assert.equal(track(east(100, 3), new AtlasTracker(index)).at(-1).matchStatus, 'confident');
  // Direction known: the other direction leaves memory, and comes back when it is unknown again
  await offline.ensureAround(A[1], A[0], 'northbound');
  assert.deepEqual([...new Set([...index.chunks.values()].map(c => c.direction))], ['northbound']);
  await offline.ensureAround(A[1], A[0], null);
  assert.equal(new Set([...index.chunks.values()].map(c => c.direction)).size, 2);
  await offline.ensureAround(-15, 39);
  assert.equal(index.chunks.size, 0);
});

test('D04 failures: corruption, missing files, no space or cancelling keep the previous version working', async () => {
  const { manifest, files } = syntheticRuntime();
  const store = new MemoryStore();
  await new AtlasManager({ store, fetchImpl: server(files).fetchImpl }).install('n1');
  const good = store.active;

  const newer = new Map(files);
  newer.set('manifest.json', JSON.stringify({ ...manifest, source: { sha256: 'f'.repeat(64) } }));
  const attempt = async (change, options) => {
    const f = new Map(newer);
    const s = Object.assign(store, { full: false });
    change(f, s);
    const atlas = new AtlasManager({ store: s, fetchImpl: server(f).fetchImpl });
    await atlas.init();
    await assert.rejects(atlas.install('n1', options));
    assert.equal(store.active, good);
    assert.equal(atlas.status().installed, true);
  };
  const last = manifest.chunks.at(-1).file;
  await attempt(f => f.set(last, f.get(last).replace('N1', 'N2')));
  await attempt(f => f.delete(last));
  await attempt((f, s) => { s.full = true; for (const k of s.chunks.keys()) if (!k.startsWith(good.key)) s.chunks.delete(k); });
  await attempt(() => {}, { signal: AbortSignal.abort() });
  await attempt(f => f.set('manifest.json', '{"schemaVersion":99}'));
  await attempt(f => f.delete('manifest.json'));

  // A chunk damaged on the device is left out: that stretch has no data, not wrong data
  for (const entry of store.chunks.values()) entry.data = new TextEncoder().encode('{}').buffer;
  let index = null;
  const damaged = new AtlasManager({ store, onChange: i => { index = i; } });
  await damaged.init();
  await damaged.ensureAround(A[1], A[0]);
  assert.equal(index.chunks.size, 0);
  assert.ok(damaged.status().damagedChunks > 0);
  assert.equal((await sha256Hex(new TextEncoder().encode('').buffer)).slice(0, 8), 'e3b0c442');
});
