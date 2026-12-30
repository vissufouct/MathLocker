/**
 * Traffic & road incident manager for Road Companion.
 * Timestamps all cached reports, clearly marks stale reports, NEVER describes stale
 * reports as live, NEVER assumes "no incidents" when offline or unconfigured,
 * and handles reconnection refresh with exponential backoff and deduplication.
 */

export function normalizeTrafficPayload(payload, sourceLabel = 'Configured feed') {
  const now = Date.now();
  let rawItems = [];

  if (Array.isArray(payload)) {
    rawItems = payload;
  } else if (Array.isArray(payload?.events)) {
    // Open511 format
    rawItems = payload.events;
  } else if (Array.isArray(payload?.features)) {
    // GeoJSON FeatureCollection
    rawItems = payload.features.map(f => ({
      ...(f.properties || {}),
      id: f.id ?? f.properties?.id,
      lat: f.geometry?.type === 'Point' ? f.geometry.coordinates[1] : f.properties?.lat,
      lon: f.geometry?.type === 'Point' ? f.geometry.coordinates[0] : f.properties?.lon,
    }));
  } else if (Array.isArray(payload?.incidents)) {
    rawItems = payload.incidents;
  } else if (Array.isArray(payload?.items)) {
    rawItems = payload.items;
  }

  const seen = new Set();
  const items = [];

  for (const r of rawItems) {
    const title = String(r.headline || r.title || r.event_type || r.description || 'Road incident').trim();
    const severity = String(r.severity || 'moderate').toLowerCase();
    const road = r.road || r.roads?.[0]?.name || r.location || null;
    const lat = r.lat ?? r.geography?.coordinates?.[1] ?? null;
    const lon = r.lon ?? r.geography?.coordinates?.[0] ?? null;
    const reportedAt = r.updated || r.reportedAt || r.created || new Date(now).toISOString();
    const id = String(r.id || `${title.toLowerCase()}|${road || ''}|${lat ?? ''}|${lon ?? ''}`);

    if (seen.has(id)) continue;
    seen.add(id);

    items.push({
      id,
      title,
      description: r.description ? String(r.description).trim() : null,
      severity,
      road,
      lat: lat != null ? Number(lat) : null,
      lon: lon != null ? Number(lon) : null,
      reportedAt,
    });
  }

  return {
    source: sourceLabel,
    fetchedAt: now,
    items,
  };
}

/**
 * Computes honest display state for traffic reports.
 * Never describes stale or offline cached data as live; never claims no incidents when offline.
 */
export function evaluateTrafficState(cacheRecord, options = {}) {
  const now = options.now ?? Date.now();
  const isOnline = options.isOnline ?? (typeof navigator !== 'undefined' ? navigator.onLine : true);
  const feedUrl = (options.feedUrl || '').trim();
  const staleMinutes = Math.max(1, Number(options.staleMinutes ?? 15));
  const staleMs = staleMinutes * 60 * 1000;
  const lastError = options.lastError || null;
  const nextRetryAt = options.nextRetryAt || null;

  if (!cacheRecord || !cacheRecord.fetchedAt) {
    if (!feedUrl) {
      return {
        status: 'unconfigured',
        isLive: false,
        isStale: false,
        badge: 'No live provider',
        summary: 'No live Mozambique traffic feed connected. Cannot report live incidents; watch road conditions.',
        items: [],
        fetchedAt: null,
        ageMinutes: null,
      };
    }
    if (!isOnline) {
      return {
        status: 'offline-none',
        isLive: false,
        isStale: true,
        badge: 'Offline · Unverified',
        summary: 'Offline with no cached traffic reports. Do not assume the road is clear.',
        items: [],
        fetchedAt: null,
        ageMinutes: null,
      };
    }
    if (lastError) {
      const retrySec = nextRetryAt ? Math.max(1, Math.ceil((nextRetryAt - now) / 1000)) : null;
      return {
        status: 'error',
        isLive: false,
        isStale: true,
        badge: 'Feed error',
        summary: `Traffic refresh failed (${lastError}).${retrySec ? ` Retrying in ${retrySec}s.` : ''} Cannot confirm road status.`,
        items: [],
        fetchedAt: null,
        ageMinutes: null,
      };
    }
    return {
      status: 'pending',
      isLive: false,
      isStale: false,
      badge: 'Checking…',
      summary: 'Awaiting first traffic feed check.',
      items: [],
      fetchedAt: null,
      ageMinutes: null,
    };
  }

  const ageMs = Math.max(0, now - cacheRecord.fetchedAt);
  const ageMinutes = Math.floor(ageMs / 60000);
  const isStale = ageMs >= staleMs;
  const count = cacheRecord.items?.length ?? 0;
  const countLabel =
    count === 0
      ? '0 incidents listed in last check'
      : `${count} reported incident${count === 1 ? '' : 's'}`;
  const timeStr = new Date(cacheRecord.fetchedAt).toLocaleTimeString([], {
    hour: '2-digit',
    minute: '2-digit',
  });

  if (!isOnline) {
    return {
      status: 'offline-cached',
      isLive: false,
      isStale: true,
      badge: `Offline · Cached (${ageMinutes}m ago)`,
      summary: `Offline — showing cached report from ${timeStr} (${countLabel}). Unverified; do not assume no new incidents.`,
      items: cacheRecord.items || [],
      fetchedAt: cacheRecord.fetchedAt,
      ageMinutes,
      source: cacheRecord.source,
    };
  }

  if (isStale || lastError) {
    const errNote = lastError ? ` Refresh error: ${lastError}.` : '';
    return {
      status: 'stale',
      isLive: false,
      isStale: true,
      badge: `Stale (${ageMinutes}m ago)`,
      summary: `Cached report from ${timeStr} is stale (${countLabel}).${errNote} Not live.`,
      items: cacheRecord.items || [],
      fetchedAt: cacheRecord.fetchedAt,
      ageMinutes,
      source: cacheRecord.source,
    };
  }

  return {
    status: 'live',
    isLive: true,
    isStale: false,
    badge: `Checked ${timeStr}`,
    summary: `Live feed checked at ${timeStr} (${ageMinutes}m ago): ${countLabel}.`,
    items: cacheRecord.items || [],
    fetchedAt: cacheRecord.fetchedAt,
    ageMinutes,
    source: cacheRecord.source,
  };
}

function defaultIsOnline() {
  return typeof navigator !== 'undefined' && typeof navigator.onLine === 'boolean'
    ? navigator.onLine
    : true;
}

export class TrafficManager {
  constructor(options = {}) {
    this.storage = options.storage || null;
    this.fetchImpl = options.fetchImpl || (typeof fetch !== 'undefined' ? fetch.bind(globalThis) : null);
    this.feedUrl = options.feedUrl || '';
    this.staleMinutes = options.staleMinutes ?? 15;
    this.onUpdate = options.onUpdate || null;
    this.onNewIncidents = options.onNewIncidents || null;

    this.cacheRecord = null;
    this.inFlight = null;
    this.retryAttempt = 0;
    this.retryTimer = null;
    this.nextRetryAt = null;
    this.lastError = null;
    this.announcedIds = new Set();
  }

  async init() {
    if (this.storage) {
      this.cacheRecord = await this.storage.getTrafficCache();
      if (this.cacheRecord?.items) {
        for (const item of this.cacheRecord.items) {
          this.announcedIds.add(item.id);
        }
      }
    }
    this._emit();
  }

  configure({ feedUrl, staleMinutes }) {
    if (feedUrl !== undefined) {
      this.feedUrl = (feedUrl || '').trim();
      this.retryAttempt = 0;
      this.lastError = null;
      this._clearRetry();
    }
    if (staleMinutes !== undefined) {
      this.staleMinutes = Math.max(1, Number(staleMinutes));
    }
    this._emit();
  }

  getState(now = Date.now(), isOnline = defaultIsOnline()) {
    return evaluateTrafficState(this.cacheRecord, {
      now,
      isOnline,
      feedUrl: this.feedUrl,
      staleMinutes: this.staleMinutes,
      lastError: this.lastError,
      nextRetryAt: this.nextRetryAt,
    });
  }

  /**
   * Injects a cached/simulated traffic report (used by acceptance tests & simulation).
   */
  async setManualReport(payload, sourceLabel = 'Simulated Traffic Feed', fetchedAtOverride = null) {
    const normalized = normalizeTrafficPayload(payload, sourceLabel);
    if (fetchedAtOverride != null) {
      normalized.fetchedAt = fetchedAtOverride;
    }
    this.cacheRecord = normalized;
    this.lastError = null;
    this.retryAttempt = 0;
    this._clearRetry();

    if (this.storage) {
      await this.storage.saveTrafficCache(normalized);
    }

    const freshItems = normalized.items.filter(i => !this.announcedIds.has(i.id));
    for (const i of freshItems) this.announcedIds.add(i.id);
    if (freshItems.length && this.onNewIncidents) {
      this.onNewIncidents(freshItems, this.getState());
    }
    this._emit();
    return this.getState();
  }

  async refresh(isOnline = defaultIsOnline()) {
    if (!this.feedUrl) {
      this._emit(isOnline);
      return this.getState(Date.now(), isOnline);
    }
    if (!isOnline) {
      this._clearRetry();
      this._emit(false);
      return this.getState(Date.now(), false);
    }
    // Deduplicate concurrent refresh requests
    if (this.inFlight) return this.inFlight;

    this.inFlight = (async () => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 10000);
      try {
        const res = await this.fetchImpl(this.feedUrl, {
          headers: { Accept: 'application/json' },
          signal: controller.signal,
        });

        if (!res.ok) {
          throw new Error(`HTTP ${res.status}`);
        }
        const json = await res.json();
        const normalized = normalizeTrafficPayload(json, new URL(this.feedUrl).hostname);
        this.cacheRecord = normalized;
        this.lastError = null;
        this.retryAttempt = 0;
        this._clearRetry();

        if (this.storage) {
          await this.storage.saveTrafficCache(normalized);
        }

        const freshItems = normalized.items.filter(i => !this.announcedIds.has(i.id));
        for (const i of freshItems) this.announcedIds.add(i.id);
        if (freshItems.length && this.onNewIncidents) {
          this.onNewIncidents(freshItems, this.getState(Date.now(), isOnline));
        }
      } catch (err) {
        this.lastError = err.name === 'AbortError' ? 'timeout' : err.message || 'network error';
        this._scheduleBackoffRetry();
      } finally {
        clearTimeout(timer);
        this.inFlight = null;
        this._emit(isOnline);
      }
      return this.getState(Date.now(), isOnline);
    })();

    return this.inFlight;
  }

  _scheduleBackoffRetry() {
    this._clearRetry();
    this.retryAttempt = Math.min(this.retryAttempt + 1, 6);
    // Exponential backoff: 5s, 10s, 20s, 40s, 80s, 160s
    const delayMs = Math.min(300000, 5000 * (2 ** (this.retryAttempt - 1)));
    this.nextRetryAt = Date.now() + delayMs;
    this.retryTimer = setTimeout(() => {
      this.nextRetryAt = null;
      this.refresh();
    }, delayMs);
  }

  _clearRetry() {
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    this.nextRetryAt = null;
  }

  _emit(isOnline = defaultIsOnline()) {
    if (this.onUpdate) {
      this.onUpdate(this.getState(Date.now(), isOnline));
    }
  }

  destroy() {
    this._clearRetry();
  }
}
