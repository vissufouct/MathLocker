/**
 * Directional road atlas: spatial index and GPS map matching (V4).
 * Pure and synchronous. Works on runtime chunks produced by scripts/build-atlas.mjs.
 *
 * Coordinates arrive as [longitude, latitude] WGS84 and stay in that order in the chunk;
 * they are projected to local metres once, in ChunkIndex, and never swapped anywhere else.
 */

import { angleDiffDeg, haversineMeters, initialBearingDeg } from './geo.js';

const GRID_DEG = 0.01; // ~1.1 km
const RAD = Math.PI / 180;
const M_PER_DEG = 6371008.8 * RAD;

export const MATCH_DEFAULTS = {
  // Starting values, still to be calibrated with field recordings. See docs/ROAD_COMPANION_V4_IMPLEMENTATION.md
  maxAccuracyM: 50,
  minSnapM: 25,
  maxSnapM: 60,
  maxHeadingDiffDeg: 50,
  minHeadingSpeedKmh: 10,
  confirmFixes: 3,
  maxGapMs: 30000,
  ambiguityMargin: 12, // score units: 1 per metre, 0.4 per degree
  samePlaceM: 250,
};

const gridKey = (gx, gy) => (gx + 18000) * 36001 + (gy + 9000);
const grid = v => Math.floor(v / GRID_DEG);

/** Index of one chunk (one direction, contiguous whole segments). */
class ChunkIndex {
  constructor(chunk) {
    this.chunk = chunk;
    this.direction = chunk.direction;
    this.cells = new Map();
    this.edges = [];
    this.bbox = [180, 90, -180, -90];
    chunk.segments.forEach((seg, s) => {
      let along = 0;
      for (let i = 1; i < seg.pts.length; i++) {
        const [aLon, aLat] = seg.pts[i - 1];
        const [bLon, bLat] = seg.pts[i];
        const len = haversineMeters(aLat, aLon, bLat, bLon);
        if (len > 0) this._addEdge({ s, aLon, aLat, bLon, bLat, along, len });
        along += len;
      }
    });
  }

  _addEdge(e) {
    const id = this.edges.push(e) - 1;
    const [x0, x1] = e.aLon < e.bLon ? [e.aLon, e.bLon] : [e.bLon, e.aLon];
    const [y0, y1] = e.aLat < e.bLat ? [e.aLat, e.bLat] : [e.bLat, e.aLat];
    this.bbox = [Math.min(this.bbox[0], x0), Math.min(this.bbox[1], y0), Math.max(this.bbox[2], x1), Math.max(this.bbox[3], y1)];
    for (let gx = grid(x0); gx <= grid(x1); gx++) {
      for (let gy = grid(y0); gy <= grid(y1); gy++) {
        const key = gridKey(gx, gy);
        const list = this.cells.get(key);
        if (list) list.push(id);
        else this.cells.set(key, [id]);
      }
    }
  }

  /** Every edge within radiusM of the point, with projection, bearing and chainage. */
  near(lon, lat, radiusM, out) {
    const kx = M_PER_DEG * Math.cos(lat * RAD);
    const dLon = radiusM / kx;
    const dLat = radiusM / M_PER_DEG;
    if (lon < this.bbox[0] - dLon || lon > this.bbox[2] + dLon || lat < this.bbox[1] - dLat || lat > this.bbox[3] + dLat) return;
    const seen = new Set();
    for (let gx = grid(lon - dLon); gx <= grid(lon + dLon); gx++) {
      for (let gy = grid(lat - dLat); gy <= grid(lat + dLat); gy++) {
        for (const id of this.cells.get(gridKey(gx, gy)) ?? []) {
          if (seen.has(id)) continue;
          seen.add(id);
          const e = this.edges[id];
          const ax = (e.aLon - lon) * kx;
          const ay = (e.aLat - lat) * M_PER_DEG;
          const dx = (e.bLon - e.aLon) * kx;
          const dy = (e.bLat - e.aLat) * M_PER_DEG;
          const t = Math.max(0, Math.min(1, -(ax * dx + ay * dy) / (dx * dx + dy * dy)));
          const distM = Math.hypot(ax + t * dx, ay + t * dy);
          if (distM > radiusM) continue;
          const seg = this.chunk.segments[e.s];
          out.push({
            direction: this.direction,
            seg,
            distM,
            bearingDeg: initialBearingDeg(e.aLat, e.aLon, e.bLat, e.bLon),
            chainageM: Math.min(seg.endM, seg.startM + e.along + t * e.len),
          });
        }
      }
    }
  }
}

/** Binary search of [startM, endM) in a list ordered by startM; the very last end is inclusive. */
function findInterval(list, value, start, end) {
  let lo = 0;
  let hi = list.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (value < start(list[mid])) hi = mid - 1;
    else if (value >= end(list[mid])) lo = mid + 1;
    else return list[mid];
  }
  const last = list[list.length - 1];
  return last && value === end(last) ? last : null;
}

/** Chunk cells are compact: [startM, endM, osmReferenceKmh | null]. */
export function findCell(seg, chainageM) {
  const cell = findInterval(seg.cells, chainageM, c => c[0], c => c[1]);
  return cell ? { cellId: `${seg.id}:${cell[0]}`, startM: cell[0], endM: cell[1], osmReferenceKmh: cell[2] } : null;
}

export class AtlasIndex {
  constructor({ datasetId, datasetVersion }) {
    this.datasetId = datasetId;
    this.datasetVersion = datasetVersion;
    this.chunks = new Map();
  }

  addChunk(chunk) {
    if (chunk.datasetId !== this.datasetId || chunk.datasetVersion !== this.datasetVersion) {
      throw new Error('Bloco de outra versão do atlas');
    }
    this.chunks.set(chunk.chunkId, new ChunkIndex(chunk));
  }

  removeChunk(chunkId) {
    this.chunks.delete(chunkId);
  }

  near(lon, lat, radiusM) {
    const out = [];
    for (const c of this.chunks.values()) c.near(lon, lat, radiusM, out);
    return out;
  }

  /** True when loaded segments of this direction cover [fromM, toM] without a gap. */
  isConnected(direction, fromM, toM) {
    const segs = [...this.chunks.values()].filter(c => c.direction === direction)
      .flatMap(c => c.chunk.segments)
      .filter(s => s.endM > fromM && s.startM <= toM)
      .sort((a, b) => a.startM - b.startM);
    let reached = fromM;
    for (const s of segs) {
      if (s.startM > reached + 0.01) return false;
      reached = Math.max(reached, s.endM);
    }
    return segs.length > 0 && reached >= toM;
  }
}

/** Follows one vehicle through the atlas. Confidence is earned over several coherent fixes and lost at once. */
export class AtlasTracker {
  constructor(index, options = {}) {
    this.index = index;
    this.opt = { ...MATCH_DEFAULTS, ...options };
    this.reset();
  }

  reset() {
    this.last = null; // { direction, chainageM, timestamp, lat, lon }
    this.anchor = null; // position used to derive heading from movement
    this.streak = 0;
  }

  _miss(matchStatus, reason, distanceToRoadM = null) {
    this.streak = 0;
    if (matchStatus !== 'ambiguous') this.last = null;
    return this._result(matchStatus, reason, { distanceToRoadM });
  }

  _result(matchStatus, reason, extra) {
    return {
      matchStatus, reason, datasetId: this.index.datasetId, datasetVersion: this.index.datasetVersion,
      routeRef: null, direction: null, segmentId: null, cellId: null, chainageM: null, distanceToRoadM: null, osmReferenceKmh: null,
      ...extra,
    };
  }

  /** Reported heading when moving; otherwise movement clearly larger than the GPS noise; otherwise null. */
  _heading(fix) {
    const { lat, lon, accuracy, headingDeg, speedKmh } = fix;
    const prev = this.anchor;
    const movedM = prev ? haversineMeters(prev.lat, prev.lon, lat, lon) : 0;
    const needM = Math.max(20, 1.5 * Math.max(accuracy, prev?.accuracy ?? 0));
    const derived = prev && movedM >= needM ? initialBearingDeg(prev.lat, prev.lon, lat, lon) : null;
    if (!prev || derived != null) this.anchor = { lat, lon, accuracy };
    if (Number.isFinite(headingDeg) && (speedKmh ?? 0) >= this.opt.minHeadingSpeedKmh) return headingDeg;
    return derived;
  }

  /**
   * fix: { lat, lon, accuracy, headingDeg (reported by the GPS, not derived), speedKmh, timestamp }.
   * otherRoadM: distance to a known road that is not in the atlas and fits the heading (e.g. the N5), if any.
   */
  update(fix, { otherRoadM = null } = {}) {
    const o = this.opt;
    if (!this.index.chunks.size) return this._miss('no_data', 'atlas-not-loaded');
    if (!Number.isFinite(fix.accuracy) || fix.accuracy > o.maxAccuracyM) {
      this.anchor = null;
      return this._miss('poor_gps', 'accuracy');
    }
    if (this.last && fix.timestamp - this.last.timestamp > o.maxGapMs) {
      this.reset();
    }
    const heading = this._heading(fix);
    const snapM = Math.max(o.minSnapM, Math.min(o.maxSnapM, fix.accuracy * 1.5));
    const all = this.index.near(fix.lon, fix.lat, snapM);
    if (!all.length) return this._miss('off_route', 'no-road-nearby');
    const nearestM = Math.min(...all.map(c => c.distM));

    if (heading == null && !this.last) return this._miss('ambiguous', 'no-heading', nearestM);
    const scored = [];
    for (const c of all) {
      const diff = heading == null ? 0 : angleDiffDeg(heading, c.bearingDeg);
      if (heading == null ? c.direction !== this.last.direction : diff > o.maxHeadingDiffDeg) continue;
      scored.push({ ...c, score: c.distM + diff * 0.4, coherent: this._isCoherent(c, fix) });
    }
    if (!scored.length) return this._miss('ambiguous', 'heading-mismatch', nearestM);
    scored.sort((a, b) => a.score - b.score);

    // Rivals are other places on the network, not the neighbouring edges of the same spot.
    const isRival = (a, b) => a.direction !== b.direction || Math.abs(a.chainageM - b.chainageM) > o.samePlaceM;
    let best = scored[0];
    const rivals = scored.filter(c => c.score - best.score < o.ambiguityMargin && isRival(c, best));
    if (rivals.length) {
      const coherent = [best, ...rivals].filter(c => c.coherent);
      if (!this.last || !coherent.length || coherent.some(c => isRival(c, coherent[0]))) {
        return this._miss('ambiguous', 'parallel-candidates', nearestM);
      }
      [best] = coherent;
    }
    if (otherRoadM != null && otherRoadM < best.distM + 10) return this._miss('ambiguous', 'other-road-nearby', nearestM);

    this.streak = best.coherent ? this.streak + 1 : 1;
    this.last = { direction: best.direction, chainageM: best.chainageM, timestamp: fix.timestamp, lat: fix.lat, lon: fix.lon, accuracy: fix.accuracy };
    if (this.streak < o.confirmFixes) {
      return this._result('ambiguous', 'confirming', { distanceToRoadM: best.distM });
    }
    const cell = findCell(best.seg, best.chainageM);
    if (!cell) return this._miss('no_data', 'no-cell', best.distM);
    return this._result('confident', 'matched', {
      routeRef: best.seg.ref,
      direction: best.direction,
      segmentId: best.seg.id,
      cellId: cell.cellId,
      chainageM: best.chainageM,
      distanceToRoadM: best.distM,
      osmReferenceKmh: cell.osmReferenceKmh,
    });
  }

  /** Same direction and a chainage change that matches the distance actually travelled. */
  _isCoherent(c, fix) {
    const p = this.last;
    if (!p || c.direction !== p.direction) return false;
    const movedM = haversineMeters(p.lat, p.lon, fix.lat, fix.lon);
    const noise = fix.accuracy + p.accuracy + 20;
    const delta = c.chainageM - p.chainageM;
    return delta >= -noise && delta <= movedM * 1.6 + noise;
  }
}
