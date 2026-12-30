/**
 * Speed evidence policy (V4). Pure functions, no DOM, no I/O.
 * This is the ONLY place that decides whether a road speed limit may be shown on the sign or spoken as a number.
 *
 * Rule: a number is a road limit only when an approved, current, direction-specific evidence record covers the
 * exact stretch being driven. OSM, TomTom, V3, ANE model speeds and historical notices are references, never limits.
 * There is no default limit: missing evidence means null.
 */

export const VEHICLE_CATEGORIES = [
  { id: 'ciclomotor_quadriciclo', labelPt: 'Ciclomotor / quadriciclo', labelEn: 'Moped / quadricycle', insideKmh: 40, outsideKmh: 45 },
  { id: 'motociclo_simples', labelPt: 'Motociclo simples', labelEn: 'Solo motorcycle', insideKmh: 50, outsideKmh: 90 },
  { id: 'motociclo_com_carro', labelPt: 'Motociclo com carro', labelEn: 'Motorcycle with sidecar', insideKmh: 50, outsideKmh: 70 },
  { id: 'ligeiro_passageiros_sem_reboque', labelPt: 'Ligeiro passageiros / misto sem reboque', labelEn: 'Light passenger / mixed (no trailer)', insideKmh: 60, outsideKmh: 120 },
  { id: 'ligeiro_passageiros_com_reboque', labelPt: 'Ligeiro passageiros / misto com reboque', labelEn: 'Light passenger / mixed (with trailer)', insideKmh: 60, outsideKmh: 100 },
  { id: 'ligeiro_mercadorias', labelPt: 'Ligeiro de mercadorias', labelEn: 'Light goods vehicle', insideKmh: 60, outsideKmh: 100 },
  { id: 'pesado_passageiros', labelPt: 'Pesado de passageiros', labelEn: 'Heavy passenger vehicle', insideKmh: 60, outsideKmh: 100 },
  { id: 'pesado_mercadorias_misto', labelPt: 'Pesado de mercadorias / misto', labelEn: 'Heavy goods / mixed vehicle', insideKmh: 60, outsideKmh: 100 },
  { id: 'tractor_agricola', labelPt: 'Tractor agrícola', labelEn: 'Agricultural tractor', insideKmh: 30, outsideKmh: 40 },
];

const DEFAULT_CATEGORY = 'ligeiro_passageiros_sem_reboque';
const NOVICE_CEILING_KMH = 90;

export function resolveVehicleCategory(categoryOrLegacyClass) {
  const id = categoryOrLegacyClass === 'B' ? 'ligeiro_mercadorias' : categoryOrLegacyClass;
  return VEHICLE_CATEGORIES.find(c => c.id === id) || VEHICLE_CATEGORIES.find(c => c.id === DEFAULT_CATEGORY);
}

/**
 * Highest speed the category/driver may ever do on any road (Código da Estrada, art. 33).
 * It is NOT the limit of the road being driven: whether the vehicle is legally inside a locality is unknown.
 */
export function statutoryVehicleCeiling({ category, novice = false } = {}) {
  const { outsideKmh } = resolveVehicleCategory(category);
  return novice ? Math.min(outsideKmh, NOVICE_CEILING_KMH) : outsideKmh;
}

export const EVIDENCE_SCHEMA_VERSION = 1;
const EVIDENCE_SOURCES = new Set(['field_sign_photo', 'official_order', 'official_sign_inventory']);
const text = v => typeof v === 'string' && v.trim().length > 0;
const time = v => (text(v) ? Date.parse(v) : NaN);

function validPoint(p) {
  return Array.isArray(p) && p.length === 2 && p.every(Number.isFinite) && Math.abs(p[0]) <= 180 && Math.abs(p[1]) <= 90;
}

/**
 * Checks that a record is complete, approved and in force at `now`.
 * A boolean flag, a `status: 'verified'` or a lone `verified_at` date never passes.
 * Returns { valid, reason, historical }.
 */
export function validateEvidence(e, now) {
  const no = (reason, historical = false) => ({ valid: false, reason, historical });
  if (!e || typeof e !== 'object') return no('not-an-object');
  if (e.schemaVersion !== EVIDENCE_SCHEMA_VERSION) return no('schema-version');
  if (!Number.isFinite(now)) return no('no-clock');
  for (const key of ['evidenceId', 'datasetId', 'datasetVersion', 'roadRef', 'sourceReference', 'reviewer']) {
    if (!text(e[key])) return no(`missing-${key}`);
  }
  if (!Number.isInteger(e.valueKmh) || e.valueKmh < 5 || e.valueKmh > 120) return no('value-out-of-range');
  if (e.direction !== 'northbound' && e.direction !== 'southbound') return no('direction');
  if (!Number.isFinite(e.startM) || !Number.isFinite(e.endM) || e.startM < 0 || e.endM <= e.startM) return no('extent');
  if (!validPoint(e.startLonLat) || !validPoint(e.endLonLat)) return no('coordinates');
  if (!EVIDENCE_SOURCES.has(e.sourceType)) return no('source-type');
  if (e.vehicleApplicability !== 'all' && !(Array.isArray(e.vehicleApplicability) && e.vehicleApplicability.length
    && e.vehicleApplicability.every(id => VEHICLE_CATEGORIES.some(c => c.id === id)))) return no('vehicle-applicability');
  if (!Array.isArray(e.auditTrail) || !e.auditTrail.length
    || !e.auditTrail.every(a => text(a?.action) && text(a?.by) && Number.isFinite(time(a?.at)))) return no('audit-trail');
  if ('alert_numeric_enabled' in e && e.alert_numeric_enabled !== true) return no('numeric-alert-disabled');

  const observed = time(e.observedAt);
  const from = time(e.validFrom);
  const until = time(e.validUntil);
  if (!Number.isFinite(observed) || observed > now) return no('observed-at');
  if (!Number.isFinite(from) || !Number.isFinite(until) || until <= from) return no('validity-window');
  if (from > now) return no('not-yet-valid');
  if (e.reviewStatus === 'revoked' || e.revokedAt) return no('revoked', true);
  if (e.reviewStatus !== 'approved') return no('not-approved');
  if (until <= now) return no('expired', true);
  return { valid: true, reason: 'approved', historical: false };
}

const appliesTo = (e, categoryId) => e.vehicleApplicability === 'all' || e.vehicleApplicability.includes(categoryId);

/** Extents are measured on one atlas version, so a record never carries over to another one by itself. */
const sameRoad = (e, m) => e?.datasetId === m.datasetId && e.datasetVersion === m.datasetVersion && e.direction === m.direction;

/**
 * Records in force on this road direction for this vehicle. A superseded record stays out for good,
 * even if its successor later expires or is revoked.
 */
export function activeEvidence(evidence, { match, categoryId, now }) {
  const all = Array.isArray(evidence) ? evidence : [];
  const superseded = new Set(all
    .filter(e => e?.reviewStatus === 'approved' || e?.reviewStatus === 'revoked')
    .flatMap(e => (Array.isArray(e.supersedes) ? e.supersedes : [])));
  return all.filter(e => sameRoad(e, match) && validateEvidence(e, now).valid
    && !superseded.has(e.evidenceId) && appliesTo(e, categoryId));
}

/**
 * Single resolution used by the sign, status readout, early warnings, speeding warnings, simulation and voice.
 * `match` comes from AtlasTracker. `references` are unverified values: [{ kmh, source }].
 */
export function resolveSpeedContext({ match = null, evidence = [], references = [], vehicleProfile = {}, gpsState = 'good', now } = {}) {
  const category = resolveVehicleCategory(vehicleProfile.category);
  const ceiling = statutoryVehicleCeiling(vehicleProfile);
  const poor = gpsState !== 'good';
  const matchStatus = poor ? 'poor_gps' : match?.matchStatus ?? 'no_data';
  const confident = matchStatus === 'confident';

  const candidates = [
    ...(confident && Number.isFinite(match.osmReferenceKmh) ? [{ kmh: match.osmReferenceKmh, source: 'OSM V4' }] : []),
    ...(poor ? [] : references),
  ].filter(r => Number.isFinite(r?.kmh) && r.kmh > 0);
  const reference = candidates[0] ?? null;

  const ctx = {
    matchStatus,
    routeRef: confident ? match.routeRef ?? null : null,
    direction: confident ? match.direction : null,
    segmentId: confident ? match.segmentId : null,
    cellId: confident ? match.cellId : null,
    chainageM: confident ? match.chainageM : null,
    distanceToRoadM: match?.distanceToRoadM ?? null,
    postedLimitKmh: null,
    osmReferenceKmh: reference?.kmh ?? null,
    referenceSource: reference?.source ?? null,
    statutoryVehicleCeilingKmh: ceiling,
    effectiveVerifiedCeilingKmh: null,
    evidenceStatus: reference ? 'osm_unverified' : 'unknown',
    evidenceId: null,
    numericRoadLimitVoiceAllowed: false,
    reason: poor ? 'poor-gps' : confident ? 'no-evidence' : match?.reason ?? 'no-atlas',
    datasetVersion: match?.datasetVersion ?? null,
  };
  if (!confident) return ctx;

  const covers = e => match.chainageM >= e.startM && match.chainageM < e.endM;
  const here = activeEvidence(evidence, { match, categoryId: category.id, now }).filter(covers);
  if (!here.length) {
    const past = (Array.isArray(evidence) ? evidence : []).some(e => sameRoad(e, match) && covers(e)
      && validateEvidence(e, now).historical);
    return past ? { ...ctx, evidenceStatus: 'historical', reason: 'evidence-not-in-force' } : ctx;
  }
  if (new Set(here.map(e => e.valueKmh)).size > 1) {
    return { ...ctx, evidenceStatus: 'conflict', reason: 'conflicting-evidence' };
  }
  const [proof] = here;
  return {
    ...ctx,
    postedLimitKmh: proof.valueKmh,
    effectiveVerifiedCeilingKmh: Math.min(proof.valueKmh, ceiling),
    evidenceStatus: 'verified_posted',
    evidenceId: proof.evidenceId,
    numericRoadLimitVoiceAllowed: true,
    reason: 'verified-evidence',
  };
}

/**
 * Next verified REDUCTION ahead on the same direction of travel, or null.
 * Needs a verified limit here too: against an unknown limit nothing can be called a reduction.
 * `isConnected(direction, fromM, toM)` must confirm unbroken road data in between.
 */
export function findVerifiedReduction({ context, match, evidence, vehicleProfile = {}, lookaheadM, isConnected, now }) {
  if (!context?.numericRoadLimitVoiceAllowed || match?.matchStatus !== 'confident') return null;
  const { id: categoryId } = resolveVehicleCategory(vehicleProfile.category);
  const ahead = activeEvidence(evidence, { match, categoryId, now })
    .filter(e => e.startM > match.chainageM && e.startM - match.chainageM <= lookaheadM)
    .sort((a, b) => a.startM - b.startM);
  const next = ahead[0];
  if (!next || next.valueKmh >= context.postedLimitKmh) return null;
  if (ahead.some(e => e !== next && e.startM < next.endM && next.startM < e.endM && e.valueKmh !== next.valueKmh)) return null;
  if (!isConnected(match.direction, match.chainageM, next.startM)) return null;
  return { evidenceId: next.evidenceId, valueKmh: next.valueKmh, distanceAheadM: Math.round(next.startM - match.chainageM) };
}

/** Upgrades settings saved by any older version. The old numeric-voice preference is dropped, whatever its value. */
export function migrateSettings(saved) {
  if (!saved || typeof saved !== 'object') return {};
  const { allowUnvalidatedNumericVoice, ...rest } = saved;
  return rest;
}
