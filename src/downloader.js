/**
 * Compliant online corridor downloader for Road Companion.
 * Fetches route geometry (OSRM) and structured OpenStreetMap features (Overpass API)
 * in resumable chunks saved to IndexedDB. NEVER bulk-downloads map tiles.
 */

import { haversineMeters, buildCumulativeDistKm } from './geo.js';

const OSRM_BASE = 'https://router.project-osrm.org/route/v1/driving';
const OVERPASS_MIRRORS = [
  'https://overpass.private.coffee/api/interpreter',
  'https://overpass-api.de/api/interpreter',
  'https://overpass.kumi.systems/api/interpreter',
];

export const MOZAMBIQUE_PRESETS = [
  { id: 'maputo', name: 'Maputo', lat: -25.9692, lon: 32.5732 },
  { id: 'xai-xai', name: 'Xai-Xai, Gaza', lat: -25.0519, lon: 33.6442 },
  { id: 'inhambane', name: 'Inhambane City', lat: -23.8650, lon: 35.3833 },
  { id: 'vilankulo', name: 'Vilankulo, Inhambane', lat: -22.0056, lon: 35.3125 },
  { id: 'beira', name: 'Beira, Sofala', lat: -19.8436, lon: 34.8389 },
  { id: 'maxixe', name: 'Maxixe, Inhambane Province', lat: -23.8597, lon: 35.3472 },
];

function parseMaxSpeed(raw) {
  if (!raw || typeof raw !== 'string') return null;
  const m = raw.trim().toLowerCase().match(/^(\d{2,3})(\s*km\/h)?$/);
  if (!m) return null;
  const v = Number(m[1]);
  return v >= 20 && v <= 140 ? v : null;
}

function simplifyRoute(coords, stepMeters = 450) {
  if (coords.length <= 2) return coords;
  const out = [coords[0]];
  let last = coords[0];
  for (let i = 1; i < coords.length - 1; i++) {
    if (haversineMeters(last[0], last[1], coords[i][0], coords[i][1]) >= stepMeters) {
      out.push(coords[i]);
      last = coords[i];
    }
  }
  out.push(coords[coords.length - 1]);
  return out;
}

function nearestOnRoute(lat, lon, routePoints) {
  let best = Infinity;
  let idx = 0;
  for (let i = 0; i < routePoints.length; i++) {
    const d = haversineMeters(lat, lon, routePoints[i][0], routePoints[i][1]);
    if (d < best) {
      best = d;
      idx = i;
    }
  }
  return { distMeters: best, idx };
}

function chunkRouteBoxes(routePoints, numChunks = 4, padDeg = 0.05) {
  const boxes = [];
  const step = Math.max(1, Math.ceil(routePoints.length / numChunks));
  for (let i = 0; i < routePoints.length; i += step) {
    const slice = routePoints.slice(i, Math.min(routePoints.length, i + step + 1));
    let minLat = Infinity, maxLat = -Infinity, minLon = Infinity, maxLon = -Infinity;
    for (const [lat, lon] of slice) {
      if (lat < minLat) minLat = lat;
      if (lat > maxLat) maxLat = lat;
      if (lon < minLon) minLon = lon;
      if (lon > maxLon) maxLon = lon;
    }
    boxes.push([
      Number((minLat - padDeg).toFixed(4)),
      Number((minLon - padDeg).toFixed(4)),
      Number((maxLat + padDeg).toFixed(4)),
      Number((maxLon + padDeg).toFixed(4)),
    ]);
  }
  return boxes;
}

async function fetchWithRetry(url, options, { retries = 2, baseDelayMs = 1500, signal } = {}) {
  let lastErr;
  for (let attempt = 0; attempt <= retries; attempt++) {
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    try {
      const res = await fetch(url, { ...options, signal });
      if (res.status === 429 || res.status >= 500) {
        throw new Error(`HTTP ${res.status}`);
      }
      if (!res.ok) {
        throw new Error(`HTTP ${res.status}`);
      }
      return await res.json();
    } catch (err) {
      if (err.name === 'AbortError') throw err;
      lastErr = err;
      if (attempt < retries) {
        const delay = baseDelayMs * (2 ** attempt);
        await new Promise((resolve, reject) => {
          const t = setTimeout(resolve, delay);
          signal?.addEventListener('abort', () => {
            clearTimeout(t);
            reject(new DOMException('Aborted', 'AbortError'));
          }, { once: true });
        });
      }
    }
  }
  throw lastErr;
}

async function queryOverpassChunk(bbox, signal) {
  const b = bbox.join(',');
  const ql = `
[out:json][timeout:30];
(
  node["place"~"^(city|town|village)$"]["name"](${b});
  node["amenity"~"^(fuel|restaurant|cafe|fast_food|hospital|clinic|doctors)$"](${b});
  way["amenity"~"^(fuel|hospital|clinic)$"](${b});
  node["shop"~"^(car_repair|tyres)$"](${b});
  node["highway"="rest_area"](${b});
  way["highway"~"^(trunk|primary|secondary)$"]["maxspeed"](${b});
);
out center geom tags;
`;

  let lastErr;
  for (const endpoint of OVERPASS_MIRRORS) {
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    try {
      return await fetchWithRetry(
        endpoint,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8' },
          body: 'data=' + encodeURIComponent(ql),
        },
        { retries: 1, baseDelayMs: 1800, signal },
      );
    } catch (err) {
      if (err.name === 'AbortError') throw err;
      lastErr = err;
    }
  }
  throw lastErr || new Error('All Overpass mirrors unavailable');
}

export class CorridorDownloader {
  constructor(storage) {
    this.storage = storage;
    this.abortController = null;
  }

  cancel() {
    if (this.abortController) {
      this.abortController.abort();
      this.abortController = null;
    }
  }

  /**
   * Downloads (or resumes) a corridor pack from origin -> destination.
   * Saves chunk checkpoints in IndexedDB so interrupted transfers can resume cleanly.
   */
  async downloadCorridor({ origin, destination, storageLimitMb = 50, onProgress }) {
    if (!navigator.onLine) {
      throw new Error('Offline — connect to the internet while parked to download corridor data.');
    }

    this.cancel();
    this.abortController = new AbortController();
    const signal = this.abortController.signal;

    const packId = `custom-${origin.lat.toFixed(2)}_${origin.lon.toFixed(2)}-to-${destination.lat.toFixed(2)}_${destination.lon.toFixed(2)}`;
    const checkpointKey = `download-checkpoint:${packId}`;
    let state = await this.storage.getKV(checkpointKey, null);

    const report = (phase, percent, message, extra = {}) => {
      if (onProgress) onProgress({ phase, percent, message, packId, ...extra });
    };

    try {
      // Step 1: Route geometry via OSRM (resumed if already checkpointed)
      if (!state || !state.routePoints?.length) {
        report('routing', 8, `Calculating driving corridor to ${destination.name} via OSRM…`);
        const osrmUrl = `${OSRM_BASE}/${origin.lon.toFixed(5)},${origin.lat.toFixed(5)};${destination.lon.toFixed(5)},${destination.lat.toFixed(5)}?overview=full&geometries=geojson&steps=false`;
        const osrm = await fetchWithRetry(osrmUrl, {}, { retries: 2, baseDelayMs: 1200, signal });
        const route = osrm.routes?.[0];
        if (!route?.geometry?.coordinates?.length) {
          throw new Error('No road route returned by OSRM for these coordinates.');
        }

        const rawPts = route.geometry.coordinates.map(([lon, lat]) => [
          Number(lat.toFixed(5)),
          Number(lon.toFixed(5)),
        ]);
        const routePoints = simplifyRoute(rawPts, 450);
        const cumDistKm = buildCumulativeDistKm(routePoints).map(d => Number(d.toFixed(3)));
        const numChunks = Math.max(2, Math.min(8, Math.ceil((route.distance / 1000) / 80)));
        const boxes = chunkRouteBoxes(routePoints, numChunks, 0.045);

        state = {
          packId,
          origin,
          destination,
          routePoints,
          cumDistKm,
          distanceMeters: route.distance,
          durationSec: Math.round(route.duration),
          boxes,
          completedChunks: 0,
          roadSegments: [],
          settlements: [],
          pois: [],
        };
        await this.storage.setKV(checkpointKey, state);
      } else {
        report(
          'resuming',
          15 + Math.round((state.completedChunks / state.boxes.length) * 75),
          `Resuming corridor download from chunk ${state.completedChunks + 1} of ${state.boxes.length}…`,
        );
      }

      // Step 2: Fetch OSM chunks with resumable checkpoint after each chunk
      const total = state.boxes.length;
      const seenSeg = new Set(state.roadSegments.map(s => s.id));
      const seenSettle = new Set(state.settlements.map(s => `${s.name.toLowerCase()}|${s.placeType}`));
      const seenPoi = new Set(state.pois.map(p => p.id));

      for (let i = state.completedChunks; i < total; i++) {
        const pct = 15 + Math.round((i / total) * 78);
        report('downloading', pct, `Fetching OpenStreetMap corridor chunk ${i + 1} of ${total}…`, {
          chunksCompleted: i,
          chunksTotal: total,
        });

        const data = await queryOverpassChunk(state.boxes[i], signal);
        for (const el of data.elements || []) {
          const tags = el.tags || {};

          if (el.type === 'way' && tags.maxspeed && el.geometry?.length >= 2) {
            const maxSpeedKmh = parseMaxSpeed(tags.maxspeed);
            if (!maxSpeedKmh) continue;
            const mid = el.geometry[Math.floor(el.geometry.length / 2)];
            const { distMeters, idx } = nearestOnRoute(mid.lat, mid.lon, state.routePoints);
            if (distMeters > 900) continue;
            const segId = `osm-way-${el.id}`;
            if (seenSeg.has(segId)) continue;
            seenSeg.add(segId);
            state.roadSegments.push({
              id: segId,
              name: tags.name || tags.ref || 'Mapped road',
              ref: tags.ref || null,
              highway: tags.highway || 'trunk',
              maxSpeedKmh,
              maxSpeedRaw: tags.maxspeed,
              maxSpeedSource: 'OpenStreetMap maxspeed tag',
              routeKm: state.cumDistKm[idx],
              points: simplifyRoute(
                el.geometry.map(g => [Number(g.lat.toFixed(5)), Number(g.lon.toFixed(5))]),
                120,
              ),
            });
          } else if (el.type === 'node' && ['city', 'town', 'village'].includes(tags.place) && tags.name) {
            const { distMeters, idx } = nearestOnRoute(el.lat, el.lon, state.routePoints);
            const maxDist = tags.place === 'village' ? 3500 : 10000;
            if (distMeters > maxDist) continue;
            const key = `${tags.name.trim().toLowerCase()}|${tags.place}`;
            if (seenSettle.has(key)) continue;
            seenSettle.add(key);
            const isMajor = tags.place === 'city' || tags.place === 'town';
            const enterR = tags.place === 'city' ? 4500 : tags.place === 'town' ? 2600 : 1200;
            state.settlements.push({
              id: `osm-place-${el.id}`,
              name: tags.name.trim(),
              placeType: tags.place,
              isMajor,
              district: tags['addr:district'] || null,
              lat: Number(el.lat.toFixed(5)),
              lon: Number(el.lon.toFixed(5)),
              enterRadiusMeters: enterR,
              exitRadiusMeters: Math.round(enterR * 1.35),
              routeKm: state.cumDistKm[idx],
              corridorOffsetMeters: Math.round(distMeters),
            });
          } else {
            let category = null;
            if (tags.amenity === 'fuel') category = 'fuel';
            else if (['hospital', 'clinic', 'doctors'].includes(tags.amenity)) category = 'hospital';
            else if (['restaurant', 'cafe', 'fast_food'].includes(tags.amenity)) category = 'restaurant';
            else if (tags.highway === 'rest_area') category = 'rest_stop';
            else if (['car_repair', 'tyres'].includes(tags.shop)) category = 'repair';
            if (!category) continue;

            const lat = el.lat ?? el.center?.lat;
            const lon = el.lon ?? el.center?.lon;
            if (lat == null || lon == null) continue;
            const { distMeters, idx } = nearestOnRoute(lat, lon, state.routePoints);
            if (distMeters > 2500) continue;

            const poiId = `osm-${el.type}-${el.id}`;
            if (seenPoi.has(poiId)) continue;
            seenPoi.add(poiId);

            const name = tags.name?.trim() || tags.brand?.trim() || tags.operator?.trim() || null;
            if (!name && category === 'restaurant') continue;
            state.pois.push({
              id: poiId,
              name:
                name ||
                (category === 'fuel'
                  ? 'Petrol Station (unnamed in OSM)'
                  : category === 'hospital'
                    ? 'Health Facility (unnamed in OSM)'
                    : category === 'repair'
                      ? 'Vehicle Repair (unnamed in OSM)'
                      : 'Rest Stop'),
              category,
              brand: tags.brand || tags.operator || null,
              lat: Number(lat.toFixed(5)),
              lon: Number(lon.toFixed(5)),
              openingHours: tags.opening_hours || null,
              openingHoursVerified: Boolean(tags.opening_hours),
              phone: tags.phone || tags['contact:phone'] || null,
              routeKm: state.cumDistKm[idx],
              corridorOffsetMeters: Math.round(distMeters),
            });
          }
        }

        state.completedChunks = i + 1;
        await this.storage.setKV(checkpointKey, state);
      }

      // Step 3: Finalize and persist corridor pack
      report('saving', 96, 'Saving offline corridor pack to IndexedDB…');

      let minLat = Infinity, maxLat = -Infinity, minLon = Infinity, maxLon = -Infinity;
      for (const [lat, lon] of state.routePoints) {
        if (lat < minLat) minLat = lat;
        if (lat > maxLat) maxLat = lat;
        if (lon < minLon) minLon = lon;
        if (lon > maxLon) maxLon = lon;
      }

      state.roadSegments.sort((a, b) => a.routeKm - b.routeKm);
      state.settlements.sort((a, b) => a.routeKm - b.routeKm);
      state.pois.sort((a, b) => a.routeKm - b.routeKm);

      const pack = {
        id: packId,
        name: `${origin.name} → ${destination.name}`,
        version: '1.0.0',
        source: 'OpenStreetMap (Overpass API) & OSRM public routing',
        attribution: '© OpenStreetMap contributors (ODbL). Road signs always take precedence.',
        downloadedAt: new Date().toISOString(),
        bundled: false,
        origin,
        destination,
        coverage: {
          bbox: [
            Number((minLat - 0.05).toFixed(4)),
            Number((minLon - 0.05).toFixed(4)),
            Number((maxLat + 0.05).toFixed(4)),
            Number((maxLon + 0.05).toFixed(4)),
          ],
          corridorLengthKm: Number((state.distanceMeters / 1000).toFixed(1)),
          estimatedDurationSec: state.durationSec,
          corridorBufferMeters: 2500,
        },
        stats: {
          routePointCount: state.routePoints.length,
          mappedSpeedSegmentCount: state.roadSegments.length,
          settlementCount: state.settlements.length,
          majorSettlementCount: state.settlements.filter(s => s.isMajor).length,
          poiCount: state.pois.length,
          verifiedHoursPoiCount: state.pois.filter(p => p.openingHoursVerified).length,
        },
        routePoints: state.routePoints,
        cumDistKm: state.cumDistKm,
        roadSegments: state.roadSegments,
        settlements: state.settlements,
        pois: state.pois,
      };

      const saved = await this.storage.saveCorridorPack(pack, storageLimitMb);
      await this.storage.deleteKV(checkpointKey);
      report('done', 100, `Saved ${pack.name} (${pack.coverage.corridorLengthKm} km, ${pack.stats.poiCount} POIs).`, {
        chunksCompleted: total,
        chunksTotal: total,
      });
      return saved;
    } finally {
      this.abortController = null;
    }
  }

  /**
   * Enriches an offline corridor pack with commercial road speed limits using TomTom Snap to Roads v1
   * (chunked <= 70 km per request, ~7 requests for the full 474 km Maputo -> Maxixe EN1 corridor).
   * Preserves explicit source attribution and caches results into IndexedDB for full offline driving.
   */
  async enrichSpeedLimitsWithTomTom({ pack, apiKey, storageLimitMb = 50, onProgress }) {
    if (!navigator.onLine) {
      throw new Error('Offline — connect to the internet while parked to enrich speed limits.');
    }
    if (!apiKey || !apiKey.trim()) {
      throw new Error('Enter a free TomTom API key first (developer.tomtom.com).');
    }
    if (!pack?.routePoints?.length) {
      throw new Error('No active corridor route points to enrich.');
    }

    this.cancel();
    this.abortController = new AbortController();
    const signal = this.abortController.signal;

    const report = (percent, message) => {
      if (onProgress) onProgress({ phase: 'enriching', percent, message });
    };

    try {
      // Split routePoints into <= 65 km overlapping chunks (under TomTom's 100 km sync limit)
      const chunks = [];
      let chunkStartIdx = 0;
      const cum = pack.cumDistKm || buildCumulativeDistKm(pack.routePoints);

      while (chunkStartIdx < pack.routePoints.length - 1) {
        const startKm = cum[chunkStartIdx];
        let endIdx = chunkStartIdx + 1;
        while (
          endIdx < pack.routePoints.length - 1 &&
          cum[endIdx] - startKm < 65 &&
          endIdx - chunkStartIdx < 180
        ) {
          endIdx++;
        }
        chunks.push({ startIdx: chunkStartIdx, endIdx });
        if (endIdx >= pack.routePoints.length - 1) break;
        chunkStartIdx = Math.max(chunkStartIdx + 1, endIdx - 1);
      }

      const fields =
        '{route{type,geometry{type,coordinates},properties{id,speedLimits{value,unit,type},address{roadName,roadNumbers},urbanArea}}}';
      const url =
        `https://api.tomtom.com/snapToRoads/1?key=${encodeURIComponent(apiKey.trim())}` +
        `&fields=${encodeURIComponent(fields)}&vehicleType=PassengerCar&measurementSystem=metric`;

      const tomtomSegments = [];
      const seenIds = new Set();

      for (let i = 0; i < chunks.length; i++) {
        const { startIdx, endIdx } = chunks[i];
        const pct = Math.round(((i + 0.5) / chunks.length) * 85);
        report(
          pct,
          `Fetching TomTom speed limits chunk ${i + 1}/${chunks.length} (km ${Math.round(cum[startIdx])}–${Math.round(cum[endIdx])})…`,
        );

        const slice = pack.routePoints.slice(startIdx, endIdx + 1);
        const body = {
          points: slice.map(([lat, lon]) => ({
            type: 'Feature',
            geometry: { type: 'Point', coordinates: [lon, lat] },
            properties: {},
          })),
        };

        const data = await fetchWithRetry(
          url,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
            body: JSON.stringify(body),
          },
          { retries: 1, baseDelayMs: 1500, signal },
        );

        for (const elem of data?.route || []) {
          const props = elem.properties || {};
          const sl = props.speedLimits;
          const coords = elem.geometry?.coordinates;
          if (!sl || !Number.isFinite(sl.value) || !coords?.length || coords.length < 2) continue;

          let kmh = Number(sl.value);
          if (String(sl.unit || '').toLowerCase().includes('mph')) {
            kmh = Math.round(kmh * 1.60934);
          } else {
            kmh = Math.round(kmh);
          }
          if (kmh < 20 || kmh > 140) continue;

          const segId = `tt-${props.id || `${i}-${tomtomSegments.length}`}`;
          if (seenIds.has(segId)) continue;
          seenIds.add(segId);

          const pts = simplifyRoute(
            coords.map(([lon, lat]) => [Number(lat.toFixed(5)), Number(lon.toFixed(5))]),
            120,
          );
          const startNear = nearestOnRoute(pts[0][0], pts[0][1], pack.routePoints);
          const endNear = nearestOnRoute(pts[pts.length - 1][0], pts[pts.length - 1][1], pack.routePoints);
          const midNear = nearestOnRoute(
            pts[Math.floor(pts.length / 2)][0],
            pts[Math.floor(pts.length / 2)][1],
            pack.routePoints,
          );

          const roadLabel =
            props.address?.roadNumbers?.[0] || props.address?.roadName || 'EN1';

          tomtomSegments.push({
            id: segId,
            name: roadLabel,
            ref: props.address?.roadNumbers?.[0] || null,
            highway: props.urbanArea ? 'urban' : 'trunk',
            maxSpeedKmh: kmh,
            maxSpeedRaw: `${kmh} km/h (${sl.type || 'TomTom'})`,
            maxSpeedSource: 'TomTom Snap to Roads',
            isOnMainCorridor: midNear.distMeters <= 150,
            corridorOffsetMeters: Math.round(midNear.distMeters),
            routeKm: cum[midNear.idx],
            routeStartKm: Number(Math.min(cum[startNear.idx], cum[endNear.idx]).toFixed(3)),
            routeEndKm: Number(Math.max(cum[startNear.idx], cum[endNear.idx]).toFixed(3)),
            points: pts,
          });
        }
      }

      if (tomtomSegments.length === 0) {
        throw new Error('TomTom returned 0 mapped speed segments for this corridor. Verify your API key has Snap to Roads enabled.');
      }

      // Keep existing OSM segments + add TomTom segments (deduplicating any previous TomTom run)
      const osmOnly = (pack.roadSegments || []).filter(s => !String(s.id).startsWith('tt-'));
      const mergedSegments = [...osmOnly, ...tomtomSegments].sort((a, b) => (a.routeKm ?? 0) - (b.routeKm ?? 0));

      report(94, `Saving ${tomtomSegments.length} TomTom speed segments into offline IndexedDB pack…`);
      const updatedPack = {
        ...pack,
        version: `${pack.version.split('+')[0]}+tt`,
        source: `${pack.source.split(' + TomTom')[0]} + TomTom Snap to Roads (${new Date().toISOString().slice(0, 10)})`,
        downloadedAt: new Date().toISOString(),
        stats: {
          ...(pack.stats || {}),
          mappedSpeedSegmentCount: mergedSegments.length,
          tomtomSpeedSegmentCount: tomtomSegments.length,
        },
        roadSegments: mergedSegments,
      };

      const saved = await this.storage.saveCorridorPack(updatedPack, storageLimitMb);
      report(100, `Offline pack enriched: +${tomtomSegments.length} TomTom speed segments cached (${mergedSegments.length} total).`);
      return saved;
    } finally {
      this.abortController = null;
    }
  }
}
