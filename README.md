# Road Companion (Mozambique Offline-First PWA)

An installable, offline-first Progressive Web App (PWA) for hands-free road assistance in Mozambique, starting with the EN1 corridor to **Maxixe, Inhambane Province**. No native Android app or mandatory subscription required.

## Core Capabilities

- **One-Tap Trip & GPS Telemetry**: Explicit browser location permission with graceful grant/deny handling, live speed (`km/h`), GPS accuracy (`±m`), coordinates, heading, connectivity status, and optional Screen Wake Lock (with battery impact disclosure).
- **Early Speed-Limit & Caution Warnings (Never Overrides Road Signs)**: Scans `350 m – 1.5 km` ahead along EN1 to calmly announce upcoming mapped speed-limit drops, approaching towns (even where OSM lacks `maxspeed` tags), toll plazas, speed bumps, and highway schools before you arrive. Snaps GPS fixes to mapped road segments with accuracy and heading checks, displaying `UNKNOWN` whenever a stretch is unmapped or GPS accuracy is poor. Posted road signs always take precedence.
- **Live Located Traffic & Flow (Mozambique-Ready)**: Native support for **TomTom Traffic Incidents v5 + Traffic Flow v4** (officially covers Mozambique `MZ` with 2,500 free daily requests and direct browser CORS), **HERE Traffic API v7** (5,000 free requests/month), and custom Open511 / GeoJSON / JSON feeds. Projects incidents onto the EN1 route to show only incidents **ahead along your road** with exact km distance and delay, detects live flow slowdowns ahead, timestamps all cached reports, marks stale reports honestly, and never assumes roads are clear when offline.
- **Offline Corridor Speed-Limit Enrichment (Optional Free TomTom Key)**: Preloads `304` OpenStreetMap mapped speed-limit segments + `11` EN1 road cautions out of the box, plus a one-tap parked **Enrich Offline Speed Limits (TomTom)** action using TomTom Snap to Roads v1 to cache commercial speed limits across the entire 474 km Maputo → Maxixe EN1 corridor into IndexedDB for full offline driving.
- **Town & District Announcements**: Geofences with enter/exit hysteresis (`1.35×` exit radius + cooldown) to prevent boundary-jitter spam. Defaults to major cities/towns with an optional toggle for smaller villages.
- **Route-Ahead Services (POIs)**: Prioritises petrol stations, hospitals/clinics, restaurants, rest stops, and vehicle repair shops **ahead along the route corridor** rather than raw straight-line proximity. Clearly marks mapped opening hours vs **Opening hours unverified**, and discloses missing area coverage.
- **Remaining Distance & ETA**: Clearly labeled estimates based on cached route corridor geometry (or explicitly labeled straight-line fallback when off-corridor).
- **Hands-Free Local Speech**: Priority speech synthesis queue preferring local offline voices (`voice.localService`), configurable language (`en-GB`, `en-US`, `pt-MZ`, `pt-PT`, `pt-BR`), volume, speech rate, alert categories, and an offline voice test button.

## Offline-First Architecture & Data Sources

- **App Shell & Preloaded Corridor**: Versioned Service Worker (`sw.js`) caches the full app shell and a genuine **180 KB OpenStreetMap EN1 corridor pack** (`data/mozambique-en1-maxixe.json`, derived from the Geofabrik Mozambique extract + OSRM routing — **no map tile bulk scraping**).
- **IndexedDB Storage**: Stores corridor datasets (with source, download date, coverage, version, size), on-device GPS trip history, cached traffic reports, alert log, and preferences. Supports persistent storage requests (`navigator.storage.persist()`), configurable storage caps, resumable chunked corridor downloads via Overpass + OSRM, JSON/GPX export, and full deletion.
- **Privacy by Default**: GPS history remains strictly on the device in IndexedDB. No third-party location sharing occurs.
- **Background Operation Disclaimer**: Mobile browsers (including Android Chrome) may pause GPS and speech synthesis when backgrounded or when the screen locks. Keep the screen visible while driving and use a car charger if Screen Wake Lock is enabled.

## Attribution & Safety Notice

- Map and road data: **&copy; OpenStreetMap contributors (ODbL)** via Geofabrik & Overpass API; driving geometry via OSRM public routing.
- **Treat all alerts as supplementary information only, never as safety-critical guarantees. Road signs and local traffic conditions always take precedence.**

## Development & Tests

Run automated acceptance tests locally with Node.js 22+:

```bash
node --test test/road-engine.test.mjs
```

Built-in parked GPS simulations are also available directly inside the app under **Simulate** to test mapped speed transitions, unknown limits, poor GPS suppression, town boundary hysteresis, stale traffic labels, and storage limit error handling.