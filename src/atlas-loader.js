/**
 * Downloads, verifies and stores the road atlas for offline use, and keeps nearby chunks in memory.
 * A version only becomes active when every chunk of the chosen region is stored and matches its SHA-256;
 * until then the previous version keeps working.
 */

import { AtlasIndex } from './atlas-index.js';

const SUPPORTED_SCHEMA = 1;
const LOAD_MARGIN_DEG = 0.08; // ~9 km: the next chunk is ready before it is needed
const DROP_MARGIN_DEG = 0.4;

export async function sha256Hex(buffer) {
  const digest = await crypto.subtle.digest('SHA-256', buffer);
  return [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, '0')).join('');
}

const versionKey = m => `${m.datasetId}@${m.datasetVersion}:${m.source?.sha256 ?? ''}`;
const inBox = ([x0, y0, x1, y1], lon, lat, m) => lon >= x0 - m && lon <= x1 + m && lat >= y0 - m && lat <= y1 + m;

export function checkManifest(m) {
  const ok = m && m.schemaVersion === SUPPORTED_SCHEMA && typeof m.datasetId === 'string' && typeof m.datasetVersion === 'string'
    && Array.isArray(m.chunks) && m.chunks.length > 0
    && m.chunks.every(c => /^[\w-]+$/.test(c.chunkId) && /^[\w-]+\.json$/.test(c.file) && /^[0-9a-f]{64}$/.test(c.sha256)
      && Number.isInteger(c.bytes) && Array.isArray(c.bbox) && c.bbox.length === 4 && c.bbox.every(Number.isFinite))
    && Array.isArray(m.regions) && m.regions.every(r => Array.isArray(r.chunkIds) && r.chunkIds.every(id => m.chunks.some(c => c.chunkId === id)));
  if (!ok) throw new Error('Manifesto do atlas inválido');
  return m;
}

export class AtlasManager {
  /** store: atlas methods of CompanionStorage. */
  constructor({ store, baseUrl = './data/atlas-v4/', fetchImpl = (...a) => fetch(...a), onChange = null }) {
    this.store = store;
    this.baseUrl = baseUrl;
    this.fetchImpl = fetchImpl;
    this.onChange = onChange;
    this.active = null; // { key, manifest, regionId, chunkIds }
    this.index = null;
    this.error = null;
    this.loading = null;
    this.broken = new Set();
  }

  status() {
    const a = this.active;
    return {
      installed: Boolean(a),
      version: a?.manifest.datasetVersion ?? null,
      regionId: a?.regionId ?? null,
      regionName: a?.manifest.regions.find(r => r.id === a.regionId)?.namePt ?? null,
      storedChunks: a?.chunkIds.length ?? 0,
      totalChunks: a?.manifest.chunks.length ?? 0,
      complete: Boolean(a) && a.chunkIds.length === a.manifest.chunks.length,
      bytes: a ? a.manifest.chunks.filter(c => a.chunkIds.includes(c.chunkId)).reduce((n, c) => n + c.bytes, 0) : 0,
      sourceSha256: a?.manifest.source?.sha256 ?? null,
      verifiedSigns: a?.manifest.verifiedSigns ?? 0,
      damagedChunks: this.broken.size,
      error: this.error,
    };
  }

  /** Restores the installed version from the device. No network. */
  async init() {
    try {
      const active = await this.store.getActiveAtlas();
      if (active) this._activate({ ...active, manifest: checkManifest(active.manifest) });
    } catch (err) {
      this.error = err.message;
    }
    return this.status();
  }

  _activate(active) {
    this.active = active;
    this.index = new AtlasIndex(active.manifest);
    this.broken.clear();
    this.error = null;
    this.onChange?.(this.index);
  }

  async fetchManifest(signal) {
    const res = await this.fetchImpl(`${this.baseUrl}manifest.json`, { signal, cache: 'no-cache' });
    if (res.status === 404) throw new Error('O Atlas V4 ainda não foi publicado');
    if (!res.ok) throw new Error(`Manifesto do atlas: HTTP ${res.status}`);
    return checkManifest(await res.json());
  }

  /** Resumable: chunks already stored with the right hash are not downloaded again. */
  async install(regionId, { signal, limitMb = 50, onProgress } = {}) {
    const manifest = await this.fetchManifest(signal);
    const region = manifest.regions.find(r => r.id === regionId);
    if (!region) throw new Error('Região desconhecida no atlas');
    const key = versionKey(manifest);
    // Adding a region to the installed version keeps what is already there
    const keep = this.active?.key === key ? this.active.chunkIds : [];
    const wanted = manifest.chunks.filter(c => region.chunkIds.includes(c.chunkId) || keep.includes(c.chunkId));
    const totalBytes = wanted.reduce((n, c) => n + c.bytes, 0);
    await this.store.assertAtlasFits(totalBytes, limitMb);

    let done = 0;
    for (const c of wanted) {
      signal?.throwIfAborted();
      if (await this.store.getAtlasChunkHash(key, c.chunkId) !== c.sha256) {
        const res = await this.fetchImpl(this.baseUrl + c.file, { signal, cache: 'no-cache' });
        if (!res.ok) throw new Error(`Bloco ${c.chunkId}: HTTP ${res.status}`);
        const buffer = await res.arrayBuffer();
        if (buffer.byteLength !== c.bytes || await sha256Hex(buffer) !== c.sha256) throw new Error(`Bloco ${c.chunkId} corrompido`);
        await this.store.saveAtlasChunk(key, c.chunkId, c.sha256, buffer);
      }
      done += c.bytes;
      onProgress?.({ doneBytes: done, totalBytes, percent: Math.round((done / totalBytes) * 100) });
    }
    const active = {
      key, manifest, chunkIds: wanted.map(c => c.chunkId),
      regionId: wanted.length === manifest.chunks.length ? 'n1' : regionId,
    };
    await this.store.setActiveAtlas(active); // the switch: a single transaction
    this._activate(active);
    await this.store.deleteOtherAtlasChunks(key).catch(() => {}); // leftovers only cost space
    return this.status();
  }

  async remove() {
    await this.store.clearAtlas();
    this.active = null;
    this.index = null;
    this.error = null;
    this.broken.clear();
    this.onChange?.(null);
  }

  /**
   * Keeps in memory only the stored chunks around a position, and only for the direction of travel once it
   * is known (null: both, needed to find out). Cheap to call on every fix.
   */
  ensureAround(lat, lon, direction = null) {
    if (!this.index || this.loading) return this.loading ?? Promise.resolve();
    const { index, active } = this;
    const wanted = c => direction == null || c.direction === direction;
    const usable = active.manifest.chunks.filter(c => active.chunkIds.includes(c.chunkId) && !this.broken.has(c.chunkId));
    for (const c of usable) {
      if (index.chunks.has(c.chunkId) && (!wanted(c) || !inBox(c.bbox, lon, lat, DROP_MARGIN_DEG))) index.removeChunk(c.chunkId);
    }
    const missing = usable.filter(c => wanted(c) && !index.chunks.has(c.chunkId) && inBox(c.bbox, lon, lat, LOAD_MARGIN_DEG));
    if (!missing.length) return Promise.resolve();
    this.loading = (async () => {
      for (const c of missing) {
        try {
          const buffer = await this.store.getAtlasChunk(active.key, c.chunkId);
          if (!buffer || await sha256Hex(buffer) !== c.sha256) throw new Error('hash');
          index.addChunk(JSON.parse(new TextDecoder().decode(buffer)));
        } catch {
          // Missing or damaged on the device: leave it out, so that stretch has no data instead of wrong data
          this.broken.add(c.chunkId);
          this.error = `Bloco ${c.chunkId} danificado: volte a descarregar o atlas`;
        }
      }
    })().finally(() => { this.loading = null; });
    return this.loading;
  }
}
