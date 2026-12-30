/**
 * Traffic & road incident manager for Road Companion.
 * Supports:
 *  - TomTom Traffic Incidents v5 + Traffic Flow v4 (covers Mozambique MZ/MOZ, 2,500 free req/day, CORS *)
 *  - HERE Traffic API v7 Incidents + Flow (5,000 free req/month)
 *  - Custom Open511 / GeoJSON / JSON incident feed URLs
 *
 * Projects incidents onto the active route to filter & rank incidents AHEAD of the driver.
 * Timestamps all cached reports, clearly marks stale reports, NEVER describes stale reports
 * as live, NEVER assumes "no incidents" when offline or unconfigured, and handles
 * reconnection refresh with exponential backoff and deduplication.
 */

import { locateIncidentsAhead, computeTrafficQueryWindow } from './geo.js';

const TOMTOM_CATEGORIES_EN = {
  0: 'Road incident',
  1: 'Accident',
  2: 'Fog',
  3: 'Dangerous conditions',
  4: 'Heavy rain',
  5: 'Ice',
  6: 'Traffic jam',
  7: 'Lane closed',
  8: 'Road closed',
  9: 'Road works',
  10: 'High winds',
  11: 'Flooding',
  14: 'Broken down vehicle',
};

const TOMTOM_CATEGORIES_PT = {
  0: 'Incidente na estrada',
  1: 'Acidente',
  2: 'Nevoeiro',
  3: 'Condições perigosas',
  4: 'Chuva forte',
  5: 'Gelo',
  6: 'Engarrafamento',
  7: 'Faixa cortada',
  8: 'Estrada cortada',
  9: 'Obras na estrada',
  10: 'Vento forte',
  11: 'Inundação',
  14: 'Veículo avariado',
};

const TOMTOM_SEVERITY = {
  0: 'unknown',
  1: 'minor',
  2: 'moderate',
  3: 'major',
  4: 'critical', // road closure / undefined delay
};

function defaultIsOnline() {
  return typeof navigator !== 'undefined' && typeof navigator.onLine === 'boolean'
    ? navigator.onLine
    : true;
}

function geometryAnchor(geom) {
  if (!geom || !geom.coordinates) return { lat: null, lon: null };
  if (geom.type === 'Point' && Array.isArray(geom.coordinates) && geom.coordinates.length >= 2) {
    return { lon: Number(geom.coordinates[0]), lat: Number(geom.coordinates[1]) };
  }
  if (geom.type === 'LineString' && Array.isArray(geom.coordinates) && geom.coordinates.length > 0) {
    // Use start of incident geometry (closest entry edge)
    const pt = geom.coordinates[0];
    if (Array.isArray(pt) && pt.length >= 2) {
      return { lon: Number(pt[0]), lat: Number(pt[1]) };
    }
  }
  return { lat: null, lon: null };
}

/**
 * Normalizes TomTom Traffic Incident Details v5 JSON response.
 */
export function normalizeTomTomIncidents(payload, flowData = null, probeAheadKm = 0, isPt = true) {
  const now = Date.now();
  const seen = new Set();
  const items = [];
  const categories = isPt ? TOMTOM_CATEGORIES_PT : TOMTOM_CATEGORIES_EN;

  for (const inc of payload?.incidents || []) {
    const p = inc.properties || {};
    const { lat, lon } = geometryAnchor(inc.geometry);
    const catLabel = categories[p.iconCategory] || categories[0];
    const eventDesc = p.events?.[0]?.description?.trim();
    const road = Array.isArray(p.roadNumbers) && p.roadNumbers.length ? p.roadNumbers.join('/') : null;
    const span = p.from && p.to ? `${p.from} → ${p.to}` : p.from || p.to || null;
    const delayMin = p.delay && p.delay > 30 ? Math.round(p.delay / 60) : null;

    let title = eventDesc && eventDesc.toLowerCase() !== catLabel.toLowerCase()
      ? `${catLabel}: ${eventDesc}`
      : catLabel;
    if (span) title += ` (${span})`;

    const id = String(p.id || `tt-${p.iconCategory}-${lat ?? 0}-${lon ?? 0}`);
    if (seen.has(id)) continue;
    seen.add(id);

    items.push({
      id,
      title,
      category: catLabel,
      severity: TOMTOM_SEVERITY[p.magnitudeOfDelay] || 'moderate',
      road,
      from: p.from || null,
      to: p.to || null,
      delayMinutes: delayMin,
      lengthMeters: p.length ? Math.round(p.length) : null,
      lat,
      lon,
      reportedAt: p.lastReportTime || p.startTime || new Date(now).toISOString(),
    });
  }

  let flowSummary = null;
  const fsd = flowData?.flowSegmentData;
  if (fsd && Number.isFinite(fsd.currentSpeed) && Number.isFinite(fsd.freeFlowSpeed)) {
    const ratio = fsd.freeFlowSpeed > 0 ? fsd.currentSpeed / fsd.freeFlowSpeed : 1;
    const congested = Boolean(fsd.roadClosure) || (fsd.confidence >= 0.45 && fsd.freeFlowSpeed >= 25 && ratio <= 0.68);
    flowSummary = {
      provider: 'TomTom Flow',
      currentSpeedKmh: Math.round(fsd.currentSpeed),
      freeFlowSpeedKmh: Math.round(fsd.freeFlowSpeed),
      confidence: Number((fsd.confidence ?? 0).toFixed(2)),
      roadClosure: Boolean(fsd.roadClosure),
      congested,
      probeAheadKm,
      delaySeconds: Math.max(0, Math.round((fsd.currentTravelTime ?? 0) - (fsd.freeFlowTravelTime ?? 0))),
    };
  }

  return {
    source: 'TomTom',
    fetchedAt: now,
    items,
    flow: flowSummary,
  };
}

/**
 * Normalizes HERE Traffic API v7 incidents + flow JSON responses.
 */
export function normalizeHereTraffic(incidentsPayload, flowPayload = null, probeAheadKm = 0, isPt = true) {
  const now = Date.now();
  const seen = new Set();
  const items = [];

  for (const r of incidentsPayload?.results || []) {
    const d = r.incidentDetails || {};
    const pt = r.location?.shape?.links?.[0]?.points?.[0] || null;
    const lat = pt?.lat != null ? Number(pt.lat) : null;
    const lon = pt?.lng != null ? Number(pt.lng) : null;
    const desc = d.description?.value || d.summary?.value || d.type || (isPt ? 'Incidente de trânsito' : 'Traffic incident');
    const road = r.location?.description?.value || null;
    const id = String(d.id || `here-${desc.toLowerCase()}-${lat ?? 0}-${lon ?? 0}`);
    if (seen.has(id)) continue;
    seen.add(id);

    items.push({
      id,
      title: d.roadClosed ? `${isPt ? 'Estrada cortada' : 'Road closed'}: ${desc}` : desc,
      category: d.type || 'Incident',
      severity: d.roadClosed ? 'critical' : String(d.criticality || 'moderate').toLowerCase(),
      road,
      delayMinutes: null,
      lengthMeters: r.location?.length ? Math.round(r.location.length) : null,
      lat,
      lon,
      reportedAt: d.startTime || incidentsPayload.sourceUpdated || new Date(now).toISOString(),
    });
  }

  let flowSummary = null;
  const flowResults = flowPayload?.results || [];
  if (flowResults.length > 0) {
    // Pick highest jamFactor segment with valid confidence
    let worst = null;
    for (const seg of flowResults) {
      const cf = seg.currentFlow;
      if (!cf || !Number.isFinite(cf.speed)) continue;
      if (!worst || (cf.jamFactor ?? 0) > (worst.currentFlow?.jamFactor ?? 0)) {
        worst = seg;
      }
    }
    if (worst?.currentFlow) {
      const cf = worst.currentFlow;
      // HERE returns speeds in m/s
      const curKmh = Math.round(cf.speed * 3.6);
      const freeKmh = Number.isFinite(cf.freeFlow) ? Math.round(cf.freeFlow * 3.6) : curKmh;
      const jamFactor = Number((cf.jamFactor ?? 0).toFixed(1));
      flowSummary = {
        provider: 'HERE Traffic Flow',
        currentSpeedKmh: curKmh,
        freeFlowSpeedKmh: freeKmh,
        jamFactor,
        confidence: Number((cf.confidence ?? 0).toFixed(2)),
        roadClosure: cf.traversability === 'closed' || jamFactor >= 10,
        congested: jamFactor >= 4.5 && (cf.confidence ?? 0) >= 0.45,
        probeAheadKm,
      };
    }
  }

  return {
    source: 'HERE',
    fetchedAt: now,
    items,
    flow: flowSummary,
  };
}

/**
 * Normalizes Open511, GeoJSON FeatureCollection, or generic JSON incident feeds.
 */
export function normalizeTrafficPayload(payload, sourceLabel = 'Configured feed') {
  const now = Date.now();
  if (Array.isArray(payload?.incidents) && payload.incidents[0]?.type === 'Feature') {
    return normalizeTomTomIncidents(payload);
  }
  if (Array.isArray(payload?.results) && payload.results[0]?.incidentDetails) {
    return normalizeHereTraffic(payload);
  }

  let rawItems = [];
  if (Array.isArray(payload)) {
    rawItems = payload;
  } else if (Array.isArray(payload?.events)) {
    rawItems = payload.events;
  } else if (Array.isArray(payload?.features)) {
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
    const title = String(r.headline || r.title || r.event_type || r.description || 'Incidente na estrada').trim();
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
      category: r.category || 'Incident',
      description: r.description ? String(r.description).trim() : null,
      severity,
      road,
      delayMinutes: r.delayMinutes ?? null,
      lat: lat != null ? Number(lat) : null,
      lon: lon != null ? Number(lon) : null,
      reportedAt,
    });
  }

  return {
    source: sourceLabel,
    fetchedAt: now,
    items,
    flow: payload?.flow || null,
  };
}

/**
 * Computes honest display state for traffic reports.
 * Never describes stale or offline cached data as live; never claims no incidents when offline.
 */
export function evaluateTrafficState(cacheRecord, options = {}) {
  const now = options.now ?? Date.now();
  const isOnline = options.isOnline ?? defaultIsOnline();
  const provider = options.provider || (options.feedUrl ? 'custom' : 'none');
  const isConfigured =
    (provider === 'tomtom' && Boolean((options.apiKey || '').trim())) ||
    (provider === 'here' && Boolean((options.apiKey || '').trim())) ||
    (provider === 'custom' && Boolean((options.feedUrl || '').trim()));

  const staleMinutes = Math.max(1, Number(options.staleMinutes ?? 15));
  const staleMs = staleMinutes * 60 * 1000;
  const lastError = options.lastError || null;
  const nextRetryAt = options.nextRetryAt || null;

  const locatedItems = options.locatedItems ?? cacheRecord?.items ?? [];
  const totalCachedCount = cacheRecord?.items?.length ?? 0;

  if (!cacheRecord || !cacheRecord.fetchedAt) {
    if (!isConfigured) {
      return {
        status: 'unconfigured',
        isLive: false,
        isStale: false,
        badge: 'Sem serviço',
        summary: 'Junte uma chave gratuita TomTom ou HERE em Voz e avisos para ver incidentes e trânsito lento à frente.',
        items: [],
        flow: null,
        fetchedAt: null,
        ageMinutes: null,
      };
    }
    if (!isOnline) {
      return {
        status: 'offline-none',
        isLive: false,
        isStale: true,
        badge: 'Offline · por confirmar',
        summary: 'Sem Internet e sem registos de trânsito. Não assuma que a estrada está livre.',
        items: [],
        flow: null,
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
        badge: 'Erro',
        summary: `Falha ao actualizar o trânsito (${lastError}).${retrySec ? ` Nova tentativa em ${retrySec} s.` : ''} Estado da estrada por confirmar.`,
        items: [],
        flow: null,
        fetchedAt: null,
        ageMinutes: null,
      };
    }
    return {
      status: 'pending',
      isLive: false,
      isStale: false,
      badge: 'A verificar…',
      summary: 'À espera da primeira consulta de trânsito.',
      items: [],
      flow: null,
      fetchedAt: null,
      ageMinutes: null,
    };
  }

  const ageMs = Math.max(0, now - cacheRecord.fetchedAt);
  const ageMinutes = Math.floor(ageMs / 60000);
  const isStale = ageMs >= staleMs;
  const aheadCount = locatedItems.length;
  const countLabel =
    aheadCount === 0
      ? (totalCachedCount > 0
          ? `0 incidentes à frente (${totalCachedCount} fora da rota ou já ultrapassados)`
          : '0 incidentes comunicados à frente')
      : `${aheadCount} ${aheadCount === 1 ? 'incidente' : 'incidentes'} à frente`;

  const timeStr = new Date(cacheRecord.fetchedAt).toLocaleTimeString('pt-PT', {
    hour: '2-digit',
    minute: '2-digit',
  });

  const flow = cacheRecord.flow || null;
  const flowNote = flow
    ? flow.roadClosure
      ? ' · Estrada cortada à frente!'
      : flow.congested
        ? ` · Trânsito lento à frente: ${flow.currentSpeedKmh} km/h (normal ${flow.freeFlowSpeedKmh} km/h)`
        : ` · Circulação à frente: ${flow.currentSpeedKmh} km/h (normal ${flow.freeFlowSpeedKmh} km/h)`
    : '';

  if (!isOnline) {
    return {
      status: 'offline-cached',
      isLive: false,
      isStale: true,
      badge: `Offline · há ${ageMinutes} min`,
      summary: `Sem Internet: registo das ${timeStr} (${countLabel}). Por confirmar; pode haver novos incidentes.`,
      items: locatedItems,
      flow,
      fetchedAt: cacheRecord.fetchedAt,
      ageMinutes,
      source: cacheRecord.source,
    };
  }

  if (isStale || lastError) {
    const errNote = lastError ? ` Erro ao actualizar: ${lastError}.` : '';
    return {
      status: 'stale',
      isLive: false,
      isStale: true,
      badge: `Desactualizado (${ageMinutes} min)`,
      summary: `O registo das ${timeStr} está desactualizado (${countLabel}).${errNote}`,
      items: locatedItems,
      flow,
      fetchedAt: cacheRecord.fetchedAt,
      ageMinutes,
      source: cacheRecord.source,
    };
  }

  return {
    status: 'live',
    isLive: true,
    isStale: false,
    badge: flow?.congested || flow?.roadClosure ? `Em directo · demora (${timeStr})` : `Em directo · ${timeStr}`,
    summary: `${cacheRecord.source || 'Fonte em directo'}, às ${timeStr} (há ${ageMinutes} min): ${countLabel}${flowNote}.`,
    items: locatedItems,
    flow,
    fetchedAt: cacheRecord.fetchedAt,
    ageMinutes,
    source: cacheRecord.source,
  };
}

export class TrafficManager {
  constructor(options = {}) {
    this.storage = options.storage || null;
    this.fetchImpl = options.fetchImpl || (typeof fetch !== 'undefined' ? fetch.bind(globalThis) : null);
    this.provider = options.provider || (options.feedUrl ? 'custom' : 'none');
    this.apiKey = options.apiKey || '';
    this.feedUrl = options.feedUrl || '';
    this.language = options.language || 'pt-PT';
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
    this.lastFlowAlertAt = 0;
    this.flowAlertsEnabled = options.flowAlertsEnabled ?? true;
    this.lastContext = { position: null, routeMatch: null, pack: null, destination: null };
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

  configure({ provider, apiKey, feedUrl, staleMinutes, language, flowAlertsEnabled }) {
    let changed = false;
    if (provider !== undefined && provider !== this.provider) {
      this.provider = provider || 'none';
      changed = true;
    }
    if (apiKey !== undefined && apiKey !== this.apiKey) {
      this.apiKey = (apiKey || '').trim();
      changed = true;
    }
    if (feedUrl !== undefined && feedUrl !== this.feedUrl) {
      this.feedUrl = (feedUrl || '').trim();
      changed = true;
    }
    if (language !== undefined) {
      this.language = language || 'en-GB';
    }
    if (staleMinutes !== undefined) {
      this.staleMinutes = Math.max(1, Number(staleMinutes));
    }
    if (flowAlertsEnabled !== undefined) {
      this.flowAlertsEnabled = Boolean(flowAlertsEnabled);
    }
    if (changed) {
      this.retryAttempt = 0;
      this.lastError = null;
      this._clearRetry();
    }
    this._emit();
  }

  _isPt() {
    return String(this.language || 'pt-PT').toLowerCase().startsWith('pt');
  }

  isConfigured() {
    if (this.provider === 'tomtom' || this.provider === 'here') return Boolean(this.apiKey);
    if (this.provider === 'custom') return Boolean(this.feedUrl);
    return false;
  }

  updateContext(context) {
    this.lastContext = { ...this.lastContext, ...context };
  }

  getState(now = Date.now(), isOnline = defaultIsOnline(), contextOverride = null) {
    const ctx = contextOverride || this.lastContext;
    const locatedItems = this.cacheRecord?.items?.length
      ? locateIncidentsAhead(ctx.position, ctx.routeMatch, this.cacheRecord.items, ctx.pack, ctx.destination)
      : [];

    return evaluateTrafficState(this.cacheRecord, {
      now,
      isOnline,
      provider: this.provider,
      apiKey: this.apiKey,
      feedUrl: this.feedUrl,
      staleMinutes: this.staleMinutes,
      lastError: this.lastError,
      nextRetryAt: this.nextRetryAt,
      locatedItems,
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

    const state = this.getState();
    this._notifyFresh(state);
    this._emit();
    return state;
  }

  async _fetchTomTom(ctx, signal) {
    const win = computeTrafficQueryWindow(ctx.position, ctx.routeMatch, ctx.pack, ctx.destination);
    const bboxStr = win.bbox.join(',');
    const fields =
      '{incidents{type,geometry{type,coordinates},properties{id,iconCategory,magnitudeOfDelay,events{description,code,iconCategory},startTime,endTime,from,to,length,delay,roadNumbers,timeValidity,lastReportTime}}}';
    const lang = (this.language || 'en-GB').startsWith('pt') ? 'pt-PT' : 'en-GB';

    const incUrl =
      `https://api.tomtom.com/traffic/services/5/incidentDetails` +
      `?key=${encodeURIComponent(this.apiKey)}` +
      `&bbox=${encodeURIComponent(bboxStr)}` +
      `&fields=${encodeURIComponent(fields)}` +
      `&language=${encodeURIComponent(lang)}` +
      `&timeValidityFilter=present`;

    const flowUrl =
      `https://api.tomtom.com/traffic/services/4/flowSegmentData/absolute/10/json` +
      `?point=${win.probePoint.lat.toFixed(5)},${win.probePoint.lon.toFixed(5)}` +
      `&unit=KMPH&key=${encodeURIComponent(this.apiKey)}`;

    const [incRes, flowRes] = await Promise.all([
      this.fetchImpl(incUrl, { headers: { Accept: 'application/json' }, signal }),
      this.fetchImpl(flowUrl, { headers: { Accept: 'application/json' }, signal }).catch(() => null),
    ]);

    if (!incRes.ok) {
      if (incRes.status === 403) throw new Error('chave TomTom recusada (HTTP 403)');
      if (incRes.status === 429) throw new Error('limite de pedidos TomTom atingido (HTTP 429)');
      throw new Error(`TomTom HTTP ${incRes.status}`);
    }

    const incJson = await incRes.json();
    const flowJson = flowRes && flowRes.ok ? await flowRes.json().catch(() => null) : null;
    return normalizeTomTomIncidents(incJson, flowJson, win.probePoint.aheadKm, this._isPt());
  }

  async _fetchHere(ctx, signal) {
    const win = computeTrafficQueryWindow(ctx.position, ctx.routeMatch, ctx.pack, ctx.destination);
    const inInc = `circle:${win.center.lat.toFixed(5)},${win.center.lon.toFixed(5)};r=${win.radiusMeters}`;
    const inFlow = `circle:${win.probePoint.lat.toFixed(5)},${win.probePoint.lon.toFixed(5)};r=2000`;

    const incUrl =
      `https://data.traffic.hereapi.com/v7/incidents` +
      `?in=${encodeURIComponent(inInc)}&locationReferencing=shape&apiKey=${encodeURIComponent(this.apiKey)}`;
    const flowUrl =
      `https://data.traffic.hereapi.com/v7/flow` +
      `?in=${encodeURIComponent(inFlow)}&locationReferencing=shape&apiKey=${encodeURIComponent(this.apiKey)}`;

    const [incRes, flowRes] = await Promise.all([
      this.fetchImpl(incUrl, { headers: { Accept: 'application/json' }, signal }),
      this.fetchImpl(flowUrl, { headers: { Accept: 'application/json' }, signal }).catch(() => null),
    ]);

    if (!incRes.ok) {
      if (incRes.status === 401 || incRes.status === 403) throw new Error(`chave HERE recusada (HTTP ${incRes.status})`);
      if (incRes.status === 429) throw new Error('limite de pedidos HERE atingido (HTTP 429)');
      throw new Error(`HERE HTTP ${incRes.status}`);
    }

    const incJson = await incRes.json();
    const flowJson = flowRes && flowRes.ok ? await flowRes.json().catch(() => null) : null;
    return normalizeHereTraffic(incJson, flowJson, win.probePoint.aheadKm, this._isPt());
  }

  async _fetchCustom(signal) {
    const res = await this.fetchImpl(this.feedUrl, {
      headers: { Accept: 'application/json' },
      signal,
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const json = await res.json();
    return normalizeTrafficPayload(json, new URL(this.feedUrl).hostname);
  }

  async refresh(isOnline = defaultIsOnline(), contextOverride = null) {
    if (contextOverride) this.updateContext(contextOverride);

    if (!this.isConfigured()) {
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
      const timer = setTimeout(() => controller.abort(), 12000);
      try {
        let normalized;
        if (this.provider === 'tomtom') {
          normalized = await this._fetchTomTom(this.lastContext, controller.signal);
        } else if (this.provider === 'here') {
          normalized = await this._fetchHere(this.lastContext, controller.signal);
        } else {
          normalized = await this._fetchCustom(controller.signal);
        }

        this.cacheRecord = normalized;
        this.lastError = null;
        this.retryAttempt = 0;
        this._clearRetry();

        if (this.storage) {
          await this.storage.saveTrafficCache(normalized);
        }

        const state = this.getState(Date.now(), isOnline);
        this._notifyFresh(state);
      } catch (err) {
        this.lastError = err.name === 'AbortError' ? 'sem resposta' : err.message || 'erro de rede';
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

  _notifyFresh(state) {
    if (!this.onNewIncidents) return;
    const freshItems = (state.items || []).filter(i => {
      if (this.announcedIds.has(i.id)) return false;
      // Only speak incidents reasonably ahead (<= 25 km) or unlocated
      if (i.distanceAheadKm != null && i.distanceAheadKm > 25) return false;
      return true;
    });

    for (const i of freshItems) this.announcedIds.add(i.id);

    // Also emit synthetic flow slowdown alert if enabled and flow ahead shows heavy congestion or closure
    const now = Date.now();
    if (
      this.flowAlertsEnabled &&
      state.isLive &&
      state.flow &&
      (state.flow.roadClosure || state.flow.congested) &&
      now - this.lastFlowAlertAt >= 10 * 60 * 1000
    ) {
      this.lastFlowAlertAt = now;
      const isPt = this._isPt();
      freshItems.unshift({
        id: `flow-${now}`,
        title: isPt
          ? (state.flow.roadClosure
              ? 'Possível corte de estrada detectado'
              : `Trânsito lento: circulação a ${state.flow.currentSpeedKmh} km/h (normal ${state.flow.freeFlowSpeedKmh})`)
          : (state.flow.roadClosure
              ? 'Possible road closure detected'
              : `Slow traffic: moving at ${state.flow.currentSpeedKmh} km/h (normal ${state.flow.freeFlowSpeedKmh})`),
        distanceAheadKm: state.flow.probeAheadKm || null,
        severity: state.flow.roadClosure ? 'critical' : 'moderate',
      });
    }

    if (freshItems.length) {
      this.onNewIncidents(freshItems, state);
    }
  }

  _scheduleBackoffRetry() {
    this._clearRetry();
    this.retryAttempt = Math.min(this.retryAttempt + 1, 6);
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
