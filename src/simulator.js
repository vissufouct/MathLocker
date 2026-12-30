/**
 * Simulated GPS track builder & replay controller for acceptance testing and parked dry runs.
 * Uses real coordinates from the loaded Mozambique EN1 corridor pack so simulation exercises
 * the exact same GPS matching, speed-limit, unknown-limit, hysteresis, and POI pipelines.
 */

import { initialBearingDeg } from './geo.js';

export function buildSimulationTracks(pack) {
  if (!pack || !pack.routePoints?.length) return [];

  const tracks = [];

  // Track 1: Xai-Xai -> Inharrime -> Maxixe corridor pilot
  const startIdx = Math.max(0, pack.cumDistKm.findIndex(km => km >= 210));
  const slice = pack.routePoints.slice(startIdx);
  if (slice.length >= 10) {
    const baseTime = Date.now();
    const fixes = [];
    // Subsample every 3rd point for brisk, realistic playback
    for (let i = 0; i < slice.length; i += 3) {
      const [lat, lon] = slice[i];
      const next = slice[Math.min(slice.length - 1, i + 1)];
      const headingDeg = initialBearingDeg(lat, lon, next[0], next[1]);
      // Vary speed realistically: slower near settlements, faster on open EN1
      const km = pack.cumDistKm[startIdx + i] ?? 210;
      let speedKmh = 82;
      if (km < 218 || (km > 384 && km < 391) || km > 468) speedKmh = 58;
      if (km > 275 && km < 285) speedKmh = 92; // Occasional burst to test speeding warning if 60/80 mapped

      fixes.push({
        lat,
        lon,
        accuracy: 10,
        speedMps: speedKmh / 3.6,
        headingDeg,
        timestamp: baseTime + fixes.length * 4000,
        note: `EN1 km ${km.toFixed(0)}`,
      });
    }
    tracks.push({
      id: 'en1-xai-xai-maxixe',
      name: 'EN1 Pilot: Xai-Xai → Inharrime → Maxixe',
      description: 'Replays real EN1 route points through towns, mapped speed zones, unmapped zones, and ahead-along-route services.',
      fixes,
    });
  }

  // Track 2: Speed transitions, unknown-limit zone, speeding warning & poor GPS accuracy gate
  const mappedSegs = pack.roadSegments || [];
  const segLow = mappedSegs.find(s => s.maxSpeedKmh <= 60 && s.points?.length >= 2);
  const segHigh = mappedSegs.find(s => s.maxSpeedKmh >= 80 && s.points?.length >= 2 && s.id !== segLow?.id);
  if (segLow && segHigh) {
    const baseTime = Date.now();
    const fixes = [];
    const pushSeg = (seg, speedKmh, accuracy, repeats, label) => {
      const a = seg.points[0];
      const b = seg.points[seg.points.length - 1];
      const headingDeg = initialBearingDeg(a[0], a[1], b[0], b[1]);
      for (let r = 0; r < repeats; r++) {
        const frac = repeats === 1 ? 0.5 : r / (repeats - 1);
        fixes.push({
          lat: a[0] + (b[0] - a[0]) * frac,
          lon: a[1] + (b[1] - a[1]) * frac,
          accuracy,
          speedMps: speedKmh / 3.6,
          headingDeg,
          timestamp: baseTime + fixes.length * 3000,
          note: label,
        });
      }
    };

    // 1. Enter lower mapped limit smoothly
    pushSeg(segLow, Math.max(40, segLow.maxSpeedKmh - 5), 8, 3, `Mapped ${segLow.maxSpeedKmh} zone (compliant)`);
    // 2. Speeding over mapped limit (3 fixes -> triggers alert once, then deduplicated)
    pushSeg(segLow, segLow.maxSpeedKmh + 14, 9, 4, `Exceeding ${segLow.maxSpeedKmh} limit`);
    // 3. Poor GPS accuracy spike (±95m -> must suppress uncertain limit & speeding alerts)
    pushSeg(segLow, segLow.maxSpeedKmh + 20, 95, 3, 'Poor GPS accuracy (±95m) — alerts suppressed');
    // 4. Transition to higher mapped limit
    pushSeg(segHigh, segHigh.maxSpeedKmh - 2, 10, 3, `Mapped ${segHigh.maxSpeedKmh} zone`);
    // 5. Enter unmapped rural stretch (must show Unknown — NEVER infer legal limit!)
    const unmappedPt = pack.routePoints.find(([lat, lon]) => {
      return !mappedSegs.some(
        s => Math.abs(s.points[0][0] - lat) < 0.02 && Math.abs(s.points[0][1] - lon) < 0.02,
      );
    }) || [-24.42, 34.95];
    for (let k = 0; k < 4; k++) {
      fixes.push({
        lat: unmappedPt[0] + k * 0.001,
        lon: unmappedPt[1] + k * 0.001,
        accuracy: 10,
        speedMps: 85 / 3.6,
        headingDeg: 45,
        timestamp: baseTime + fixes.length * 3000,
        note: 'Unmapped speed zone — must show Unknown',
      });
    }

    tracks.push({
      id: 'speed-accuracy-unknown',
      name: 'Acceptance Test: Speed Limits, Unknown & Poor GPS',
      description: 'Tests mapped limit transitions, speeding alert deduplication, ±95m GPS suppression, and honest Unknown limit fallback.',
      fixes,
    });
  }

  // Track 3: Settlement boundary hysteresis oscillation test
  const targetTown =
    pack.settlements?.find(s => s.isMajor && s.name.toLowerCase().includes('inharrime')) ||
    pack.settlements?.find(s => s.isMajor && s.name.toLowerCase().includes('quissico')) ||
    pack.settlements?.find(s => s.isMajor);

  if (targetTown) {
    const baseTime = Date.now();
    // Convert meters offset along latitude (~111132 m per deg)
    const enterDeg = (targetTown.enterRadiusMeters || 2600) / 111132;
    const offsets = [
      enterDeg * 1.8, // outside
      enterDeg * 1.2, // outside
      enterDeg * 0.85, // enters geofence -> announce ONCE
      enterDeg * 1.08, // boundary jitter outside enterRadius but inside exitRadius (1.35x) -> must NOT re-trigger
      enterDeg * 0.90, // still inside hysteresis -> must NOT re-trigger
      enterDeg * 1.15, // still inside hysteresis -> must NOT re-trigger
      enterDeg * 0.50, // town centre
      enterDeg * 0.10, // town centre
      -enterDeg * 1.5, // exits far side (> exitRadius)
    ];

    const fixes = offsets.map((dLat, i) => ({
      lat: Number((targetTown.lat - dLat).toFixed(5)),
      lon: targetTown.lon,
      accuracy: 12,
      speedMps: 60 / 3.6,
      headingDeg: 0,
      timestamp: baseTime + i * 3500,
      note: `Boundary test near ${targetTown.name} (step ${i + 1}/${offsets.length})`,
    }));

    tracks.push({
      id: 'settlement-hysteresis',
      name: `Acceptance Test: ${targetTown.name} Geofence Hysteresis`,
      description: 'Oscillates across the town edge inside the hysteresis band to verify entry is announced once without spamming.',
      fixes,
    });
  }

  return tracks;
}

export class TrackSimulator {
  constructor({ onFix, onStateChange }) {
    this.onFix = onFix;
    this.onStateChange = onStateChange;
    this.timer = null;
    this.track = null;
    this.index = 0;
    this.running = false;
    this.intervalMs = 900;
  }

  start(track, intervalMs = 900) {
    this.stop();
    if (!track || !track.fixes?.length) return;
    this.track = track;
    this.index = 0;
    this.intervalMs = Math.max(150, intervalMs);
    this.running = true;
    this._emitState();
    this._step();
  }

  _step() {
    if (!this.running || !this.track) return;
    if (this.index >= this.track.fixes.length) {
      this.stop(true);
      return;
    }
    const raw = this.track.fixes[this.index];
    this.index++;
    // Deliver with live wall-clock timestamp offset so cooldowns behave realistically during replay
    const fix = {
      ...raw,
      timestamp: Date.now(),
      simulated: true,
    };
    this.onFix(fix);
    this._emitState();

    if (this.running) {
      this.timer = setTimeout(() => this._step(), this.intervalMs);
    }
  }

  stop(completed = false) {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    const wasRunning = this.running;
    this.running = false;
    if (wasRunning || completed) {
      this._emitState(completed);
    }
  }

  _emitState(completed = false) {
    if (this.onStateChange) {
      this.onStateChange({
        running: this.running,
        completed,
        trackName: this.track?.name || null,
        index: this.index,
        total: this.track?.fixes?.length || 0,
      });
    }
  }
}
