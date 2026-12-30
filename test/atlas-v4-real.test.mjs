// The REAL N1 V4 atlas: published chunks and, when present in data/source (not in Git), the delivered files.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { buildFromParts, EXPECTED_V4 } from '../scripts/build-atlas.mjs';
import { drive, managerFromFiles, readChunk, readManifest, replay, segmentsOf } from '../scripts/replay-atlas.mjs';
import { AtlasIndex } from '../src/atlas-index.js';
import { haversineMeters, initialBearingDeg } from '../src/geo.js';
import { RoadEngine } from '../src/road-engine.js';
import { resolveSpeedContext } from '../src/speed-policy.js';

const json = async p => JSON.parse(await fs.readFile(new URL(p, import.meta.url), 'utf8'));
const SOURCE = new URL('../data/source/N1_Mocambique_Atlas_V4_manifest.json', import.meta.url);
const noSource = !existsSync(SOURCE) && 'data/source is not in Git';
const manifest = await readManifest();
const chunks = await Promise.all(manifest.chunks.map(c => readChunk(c.file)));
const pack = await json('../data/mozambique-en1-maxixe.json');
const blueprint = await json('../data/mozambique-speed-blueprint-v3.json');
const numericLimit = a => /(limite|limit)[^.]*\d+ ?(km\/h|quil|kilom)/i.test(`${a.text} | ${a.shortLabel}`);

test('D01 published chunks match their hashes and the counts of the brief, each direction on its own', async () => {
  for (const c of manifest.chunks) {
    const raw = await fs.readFile(new URL(`../data/atlas-v4/${c.file}`, import.meta.url));
    assert.equal(createHash('sha256').update(raw).digest('hex'), c.sha256, c.chunkId);
    assert.equal(raw.length, c.bytes);
  }
  for (const [direction, want] of Object.entries(EXPECTED_V4.directions)) {
    const segs = chunks.filter(c => c.direction === direction).flatMap(c => c.segments);
    assert.equal(segs.length, want.segments);
    assert.equal(new Set(segs.map(s => s.id)).size, want.segments);
    assert.equal(segs.reduce((n, s) => n + s.cells.length, 0), want.cells);
    assert.ok(Math.abs(segs.at(-1).endM / 1000 - want.lengthKm) < 0.0015);
  }
});

test('D01 runtime keeps every coordinate, value, source and state of the delivered files, and rebuilds identically', { skip: noSource }, async () => {
  const { files } = await buildFromParts(fileURLToPath(SOURCE));
  for (const [name, body] of files) assert.equal(await fs.readFile(new URL(`../data/atlas-v4/${name}`, import.meta.url), 'utf8'), body, name);
  for (const direction of ['northbound', 'southbound']) {
    const source = await json(`../data/source/N1_Mocambique_Atlas_V4_${direction}.json`);
    const runtime = new Map(chunks.filter(c => c.direction === direction).flatMap(c => c.segments).map(s => [s.id, s]));
    const cells = new Map([...runtime.values()].flatMap(s => s.cells.map(c => [`${s.id}:${c[0]}`, c])));
    for (const s of source.segments) {
      const r = runtime.get(s.segment_id);
      assert.deepEqual(
        [r.pts, r.rawSpeed, r.rawTags, r.sourceUrl, r.status, r.wayId, r.wayDirection, r.ref, r.name, r.classification, r.startM, r.endM],
        [s.geometry.coordinates, s.original_speed_raw, s.raw_tags, s.source_url, s.validation_status, s.osm_way_id, s.osm_way_direction,
          s.road_ref_osm, s.road_name_osm, s.route_classification, s.chainage_start_m, s.chainage_end_m],
      );
    }
    assert.equal(cells.size, source.cells_100m.length);
    for (const c of source.cells_100m) {
      const [, endM, kmh] = cells.get(`${c.segment_id}:${c.start_m}`);
      assert.ok(endM === c.end_m && kmh === c.osm_maxspeed_kmh && c.status === (kmh === null ? 'unknown' : 'osm_numeric_unverified'));
    }
  }
});

test('P01 none of the 53,577 real cells authorises a limit', () => {
  let cells = 0;
  let numeric = 0;
  for (const chunk of chunks) {
    for (const seg of chunk.segments) {
      for (const [startM, , kmh] of seg.cells) {
        const ctx = resolveSpeedContext({
          match: { matchStatus: 'confident', datasetId: chunk.datasetId, datasetVersion: chunk.datasetVersion, direction: chunk.direction, chainageM: startM, osmReferenceKmh: kmh },
          now: Date.now(),
        });
        assert.ok(ctx.postedLimitKmh === null && ctx.effectiveVerifiedCeilingKmh === null && !ctx.numericRoadLimitVoiceAllowed);
        assert.equal(ctx.osmReferenceKmh, kmh);
        cells++;
        if (kmh !== null) numeric++;
      }
    }
  }
  assert.deepEqual([cells, numeric], [53577, 7126]);
});

test('G01 full N1 both ways with 5 m of noise: right direction, few chunks of one direction in memory', async () => {
  for (const direction of ['northbound', 'southbound']) {
    const r = await replay(direction, 5);
    assert.ok(r.fixes > 117000);
    assert.equal(r.wrongDirection, 0);
    assert.equal(r.backwards, 0);
    assert.ok(r.confident / r.fixes > 0.999);
    assert.ok(r.maxChunks <= 6, `${r.maxChunks} of ${manifest.chunks.length} chunks`);
  }
});

test('G05 real cells near Chidenguele, Inharrime, Quissico and others: references only, and no limit spoken', async () => {
  const { cells, sourceSha256 } = await json('./fixtures/n1-v4-places.json');
  assert.equal(sourceSha256, manifest.source.sha256);
  const at = (place, direction) => cells.filter(c => c.place === place && c.direction === direction).map(c => c.osmReferenceKmh);
  assert.ok(at('Chidenguele', 'northbound').includes(60));
  assert.ok(at('Inharrime', 'northbound').includes(60) && at('Inharrime', 'southbound').includes(60));
  assert.ok([...at('Quissico', 'northbound'), ...at('Quissico', 'southbound')].every(v => v === null));

  const index = new AtlasIndex(manifest);
  for (const c of chunks) index.addChunk(c);
  let checked = 0;
  for (const cell of cells) {
    const engine = new RoadEngine({ pack, blueprint, atlas: index });
    const segments = await segmentsOf(cell.direction, { fromM: cell.startM - 400, toM: cell.endM });
    let snap = null;
    const alerts = [];
    for (const [fix, m] of drive(segments, { stepM: 15 })) {
      if (m < cell.startM - 400) continue;
      if (m >= cell.endM) break;
      const s = engine.processFix(fix);
      alerts.push(...s.alerts);
      if (m >= cell.startM + 0.5 && m < cell.endM - 0.5) snap = s;
    }
    if (!snap) continue; // cell shorter than one step
    checked++;
    assert.equal(snap.speedContext.cellId, cell.cellId, cell.place);
    assert.equal(snap.speedContext.direction, cell.direction);
    assert.equal(snap.speedContext.osmReferenceKmh, cell.osmReferenceKmh);
    assert.equal(snap.speedContext.postedLimitKmh, null);
    assert.deepEqual(alerts.filter(numericLimit), []);
  }
  assert.ok(checked > 35, `${checked} of ${cells.length}`);
});

test('G04 N1 to N5 at Lindela on the real data: the atlas lets go and the N5 keeps its V3 data', async () => {
  let engine = null;
  const manager = await managerFromFiles(index => { engine = new RoadEngine({ pack, blueprint, atlas: index }); });
  const ways = blueprint.corridor_n1_n5.filter(w => w.road_id === 'N5');
  const seen = {};
  let t = 2e12;
  for (const { points } of ways) {
    for (let i = 1; i < points.length; i++) {
      const [a, b] = [points[i - 1], points[i]];
      const len = haversineMeters(...a, ...b);
      for (let x = 0; x < len; x += 20) {
        const lat = a[0] + ((b[0] - a[0]) * x) / len;
        const lon = a[1] + ((b[1] - a[1]) * x) / len;
        await manager.ensureAround(lat, lon);
        const s = engine.processFix({ lat, lon, accuracy: 8, speedMps: 20, headingDeg: initialBearingDeg(...a, ...b), timestamp: t += 1000 });
        seen[s.atlasMatch.matchStatus] = (seen[s.atlasMatch.matchStatus] ?? 0) + 1;
        assert.equal(s.speedContext.postedLimitKmh, null);
      }
    }
  }
  assert.equal(seen.confident, undefined);
  assert.ok(seen.off_route > 1000);
});
