/**
 * IndexedDB persistence layer for Road Companion.
 * Stores corridor datasets (with source/date/coverage/version metadata),
 * on-device GPS trip history, cached traffic reports, alert log, and settings.
 * Handles storage limits, persistent storage requests, and QuotaExceededError gracefully.
 */

const DB_NAME = 'road-companion-db';
const DB_VERSION = 2; // 2: adds the road atlas stores; existing stores are untouched

function reqToPromise(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error('IndexedDB request failed'));
  });
}

function txDone(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error || new Error('IndexedDB transaction failed'));
    tx.onabort = () => reject(tx.error || new Error('IndexedDB transaction aborted'));
  });
}

export function isQuotaError(err) {
  if (!err) return false;
  const name = err.name || '';
  const msg = String(err.message || '');
  return (
    name === 'QuotaExceededError' ||
    name === 'NS_ERROR_DOM_QUOTA_REACHED' ||
    msg.toLowerCase().includes('quota')
  );
}

export class CompanionStorage {
  constructor() {
    this.db = null;
  }

  async open() {
    if (this.db) return this.db;
    if (typeof indexedDB === 'undefined') {
      throw new Error('IndexedDB não suportado neste navegador');
    }

    this.db = await new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains('corridorPacks')) {
          db.createObjectStore('corridorPacks', { keyPath: 'id' });
        }
        if (!db.objectStoreNames.contains('gpsFixes')) {
          const store = db.createObjectStore('gpsFixes', {
            keyPath: 'id',
            autoIncrement: true,
          });
          store.createIndex('byTripId', 'tripId', { unique: false });
          store.createIndex('byTimestamp', 'timestamp', { unique: false });
        }
        if (!db.objectStoreNames.contains('trips')) {
          db.createObjectStore('trips', { keyPath: 'id' });
        }
        if (!db.objectStoreNames.contains('trafficCache')) {
          db.createObjectStore('trafficCache', { keyPath: 'id' });
        }
        if (!db.objectStoreNames.contains('alertLog')) {
          db.createObjectStore('alertLog', { keyPath: 'id' });
        }
        if (!db.objectStoreNames.contains('kv')) {
          db.createObjectStore('kv', { keyPath: 'key' });
        }
        if (!db.objectStoreNames.contains('atlasChunks')) {
          db.createObjectStore('atlasChunks', { keyPath: ['versionKey', 'chunkId'] });
        }
      };
      req.onsuccess = () => {
        // Let a newer version of the app, opened in another tab, upgrade the database
        req.result.onversionchange = () => {
          req.result.close();
          this.db = null;
        };
        resolve(req.result);
      };
      req.onblocked = () => reject(new Error('Feche os outros separadores do Road Companion e recarregue'));
      req.onerror = () => reject(req.error || new Error('Failed to open IndexedDB'));
    });

    return this.db;
  }

  async getKV(key, fallback = null) {
    const db = await this.open();
    const tx = db.transaction('kv', 'readonly');
    const row = await reqToPromise(tx.objectStore('kv').get(key));
    return row ? row.value : fallback;
  }

  async setKV(key, value) {
    const db = await this.open();
    const tx = db.transaction('kv', 'readwrite');
    tx.objectStore('kv').put({ key, value, updatedAt: Date.now() });
    await txDone(tx);
  }

  async deleteKV(key) {
    const db = await this.open();
    const tx = db.transaction('kv', 'readwrite');
    tx.objectStore('kv').delete(key);
    await txDone(tx);
  }

  // --- Corridor packs ---
  async listCorridorPacks() {
    const db = await this.open();
    const tx = db.transaction('corridorPacks', 'readonly');
    const packs = await reqToPromise(tx.objectStore('corridorPacks').getAll());
    return packs.sort((a, b) => (b.downloadedAt || '').localeCompare(a.downloadedAt || ''));
  }

  async getCorridorPack(id) {
    const db = await this.open();
    const tx = db.transaction('corridorPacks', 'readonly');
    return reqToPromise(tx.objectStore('corridorPacks').get(id));
  }

  async saveCorridorPack(pack, storageLimitMb = 50) {
    const serialized = JSON.stringify(pack);
    const sizeBytes = new Blob([serialized]).size;

    const existingPacks = await this.listCorridorPacks();
    const otherBytes = existingPacks
      .filter(p => p.id !== pack.id)
      .reduce((sum, p) => sum + (p.sizeBytes || 0), 0);

    const limitBytes = Math.max(5, Number(storageLimitMb || 50)) * 1024 * 1024;
    if (otherBytes + sizeBytes > limitBytes) {
      const err = new Error(
        `Limite de ${storageLimitMb} MB atingido. Elimine um corredor ou aumente o limite.`
      );
      err.name = 'QuotaExceededError';
      err.code = 'APP_STORAGE_LIMIT';
      throw err;
    }

    const record = {
      ...pack,
      sizeBytes,
      savedAt: new Date().toISOString(),
    };

    const db = await this.open();
    const tx = db.transaction('corridorPacks', 'readwrite');
    tx.objectStore('corridorPacks').put(record);
    await txDone(tx);
    return record;
  }

  async deleteCorridorPack(id) {
    const db = await this.open();
    const tx = db.transaction('corridorPacks', 'readwrite');
    tx.objectStore('corridorPacks').delete(id);
    await txDone(tx);
  }

  // --- Road atlas (chunks + the active version, kept in kv) ---
  async getActiveAtlas() {
    return this.getKV('atlasActive', null);
  }

  async setActiveAtlas(active) {
    return this.setKV('atlasActive', active);
  }

  async getAtlasChunk(versionKey, chunkId) {
    const db = await this.open();
    const row = await reqToPromise(db.transaction('atlasChunks', 'readonly').objectStore('atlasChunks').get([versionKey, chunkId]));
    return row?.data ?? null;
  }

  async getAtlasChunkHash(versionKey, chunkId) {
    const db = await this.open();
    const row = await reqToPromise(db.transaction('atlasChunks', 'readonly').objectStore('atlasChunks').get([versionKey, chunkId]));
    return row?.sha256 ?? null;
  }

  async saveAtlasChunk(versionKey, chunkId, sha256, data) {
    const db = await this.open();
    const tx = db.transaction('atlasChunks', 'readwrite');
    tx.objectStore('atlasChunks').put({ versionKey, chunkId, sha256, data });
    await txDone(tx);
  }

  /** Refuses a download that would not fit the user's limit, counting stored corridors. */
  async assertAtlasFits(bytes, storageLimitMb = 50) {
    const packs = await this.listCorridorPacks();
    const used = packs.reduce((sum, p) => sum + (p.sizeBytes || 0), 0);
    if (used + bytes > Math.max(5, Number(storageLimitMb || 50)) * 1024 * 1024) {
      const err = new Error(`O atlas não cabe no limite de ${storageLimitMb} MB. Aumente o limite ou elimine um corredor.`);
      err.name = 'QuotaExceededError';
      err.code = 'APP_STORAGE_LIMIT';
      throw err;
    }
  }

  async deleteOtherAtlasChunks(keepVersionKey) {
    const db = await this.open();
    const tx = db.transaction('atlasChunks', 'readwrite');
    const store = tx.objectStore('atlasChunks');
    for (const key of await reqToPromise(store.getAllKeys())) {
      if (key[0] !== keepVersionKey) store.delete(key);
    }
    await txDone(tx);
  }

  async clearAtlas() {
    const db = await this.open();
    const tx = db.transaction(['atlasChunks', 'kv'], 'readwrite');
    tx.objectStore('kv').delete('atlasActive');
    tx.objectStore('atlasChunks').clear();
    await txDone(tx);
  }

  // --- GPS fixes & trips ---
  async addGpsFix(fix, maxStoredFixes = 15000) {
    const db = await this.open();
    const tx = db.transaction('gpsFixes', 'readwrite');
    const store = tx.objectStore('gpsFixes');
    store.add(fix);

    // Prune oldest fixes if above cap
    const count = await reqToPromise(store.count());
    if (count > maxStoredFixes) {
      const excess = count - maxStoredFixes;
      let removed = 0;
      await new Promise((resolve, reject) => {
        const cursorReq = store.openCursor();
        cursorReq.onsuccess = () => {
          const cursor = cursorReq.result;
          if (cursor && removed < excess) {
            cursor.delete();
            removed++;
            cursor.continue();
          } else {
            resolve();
          }
        };
        cursorReq.onerror = () => reject(cursorReq.error);
      });
    }

    await txDone(tx);
  }

  async getGpsFixCount() {
    const db = await this.open();
    const tx = db.transaction('gpsFixes', 'readonly');
    return reqToPromise(tx.objectStore('gpsFixes').count());
  }

  async getAllGpsFixes() {
    const db = await this.open();
    const tx = db.transaction('gpsFixes', 'readonly');
    return reqToPromise(tx.objectStore('gpsFixes').getAll());
  }

  async saveTrip(trip) {
    const db = await this.open();
    const tx = db.transaction('trips', 'readwrite');
    tx.objectStore('trips').put(trip);
    await txDone(tx);
  }

  async listTrips() {
    const db = await this.open();
    const tx = db.transaction('trips', 'readonly');
    const trips = await reqToPromise(tx.objectStore('trips').getAll());
    return trips.sort((a, b) => (b.startedAt || 0) - (a.startedAt || 0));
  }

  async clearGpsHistory() {
    const db = await this.open();
    const tx = db.transaction(['gpsFixes', 'trips'], 'readwrite');
    tx.objectStore('gpsFixes').clear();
    tx.objectStore('trips').clear();
    await txDone(tx);
  }

  // --- Traffic cache ---
  async getTrafficCache() {
    const db = await this.open();
    const tx = db.transaction('trafficCache', 'readonly');
    return reqToPromise(tx.objectStore('trafficCache').get('latest'));
  }

  async saveTrafficCache(record) {
    const db = await this.open();
    const tx = db.transaction('trafficCache', 'readwrite');
    tx.objectStore('trafficCache').put({ id: 'latest', ...record });
    await txDone(tx);
  }

  async clearTrafficCache() {
    const db = await this.open();
    const tx = db.transaction('trafficCache', 'readwrite');
    tx.objectStore('trafficCache').delete('latest');
    await txDone(tx);
  }

  // --- Alert log ---
  async addAlert(alert, maxAlerts = 120) {
    const db = await this.open();
    const tx = db.transaction('alertLog', 'readwrite');
    const store = tx.objectStore('alertLog');
    store.put(alert);
    const all = await reqToPromise(store.getAll());
    if (all.length > maxAlerts) {
      all.sort((a, b) => (a.timestamp || 0) - (b.timestamp || 0));
      const toDelete = all.slice(0, all.length - maxAlerts);
      for (const item of toDelete) {
        store.delete(item.id);
      }
    }
    await txDone(tx);
  }

  async listAlerts(limit = 40) {
    const db = await this.open();
    const tx = db.transaction('alertLog', 'readonly');
    const all = await reqToPromise(tx.objectStore('alertLog').getAll());
    all.sort((a, b) => (b.timestamp || 0) - (a.timestamp || 0));
    return all.slice(0, limit);
  }

  async clearAlerts() {
    const db = await this.open();
    const tx = db.transaction('alertLog', 'readwrite');
    tx.objectStore('alertLog').clear();
    await txDone(tx);
  }

  // --- Browser Storage API ---
  async getStorageStatus() {
    let usageBytes = null;
    let quotaBytes = null;
    let persisted = null;
    const persistSupported = Boolean(navigator.storage && navigator.storage.persist);

    if (navigator.storage?.estimate) {
      try {
        const est = await navigator.storage.estimate();
        usageBytes = est.usage ?? null;
        quotaBytes = est.quota ?? null;
      } catch {
        // Ignore estimate errors
      }
    }
    if (navigator.storage?.persisted) {
      try {
        persisted = await navigator.storage.persisted();
      } catch {
        // Ignore
      }
    }

    const packs = await this.listCorridorPacks();
    const packsBytes = packs.reduce((sum, p) => sum + (p.sizeBytes || 0), 0);

    return {
      usageBytes,
      quotaBytes,
      persisted,
      persistSupported,
      packsCount: packs.length,
      packsBytes,
    };
  }

  async requestPersistentStorage() {
    if (!navigator.storage?.persist) {
      return { supported: false, granted: false };
    }
    try {
      const granted = await navigator.storage.persist();
      return { supported: true, granted };
    } catch {
      return { supported: true, granted: false };
    }
  }
}

export function buildGpxExport(fixes, tripTitle = 'Road Companion Trip') {
  const esc = s => String(s).replace(/[<>&'"]/g, c => ({
    '<': '&lt;',
    '>': '&gt;',
    '&': '&amp;',
    "'": '&apos;',
    '"': '&quot;',
  }[c]));

  const pts = fixes
    .map(f => {
      const iso = new Date(f.timestamp).toISOString();
      const speedComment = f.speedKmh != null ? `<desc>${f.speedKmh} km/h (±${Math.round(f.accuracy ?? 0)}m)</desc>` : '';
      return `      <trkpt lat="${Number(f.lat).toFixed(6)}" lon="${Number(f.lon).toFixed(6)}"><time>${iso}</time>${speedComment}</trkpt>`;
    })
    .join('\n');

  return `<?xml version="1.0" encoding="UTF-8"?>
<gpx version="1.1" creator="Road Companion PWA" xmlns="http://www.topografix.com/GPX/1/1">
  <metadata><name>${esc(tripTitle)}</name><time>${new Date().toISOString()}</time></metadata>
  <trk>
    <name>${esc(tripTitle)}</name>
    <trkseg>
${pts}
    </trkseg>
  </trk>
</gpx>
`;
}
