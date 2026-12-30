#!/usr/bin/env node
/**
 * Builds the offline runtime atlas (manifest + chunks) from the V4 atlas, delivered as one file per direction.
 *
 *   node scripts/build-atlas.mjs --in data/source/N1_Mocambique_Atlas_V4_manifest.json --out data/atlas-v4
 *
 * Checks, in order: SHA-256 and size of each part; that both parts joined give, byte for byte, the original
 * atlas; then every record. Directions are parsed one at a time. The source is only read. Anything unexpected
 * stops the build: nothing is repaired or guessed. Same input, same output (no timestamps are generated).
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export const RUNTIME_SCHEMA_VERSION = 1;

/** Acceptance figures from the V4 specification, sections 3 and 9 (D01, P01). */
export const EXPECTED_V4 = {
  // Of the original single file, which the two parts must reproduce exactly
  sha256: '69bb415d315c132b47163b21ef8bca7e8a068ce8c0e47636528b04f57dc8dfa5',
  bytes: 35441932,
  datasetId: 'mz-n1-atlas',
  datasetVersion: '4.0.0',
  snapshot: '2026-12-29T21:22:51Z',
  directions: {
    northbound: { lengthKm: 2591.046, segments: 883, cells: 26793, numericKm: 361.614, numericCells: 3804, indexEntries: 2592 },
    southbound: { lengthKm: 2591.281, segments: 872, cells: 26784, numericKm: 317.421, numericCells: 3322, indexEntries: 2592 },
  },
};

/** Tolerances are for rounding only; the source is never adjusted to fit. */
export const TOLERANCE = {
  joinM: 0.01, // chainage between consecutive cells or segments
  cellMaxM: 100.01,
  indexM: 1, // sums of index_1km, which the source rounds per kilometre and per class
  lengthKm: 0.001, // totals against the specification
  geometryM: 1, // polyline length against length_m: the larger of 1 m or 0.5%
  geometryRatio: 0.005,
  jointGapM: 1, // position gap between consecutive segments
};

/** Coverage regions, as real positions along the road (from the bundled corridor pack's settlements). */
export const REGIONS = [
  { id: 'xai-xai-maxixe', namePt: 'Xai-Xai a Maxixe', bbox: [33.5, -25.2, 35.45, -23.8] },
];

const DIRECTIONS = ['northbound', 'southbound'];
const RAD = Math.PI / 180;
const sha256 = data => createHash('sha256').update(data).digest('hex');
const round = (v, d = 3) => Number(v.toFixed(d));

function metres([lon1, lat1], [lon2, lat2]) {
  const s = Math.sin(((lat2 - lat1) * RAD) / 2) ** 2
    + Math.cos(lat1 * RAD) * Math.cos(lat2 * RAD) * Math.sin(((lon2 - lon1) * RAD) / 2) ** 2;
  return 2 * 6371008.8 * Math.asin(Math.sqrt(s));
}
const polylineM = pts => pts.reduce((sum, p, i) => (i ? sum + metres(pts[i - 1], p) : 0), 0);

const isLonLat = p => Array.isArray(p) && p.length === 2 && p.every(Number.isFinite)
  && p[0] >= 30 && p[0] <= 41.5 && p[1] >= -27.5 && p[1] <= -10; // Mozambique: also catches swapped lat/lon

/** Validates one direction. Throws a single error listing the problems found. */
export function validateDirection(atlas, direction, expected) {
  const problems = [];
  const bad = msg => { if (problems.length < 50) problems.push(msg); };
  const stop = () => { if (problems.length) throw new Error(`Atlas recusado (${direction}):\n- ${problems.join('\n- ')}`); };
  if (!Array.isArray(atlas?.segments) || !Array.isArray(atlas.cells_100m) || !Array.isArray(atlas.index_1km?.[direction])
    || !atlas.metadata || Object.keys(atlas.index_1km).length !== 1) {
    throw new Error(`Atlas recusado (${direction}): estrutura inesperada`);
  }
  if (atlas.metadata.source_osm_snapshot_utc !== expected.snapshot) bad(`snapshot OSM ${atlas.metadata.source_osm_snapshot_utc}`);

  const speedOk = v => v === null || (Number.isFinite(v) && v >= 5 && v <= 140);
  const checkState = (r, id, status) => {
    if (r.verified_posted_limit_kmh !== null) bad(`${id}: verified_posted_limit_kmh preenchido`);
    if (r.alert_numeric_enabled !== false) bad(`${id}: alert_numeric_enabled activo`);
    // Lets the runtime derive the state of a cell from its value without losing anything
    if (status !== (r.osm_maxspeed_kmh === null ? 'unknown' : 'osm_numeric_unverified')) bad(`${id}: estado ${status}`);
  };

  const byId = new Map();
  for (const s of atlas.segments) {
    const id = s.segment_id;
    if (typeof id !== 'string' || !id || byId.has(id)) { bad(`segment_id em falta ou repetido: ${id}`); continue; }
    byId.set(id, { ...s, cells: [] });
    if (s.direction !== direction) bad(`${id}: direction ${s.direction}`);
    if (!['forward', 'backward'].includes(s.osm_way_direction)) bad(`${id}: osm_way_direction ${s.osm_way_direction}`);
    if (!Number.isInteger(s.osm_way_id)) bad(`${id}: osm_way_id`);
    if (s.source_snapshot_utc !== expected.snapshot) bad(`${id}: source_snapshot_utc`);
    if (!speedOk(s.osm_maxspeed_kmh)) bad(`${id}: osm_maxspeed_kmh ${s.osm_maxspeed_kmh}`);
    checkState(s, id, s.validation_status);
    const { chainage_start_m: a, chainage_end_m: b, length_m: len } = s;
    if (![a, b, len].every(Number.isFinite) || a < 0 || b <= a || Math.abs(b - a - len) > TOLERANCE.joinM) bad(`${id}: quilometragem`);
    const pts = s.geometry?.type === 'LineString' ? s.geometry.coordinates : null;
    if (!Array.isArray(pts) || pts.length < 2 || !pts.every(isLonLat)) { bad(`${id}: geometria inválida`); continue; }
    const diff = Math.abs(polylineM(pts) - len);
    if (diff > Math.max(TOLERANCE.geometryM, len * TOLERANCE.geometryRatio)) bad(`${id}: geometria difere ${diff.toFixed(1)} m de length_m`);
  }

  for (const c of atlas.cells_100m) {
    const seg = byId.get(c.segment_id);
    if (!seg) { bad(`célula sem segmento: ${c.segment_id}`); continue; }
    if (!Number.isFinite(c.start_m) || !Number.isFinite(c.end_m) || c.end_m <= c.start_m || c.end_m - c.start_m > TOLERANCE.cellMaxM) bad(`${c.segment_id}: célula ${c.start_m}–${c.end_m}`);
    if (c.osm_maxspeed_kmh !== seg.osm_maxspeed_kmh) bad(`${c.segment_id}: célula ${c.start_m} com valor diferente do segmento`);
    for (const key of ['start_lon_lat', 'end_lon_lat', 'mid_lon_lat']) if (!isLonLat(c[key])) bad(`${c.segment_id}: ${key}`);
    checkState(c, `${c.segment_id}:${c.start_m}`, c.status);
    seg.cells.push(c);
  }
  stop();

  const segments = [...byId.values()].sort((a, b) => a.chainage_start_m - b.chainage_start_m);
  let at = 0; // chainage reached so far, in metres from the origin of this direction
  let end = null;
  for (const s of segments) {
    if (Math.abs(s.chainage_start_m - at) > TOLERANCE.joinM) bad(`${s.segment_id}: lacuna ou sobreposição em ${at}`);
    const pts = s.geometry.coordinates;
    if (end && metres(end, pts[0]) > TOLERANCE.jointGapM) bad(`${s.segment_id}: geometria separada do troço anterior`);
    at = s.chainage_start_m;
    for (const c of s.cells.sort((a, b) => a.start_m - b.start_m)) {
      if (Math.abs(c.start_m - at) > TOLERANCE.joinM) bad(`${s.segment_id}: células com lacuna ou sobreposição em ${at}`);
      at = c.end_m;
    }
    if (Math.abs(at - s.chainage_end_m) > TOLERANCE.joinM) bad(`${s.segment_id}: células não chegam ao fim`);
    at = s.chainage_end_m;
    end = pts[pts.length - 1];
  }
  const index = atlas.index_1km[direction];
  const stats = {
    lengthKm: round(at / 1000),
    segments: segments.length,
    cells: atlas.cells_100m.length,
    numericKm: round(segments.reduce((sum, s) => sum + (s.osm_maxspeed_kmh === null ? 0 : s.length_m), 0) / 1000),
    numericCells: atlas.cells_100m.filter(c => c.osm_maxspeed_kmh !== null).length,
    indexEntries: index.length,
  };
  const want = expected.directions[direction];
  for (const key of ['segments', 'cells', 'numericCells', 'indexEntries']) if (stats[key] !== want[key]) bad(`${stats[key]} ${key}, esperados ${want[key]}`);
  for (const key of ['lengthKm', 'numericKm']) if (Math.abs(stats[key] - want[key]) > TOLERANCE.lengthKm + 1e-9) bad(`${key} ${stats[key]}, esperado ${want[key]}`);
  const mappedM = index.reduce((n, k) => n + k.mapped_m, 0);
  const unknownM = index.reduce((n, k) => n + k.unknown_m, 0);
  if (Math.abs(mappedM - stats.numericKm * 1000) > TOLERANCE.indexM || Math.abs(mappedM + unknownM - at) > TOLERANCE.indexM) bad('index_1km não bate com os segmentos');
  stop();
  return { segments, stats };
}

/** Runtime chunks of one direction. They hold whole segments, so no geometry is ever cut or simplified. */
export function buildChunks({ segments }, direction, { expected, chunkKm = 40 }) {
  const chunks = [];
  let group = [];
  const flush = () => {
    if (!group.length) return;
    const chunkId = `${direction[0]}-${String(chunks.length).padStart(3, '0')}`;
    const pts = group.flatMap(s => s.geometry.coordinates);
    const body = JSON.stringify({
      schemaVersion: RUNTIME_SCHEMA_VERSION,
      datasetId: expected.datasetId,
      datasetVersion: expected.datasetVersion,
      chunkId,
      direction,
      segments: group.map(s => ({
        id: s.segment_id,
        ref: s.road_ref_osm,
        name: s.road_name_osm,
        classification: s.route_classification,
        status: s.validation_status,
        wayId: s.osm_way_id,
        wayDirection: s.osm_way_direction,
        sourceUrl: s.source_url,
        rawSpeed: s.original_speed_raw,
        rawTags: s.raw_tags,
        startM: s.chainage_start_m,
        endM: s.chainage_end_m,
        pts: s.geometry.coordinates,
        cells: s.cells.map(c => [c.start_m, c.end_m, c.osm_maxspeed_kmh]),
      })),
    });
    chunks.push({
      body,
      entry: {
        chunkId, direction, file: `${chunkId}.json`,
        bytes: Buffer.byteLength(body),
        sha256: sha256(body),
        startM: group[0].chainage_start_m,
        endM: group[group.length - 1].chainage_end_m,
        bbox: [Math.min(...pts.map(p => p[0])), Math.min(...pts.map(p => p[1])), Math.max(...pts.map(p => p[0])), Math.max(...pts.map(p => p[1]))],
      },
    });
    group = [];
  };
  for (const s of segments) {
    group.push(s);
    if (s.chainage_end_m - group[0].chainage_start_m >= chunkKm * 1000) flush();
  }
  flush();
  return chunks;
}

export function buildManifest(chunks, coverage, { expected, source, regions = REGIONS }) {
  const touches = (a, b) => a[0] <= b[2] && a[2] >= b[0] && a[1] <= b[3] && a[3] >= b[1];
  return {
    schemaVersion: RUNTIME_SCHEMA_VERSION,
    datasetId: expected.datasetId,
    datasetVersion: expected.datasetVersion,
    roadRef: 'N1',
    alignment: 'candidate_alignment',
    verifiedSigns: 0,
    source,
    notes: {
      cellId: 'segment_id:start_m, metros desde a origem do sentido',
      cellStatus: 'unknown quando o valor é null; osm_numeric_unverified nos restantes',
      everyRecord: 'verified_posted_limit_kmh = null; alert_numeric_enabled = false',
    },
    coverage,
    regions: [
      ...regions.map(r => ({ id: r.id, namePt: r.namePt, chunkIds: chunks.filter(c => touches(c.bbox, r.bbox)).map(c => c.chunkId) })),
      { id: 'n1', namePt: 'N1 completa', chunkIds: chunks.map(c => c.chunkId) },
    ],
    chunks,
  };
}

/** Byte ranges of the four sections of a part, which is compact JSON in a fixed key order. */
function sections(raw, name) {
  const cut = ['{"metadata":', ',"segments":[', '],"cells_100m":[', '],"index_1km":{'].map(mark => [raw.indexOf(mark), mark.length]);
  if (cut[0][0] !== 0 || cut.some(([at], i) => at < 0 || (i && at < cut[i - 1][0])) || raw.subarray(-2).toString() !== '}}') {
    throw new Error(`${name}: estrutura inesperada`);
  }
  const [m, s, c, i] = cut.map(([at, len]) => at + len);
  return {
    metadata: raw.subarray(m, cut[1][0]), segments: raw.subarray(s, cut[2][0]), cells: raw.subarray(c, cut[3][0]), index: raw.subarray(i, -2),
  };
}

export async function buildFromParts(manifestPath, { expected = EXPECTED_V4, chunkKm, regions } = {}) {
  const split = JSON.parse(await fs.readFile(manifestPath, 'utf8'));
  if (split.format !== 'directional_split_v1' || split.original_sha256 !== expected.sha256 || split.original_bytes !== expected.bytes
    || split.parts?.map(p => p.direction).join() !== DIRECTIONS.join()) {
    throw new Error('Manifesto diferente do esperado para o Atlas V4');
  }
  const raws = [];
  for (const part of split.parts) {
    const raw = await fs.readFile(path.join(path.dirname(manifestPath), path.basename(part.file)));
    const hash = sha256(raw);
    if (hash !== part.sha256 || raw.length !== part.bytes) throw new Error(`${part.file}: SHA-256 ${hash} não corresponde ao manifesto`);
    raws.push(raw);
  }
  const [n, s] = raws.map((raw, i) => sections(raw, split.parts[i].file));
  if (!n.metadata.equals(s.metadata)) throw new Error('Os metadados globais dos dois ficheiros são diferentes');
  const original = createHash('sha256');
  for (const piece of ['{"metadata":', n.metadata, ',"segments":[', n.segments, ',', s.segments, '],"cells_100m":[', n.cells, ',', s.cells,
    '],"index_1km":{', n.index, ',', s.index, '}}']) original.update(piece);
  if (original.digest('hex') !== expected.sha256) throw new Error('As duas partes juntas não reproduzem o atlas original');

  const files = new Map();
  const entries = [];
  const coverage = {};
  for (const [i, part] of split.parts.entries()) {
    const atlas = JSON.parse(raws[i].toString('utf8'));
    raws[i] = null; // one direction in memory at a time
    if (atlas.segments.length !== part.segments || atlas.cells_100m.length !== part.cells_100m
      || atlas.index_1km?.[part.direction]?.length !== part.index_1km_entries) throw new Error(`${part.file}: contagens diferentes do manifesto`);
    const valid = validateDirection(atlas, part.direction, expected);
    coverage[part.direction] = valid.stats;
    for (const { entry, body } of buildChunks(valid, part.direction, { expected, chunkKm })) {
      entries.push(entry);
      files.set(entry.file, body);
    }
  }
  const manifest = buildManifest(entries, coverage, {
    expected,
    regions,
    source: {
      file: split.original_file,
      sha256: expected.sha256,
      bytes: expected.bytes,
      parts: split.parts.map(({ file, direction, sha256: hash }) => ({ file, direction, sha256: hash })),
      osmSnapshotUtc: expected.snapshot,
      attribution: '© OpenStreetMap contributors',
      license: 'https://opendatacommons.org/licenses/odbl/1-0/',
    },
  });
  files.set('manifest.json', JSON.stringify(manifest, null, 1));
  return { manifest, files };
}

async function main() {
  const args = process.argv.slice(2);
  const opt = (name, fallback) => (args.includes(name) ? args[args.indexOf(name) + 1] : fallback);
  const input = opt('--in', 'data/source/N1_Mocambique_Atlas_V4_manifest.json');
  const out = opt('--out', 'data/atlas-v4');
  const { manifest, files } = await buildFromParts(input, { chunkKm: Number(opt('--chunk-km', 40)) });
  await fs.mkdir(out, { recursive: true });
  // Old chunks would never be referenced by the new manifest: remove only files this script generates.
  for (const f of await fs.readdir(out)) if (/^(manifest|[ns]-\d{3})\.json$/.test(f)) await fs.unlink(path.join(out, f));
  for (const [name, body] of files) await fs.writeFile(path.join(out, name), body);
  const bytes = manifest.chunks.reduce((n, c) => n + c.bytes, 0);
  console.log(`Atlas ${manifest.datasetVersion}: ${manifest.chunks.length} blocos, ${(bytes / 1048576).toFixed(2)} MB, em ${out}`);
  console.log(JSON.stringify(manifest.coverage, null, 1));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(err => {
    console.error(err.code === 'ENOENT' ? `Não encontrei o atlas: ${err.path}` : err.message);
    process.exitCode = 1;
  });
}
