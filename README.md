# Road Companion (Mozambique Offline-First PWA)

An installable, offline-first Progressive Web App (PWA) for hands-free road assistance in Mozambique, starting with the EN1 corridor to **Maxixe, Inhambane Province**. No native Android app or mandatory subscription required.

## Core Capabilities

- **One-Tap Trip & GPS Telemetry**: Explicit browser location permission with graceful grant/deny handling, live speed (`km/h`), GPS accuracy (`±m`), coordinates, heading, connectivity status, and optional Screen Wake Lock (with battery impact disclosure).
- **Mapped Speed Limits (Never Inferred)**: Snaps GPS fixes to OpenStreetMap road segments with accuracy and heading checks. Displays `UNKNOWN` whenever a stretch has no mapped `maxspeed` tag or when GPS accuracy is poor. Posted road signs always take precedence.
- **Town & District Announcements**: Geofences with enter/exit hysteresis (`1.35×` exit radius + cooldown) to prevent boundary-jitter spam. Defaults to major cities/towns with an optional toggle for smaller villages.
- **Route-Ahead Services (POIs)**: Prioritises petrol stations, hospitals/clinics, restaurants, rest stops, and vehicle repair shops **ahead along the route corridor** rather than raw straight-line proximity. Clearly marks mapped opening hours vs **Opening hours unverified**, and discloses missing area coverage.
- **Traffic & Incidents (Honest Staleness)**: Supports an optional Open511 / GeoJSON / JSON incident feed with timestamps, exponential backoff retries, and deduplication. Never describes stale cached data as live and never assumes no incidents when offline.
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