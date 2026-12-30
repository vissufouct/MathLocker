# Road Companion (Mozambique Offline-First PWA)

An installable, offline-first Progressive Web App (PWA) for hands-free road assistance in Mozambique, starting with the EN1 corridor to **Maxixe, Inhambane Province**. No native Android app or mandatory subscription required.

## Core Capabilities

- **One-Tap Trip & GPS Telemetry**: Explicit browser location permission with graceful grant/deny handling, live speed (`km/h`), GPS accuracy (`±m`), coordinates, heading, connectivity status, and optional Screen Wake Lock (with battery impact disclosure).
- **Mozambique V3.0 Georeferenced Speed-Limit Inventory (Geofabrik OSM + INATRO Art. 33)**: Embeds the full V3.0 inventory (`data/mozambique-speed-blueprint-v3.json`, Geofabrik PBF `2026-12-29T21:22:51Z`) including all **68 sequential N1/N5 priority corridor ways** (Xai-Xai → Inhambane, `264 km` with full OSM polylines, way IDs, and `F`/`B` directions), national coverage across **52 road references** (`4,931` ways), all **9 Código da Estrada Art. 33 vehicle categories** (`Ciclomotor`, `Motociclo simples`, `Motociclo com carro`, `Ligeiro sem/com reboque`, `Ligeiro mercadorias`, `Pesado passageiros/mercadorias`, `Tractor agrícola`) + **Novice Driver `< 1 year` (`90 km/h` max)**, and the non-activating historical ANE restriction (`N1, Baixa de Nguluzane`, `30 km/h`). None of these values is officially validated. V3.0 values only apply in the surveyed direction (Xai-Xai → Inhambane).
- **Speed-Limit Card That Is Never Blank**: `RoadEngine.resolveLocationLimit()` is the single source for card, voice and speeding warnings: mapped value → in-town legal limit (60 km/h for cars) → **100 km/h on the N1**, capped by vehicle category and novice driver. Under poor GPS the last known limit is held for up to 60 s. Limits are spoken as numbers by default; a setting switches the voice to `"Atenção, respeite a sinalização."` only (the card and speeding warnings stay on).
- **Both Directions**: The corridor pack is stored Maputo → Maxixe. The engine compares GPS heading with the route bearing and flips the pack (`reversePack`) on the return trip, so services, towns, warnings and ETA always refer to what is ahead.
- **Early Speed-Limit & Caution Warnings with Estimated Minutes (Never Overrides Road Signs)**: Scans `350 m – 1.5 km` ahead along EN1 to calmly announce upcoming speed-reduction zones, approaching towns, toll plazas, speed bumps, and highway schools with **both distance and estimated minutes** before you arrive. Snaps GPS fixes to mapped road segments by geometry, heading, and category. Posted road signs always take precedence.
- **Live Located Traffic & Flow (Mozambique-Ready)**: Native support for **TomTom Traffic Incidents v5 + Traffic Flow v4** (officially covers Mozambique `MZ` with 2,500 free daily requests and direct browser CORS), **HERE Traffic API v7** (5,000 free requests/month), and custom Open511 / GeoJSON / JSON feeds. Projects incidents onto the EN1 route to show only incidents **ahead along your road** with exact km distance, estimated minutes, and delay, detects live flow slowdowns ahead, timestamps all cached reports, marks stale reports honestly, and never assumes roads are clear when offline.
- **Offline Corridor Speed-Limit Enrichment (Optional Free TomTom Key)**: Preloads `304` OpenStreetMap mapped speed-limit segments + `11` EN1 road cautions out of the box, plus a one-tap parked **Enrich Offline Speed Limits (TomTom)** action using TomTom Snap to Roads v1 to cache commercial speed limits across the entire 474 km Maputo → Maxixe EN1 corridor into IndexedDB for full offline driving.
- **Towns, Beaches & Resort Entrances**: Geofences with enter/exit hysteresis (`1.35×` exit radius + cooldown) for major towns/districts (optional villages), plus advance announcements (with distance and estimated minutes) for **10 well-known Mozambique coastal beach & resort entrances along EN1** (Macaneta, Bilene/Uembje, Praia de Xai-Xai, Chongoene, Chidenguele/Nhambavale, Quissico Lagoon, Závora, Cumbana/Coconut Bay/Jangamo, Lindela EN242 to Tofo/Tofinho/Barra/Guinjata, and Maxixe Waterfront/Ferry).
- **Roadside Services Ahead (POIs)**: Prioritises petrol stations, hospitals/clinics, restaurants, rest stops, and vehicle repair shops **ahead along the route corridor** rather than raw straight-line proximity, announcing distance and estimated minutes. Clearly marks mapped opening hours vs **Opening hours unverified**, and discloses missing area coverage.
- **Categorised Alerts with Checkboxes**: All alerts are grouped into clear checkbox categories (*Speed & Road Cautions*, *Live Traffic & Incidents*, *Towns, Beaches & Resorts*, *Roadside Services Ahead*) with **All On** and **Essential Only** presets and category badges in the Alert Log.
- **Remaining Distance & ETA**: Clearly labeled estimates based on cached route corridor geometry (or explicitly labeled straight-line fallback when off-corridor).
- **Hands-Free Local Speech (`pt-PT` Default, English Second Language)**: Priority speech synthesis queue preferring local offline voices, defaulting to **Português (Portugal)** (`pt-PT`) with full European Portuguese spoken alerts (including estimated minutes for all upcoming events) and **English (`en-GB` / `en-US`)** as second language, configurable volume, speech rate, and offline voice test.

## Offline-First Architecture & Data Sources

- **App Shell & Preloaded Corridor**: Versioned Service Worker (`sw.js`) caches the full app shell, the **Mozambique V3.0 Georeferenced Speed-Limit Inventory** (`data/mozambique-speed-blueprint-v3.json`), and a genuine **180 KB OpenStreetMap EN1 corridor pack** (`data/mozambique-en1-maxixe.json`, derived from the Geofabrik Mozambique extract + OSRM routing — **no map tile bulk scraping**).
- **IndexedDB Storage**: Stores corridor datasets (with source, download date, coverage, version, size), on-device GPS trip history, cached traffic reports, alert log, and preferences. Supports persistent storage requests (`navigator.storage.persist()`), configurable storage caps, resumable chunked corridor downloads via Overpass + OSRM, JSON/GPX export, and full deletion.
- **Privacy by Default**: GPS history remains on the device in IndexedDB. Location leaves the device only when: TomTom/HERE live traffic is enabled (area and a route point ahead, every few minutes); a corridor is downloaded (start/destination to OSRM, route area to Overpass); or TomTom limits are fetched (the stored route).
- **Background Operation Disclaimer**: Mobile browsers (including Android Chrome) may pause GPS and speech synthesis when backgrounded or when the screen locks. Keep the screen visible while driving and use a car charger if Screen Wake Lock is enabled.

## Attribution & Safety Notice

- Map and road data: **&copy; OpenStreetMap contributors (ODbL)** via Geofabrik & Overpass API; driving geometry via OSRM public routing.
- **Treat all alerts as supplementary information only, never as safety-critical guarantees. Road signs and local traffic conditions always take precedence.**

## Development & Tests

Run automated acceptance tests locally with Node.js 22+:

```bash
node --test test/road-engine.test.mjs
```

Built-in parked GPS simulations are also available directly inside the app under **Simular** to test mapped speed transitions, unmapped stretches, poor GPS suppression, town boundary hysteresis, stale traffic labels, and storage limit error handling.