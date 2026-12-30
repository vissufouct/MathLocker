/**
 * SYNTHETIC atlas for tests. Invented road, invented values, same shape as the two parts of N1_Mocambique_Atlas_V4.
 * Never copy anything from here into data/.
 *
 *   A (36.00,-20.00) --- N1, 5 km east, OSM 60 --- B --- N1, 5 km east, no value --- C, curve north, 5 km, OSM 80 --- D
 * Southbound is the same line 15 m to the side, reversed, with no OSM value at all.
 */
import { createHash } from 'node:crypto';
import { validateDirection, buildChunks, buildManifest } from '../scripts/build-atlas.mjs';
import { AtlasIndex } from '../src/atlas-index.js';

const hash = text => createHash('sha256').update(text).digest('hex');
const RAD = Math.PI / 180;
const M = 6371008.8 * RAD;
export const offset = ([lon, lat], eastM, northM) => [lon + eastM / (M * Math.cos(lat * RAD)), lat + northM / M];
const metres = (a, b) => {
  const s = Math.sin(((b[1] - a[1]) * RAD) / 2) ** 2 + Math.cos(a[1] * RAD) * Math.cos(b[1] * RAD) * Math.sin(((b[0] - a[0]) * RAD) / 2) ** 2;
  return 2 * 6371008.8 * Math.asin(Math.sqrt(s));
};
const line = (from, eastM, northM, steps) => Array.from({ length: steps + 1 }, (_, i) => offset(from, (eastM * i) / steps, (northM * i) / steps));

export const A = [36, -20];
const ab = line(A, 5000, 0, 10);
const bc = line(ab.at(-1), 5000, 0, 10);
const cd = [bc.at(-1), ...Array.from({ length: 9 }, (_, i) => {
  const t = ((i + 1) * 10) * RAD; // quarter circle, radius 400 m
  return offset(bc.at(-1), 400 * Math.sin(t), 400 * (1 - Math.cos(t)));
})];
cd.push(...line(cd.at(-1), 0, 4400, 8).slice(1));

/** { northbound, southbound }, each shaped like one delivered part. */
export function syntheticParts() {
  const parts = {};
  const add = (direction, stretches) => {
    const segments = [];
    const cells = [];
    let at = 0;
    stretches.forEach(([pts, kmh, way], i) => {
      const length = Number(pts.reduce((n, p, k) => (k ? n + metres(pts[k - 1], p) : 0), 0).toFixed(3));
      const id = `${direction[0].toUpperCase()}-${String(i + 1).padStart(4, '0')}`;
      const end = Number((at + length).toFixed(3));
      const none = { verified_posted_limit_kmh: null, alert_numeric_enabled: false };
      segments.push({
        segment_id: id, direction, osm_way_id: way, osm_way_direction: direction === 'northbound' ? 'forward' : 'backward',
        road_ref_osm: 'N1', road_name_osm: null, route_classification: 'SYNTHETIC', chainage_start_m: at, chainage_end_m: end,
        length_m: length, geometry: { type: 'LineString', coordinates: pts }, original_speed_raw: kmh && String(kmh),
        osm_maxspeed_kmh: kmh, validation_status: kmh ? 'osm_numeric_unverified' : 'unknown', raw_tags: {}, source_url: 'SYNTHETIC', source_snapshot_utc: 'SYNTHETIC', ...none,
      });
      for (let s = at; s < end - 0.0005; s = Number((s + 100).toFixed(3))) {
        cells.push({
          segment_id: id, start_m: s, end_m: Math.min(end, Number((s + 100).toFixed(3))),
          start_lon_lat: pts[0], end_lon_lat: pts.at(-1), mid_lon_lat: pts[0], osm_maxspeed_kmh: kmh, status: kmh ? 'osm_numeric_unverified' : 'unknown', ane_2020_speed_raw_not_legal: 90, ...none,
        });
      }
      at = end;
    });
    const mapped = segments.filter(s => s.osm_maxspeed_kmh).reduce((n, s) => n + s.length_m, 0);
    parts[direction] = {
      metadata: { source_osm_snapshot_utc: 'SYNTHETIC' }, segments, cells_100m: cells,
      index_1km: { [direction]: [{ mapped_m: mapped, unknown_m: at - mapped }] },
    };
  };
  const north = [[ab, 60, 1], [bc, null, 2], [cd, 80, 3]];
  add('northbound', north);
  add('southbound', north.map(([pts, , way]) => [[...pts].reverse().map(p => offset(p, 10, -10)), null, way]).reverse());
  return parts;
}

/** What the synthetic atlas is supposed to contain, in the format of EXPECTED_V4. */
export function expectedFor(parts) {
  const { northbound: n, southbound: s } = parts;
  const raw = JSON.stringify({
    metadata: n.metadata, segments: [...n.segments, ...s.segments], cells_100m: [...n.cells_100m, ...s.cells_100m], index_1km: { ...n.index_1km, ...s.index_1km },
  });
  const dir = ({ segments, cells_100m: cells }) => ({
    lengthKm: segments.at(-1).chainage_end_m / 1000, segments: segments.length, cells: cells.length, indexEntries: 1,
    numericKm: segments.filter(x => x.osm_maxspeed_kmh).reduce((sum, x) => sum + x.length_m, 0) / 1000,
    numericCells: cells.filter(c => c.osm_maxspeed_kmh).length,
  });
  return {
    sha256: hash(raw), bytes: Buffer.byteLength(raw), datasetId: 'synthetic', datasetVersion: '0', snapshot: 'SYNTHETIC',
    directions: { northbound: dir(n), southbound: dir(s) },
  };
}

/** Files as delivered: split manifest + one JSON per direction. */
export function deliveredFiles(parts, expected) {
  const files = new Map(Object.entries(parts).map(([d, p]) => [`synthetic_${d}.json`, JSON.stringify(p)]));
  files.set('split.json', JSON.stringify({
    format: 'directional_split_v1', original_file: 'synthetic.json', original_bytes: expected.bytes, original_sha256: expected.sha256,
    parts: Object.entries(parts).map(([direction, p]) => {
      const body = files.get(`synthetic_${direction}.json`);
      return { file: `synthetic_${direction}.json`, direction, bytes: Buffer.byteLength(body), sha256: hash(body), segments: p.segments.length, cells_100m: p.cells_100m.length, index_1km_entries: 1 };
    }),
  }));
  return files;
}

export function syntheticRuntime() {
  const parts = syntheticParts();
  const expected = expectedFor(parts);
  const files = new Map();
  const entries = [];
  const coverage = {};
  for (const [d, part] of Object.entries(parts)) {
    const valid = validateDirection(part, d, expected);
    coverage[d] = valid.stats;
    for (const { entry, body } of buildChunks(valid, d, { expected, chunkKm: 4 })) {
      entries.push(entry);
      files.set(entry.file, body);
    }
  }
  const manifest = buildManifest(entries, coverage, {
    expected, source: { sha256: expected.sha256 }, regions: [{ id: 'west', namePt: 'Oeste', bbox: [35.9, -20.1, 36.04, -19.9] }],
  });
  files.set('manifest.json', JSON.stringify(manifest));
  return { manifest, files };
}

export function syntheticIndex(filter = () => true) {
  const { manifest, files } = syntheticRuntime();
  const index = new AtlasIndex(manifest);
  for (const c of manifest.chunks.filter(filter)) index.addChunk(JSON.parse(files.get(c.file)));
  return index;
}

/** SYNTHETIC proof record. */
export const proof = (over = {}) => ({
  schemaVersion: 1, evidenceId: 'syn-1', datasetId: 'synthetic', datasetVersion: '0', roadRef: 'N1', valueKmh: 60, direction: 'northbound',
  startM: 2000, endM: 4000, startLonLat: [36.02, -20], endLonLat: [36.04, -20], vehicleApplicability: 'all',
  sourceType: 'field_sign_photo', sourceReference: 'SYNTHETIC', observedAt: '2026-01-01T00:00:00Z', validFrom: '2026-01-01T00:00:00Z',
  validUntil: '2027-01-01T00:00:00Z', reviewStatus: 'approved', reviewer: 'SYNTHETIC',
  auditTrail: [{ action: 'approved', by: 'SYNTHETIC', at: '2026-01-02T00:00:00Z' }], ...over,
});
