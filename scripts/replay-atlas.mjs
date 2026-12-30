/**
 * Replays the whole N1 in both directions over the published chunks, loading them as the app does.
 *
 *   node scripts/replay-atlas.mjs
 *
 * The road geometry is the real atlas; the GPS noise is simulated. This measures the software, not field accuracy.
 */
import fs from 'node:fs/promises';
import os from 'node:os';
import { pathToFileURL } from 'node:url';
import { AtlasManager } from '../src/atlas-loader.js';
import { AtlasTracker } from '../src/atlas-index.js';
import { haversineMeters, initialBearingDeg } from '../src/geo.js';

const DATA = new URL('../data/atlas-v4/', import.meta.url);
const M_PER_DEG = 111195;

export const readManifest = async () => JSON.parse(await fs.readFile(new URL('manifest.json', DATA), 'utf8'));
export const readChunk = async file => JSON.parse(await fs.readFile(new URL(file, DATA), 'utf8'));

/** The atlas manager of the app, with the chunk files standing in for IndexedDB. */
export async function managerFromFiles(onChange) {
  const manifest = await readManifest();
  const files = new Map(manifest.chunks.map(c => [c.chunkId, c.file]));
  const active = { key: 'files', manifest, regionId: 'n1', chunkIds: [...files.keys()] };
  const manager = new AtlasManager({
    onChange,
    store: {
      getActiveAtlas: async () => active,
      getAtlasChunk: async (_, id) => {
        const b = await fs.readFile(new URL(files.get(id), DATA));
        return b.buffer.slice(b.byteOffset, b.byteOffset + b.length);
      },
    },
  });
  await manager.init();
  return manager;
}

function gaussian(seed) {
  const next = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  return () => Math.sqrt(-2 * Math.log(next())) * Math.cos(2 * Math.PI * next());
}

/** One fix per second at 79 km/h along [{ pts: [[lon, lat]], startM }]. Yields [fix, true chainage in metres]. */
export function* drive(segments, { noiseM = 0, stepM = 22, startTime = 1e12 } = {}) {
  const noise = gaussian(7);
  let t = startTime;
  let next = 0;
  for (const seg of segments) {
    let along = 0;
    for (let i = 1; i < seg.pts.length; i++) {
      const [[aLon, aLat], [bLon, bLat]] = [seg.pts[i - 1], seg.pts[i]];
      const len = haversineMeters(aLat, aLon, bLat, bLon);
      if (!len) continue;
      const heading = initialBearingDeg(aLat, aLon, bLat, bLon);
      for (; next < len; next += stepM) {
        const f = next / len;
        yield [{
          lat: aLat + (bLat - aLat) * f + (noiseM * noise()) / M_PER_DEG,
          lon: aLon + (bLon - aLon) * f + (noiseM * noise()) / (M_PER_DEG * Math.cos((aLat * Math.PI) / 180)),
          accuracy: Math.max(5, noiseM * 2),
          headingDeg: (heading + noise() * noiseM + 360) % 360,
          speedKmh: stepM * 3.6, speedMps: stepM, timestamp: t += 1000,
        }, seg.startM + along + next];
      }
      next -= len;
      along += len;
    }
  }
}

export async function segmentsOf(direction, { fromM = 0, toM = Infinity } = {}) {
  const { chunks } = await readManifest();
  const parts = await Promise.all(chunks.filter(c => c.direction === direction && c.endM > fromM && c.startM < toM).map(c => readChunk(c.file)));
  return parts.flatMap(c => c.segments).filter(s => s.endM > fromM && s.startM < toM);
}

export const percentile = (values, p) => [...values].sort((a, b) => a - b)[Math.floor(values.length * p)];

export async function replay(direction, noiseM) {
  let tracker = null;
  const manager = await managerFromFiles(index => { tracker = new AtlasTracker(index); });
  const r = { fixes: 0, confident: 0, wrongDirection: 0, backwards: 0, maxChunks: 0, maxKB: 0, errorM: [], ms: [], reasons: {} };
  const bytes = new Map(manager.active.manifest.chunks.map(c => [c.chunkId, c.bytes]));
  let known = null;
  let last = -Infinity;
  for (const [fix, trueM] of drive(await segmentsOf(direction), { noiseM })) {
    const loading = manager.ensureAround(fix.lat, fix.lon, known);
    const start = performance.now();
    const m = tracker.update(fix);
    r.ms.push(performance.now() - start);
    await loading;
    known = m.direction;
    r.fixes++;
    const loaded = [...manager.index.chunks.keys()];
    r.maxChunks = Math.max(r.maxChunks, loaded.length);
    r.maxKB = Math.max(r.maxKB, loaded.reduce((n, id) => n + bytes.get(id), 0) / 1024);
    if (m.matchStatus !== 'confident') { r.reasons[m.reason] = (r.reasons[m.reason] ?? 0) + 1; continue; }
    r.confident++;
    if (m.direction !== direction) r.wrongDirection++;
    if (m.chainageM < last - 5 * Math.max(1, noiseM)) r.backwards++;
    last = m.chainageM;
    r.errorM.push(Math.abs(m.chainageM - trueM));
  }
  return r;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  console.log(`${os.cpus()[0].model}, Node ${process.version}`);
  for (const noiseM of [0, 5, 12]) {
    for (const direction of ['northbound', 'southbound']) {
      const r = await replay(direction, noiseM);
      console.log(JSON.stringify({
        ruidoM: noiseM, sentido: direction, posicoes: r.fixes, confiantePct: +((r.confident / r.fixes) * 100).toFixed(2),
        sentidoErrado: r.wrongDirection, recuos: r.backwards,
        erroM: { p50: +percentile(r.errorM, 0.5).toFixed(1), p95: +percentile(r.errorM, 0.95).toFixed(1) },
        ms: { p50: +percentile(r.ms, 0.5).toFixed(3), p95: +percentile(r.ms, 0.95).toFixed(3) },
        memoria: { blocosMax: r.maxChunks, KBMax: Math.round(r.maxKB) }, motivos: r.reasons,
      }));
    }
  }
}
