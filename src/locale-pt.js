/**
 * Portuguese (pre-1990 European spelling) labels for bundled corridor data that ships in English.
 * Exact-match lookup: anything not listed (place names, OSM names) is left untouched, so it is
 * safe to apply repeatedly and to packs already stored on the device.
 */

const TEXT_PT = {
  'Mozambique EN1: Maputo to Maxixe (Inhambane)': 'EN1: Maputo → Maxixe',
  'Maxixe, Inhambane Province': 'Maxixe, Inhambane',
  'Inhambane City': 'Cidade de Inhambane',
  '© OpenStreetMap contributors (ODbL). Road signs always take precedence.':
    '© contribuidores do OpenStreetMap (ODbL).',
  'Petrol Station (unnamed in OSM)': 'Bomba sem nome no mapa',
  'Health Facility (unnamed in OSM)': 'Unidade de saúde sem nome no mapa',
  'Vehicle Repair (unnamed in OSM)': 'Oficina sem nome no mapa',
  'Rest Stop': 'Área de descanso',
};

// Beach entrance id -> [name, shortName, junctionHint]
const BEACH_PT = {
  'beach-ent-macaneta': ['Praia da Macaneta', 'Macaneta', 'Marracuene, virar a leste pela ponte'],
  'beach-ent-bilene': ['Praia do Bilene e lagoa Uembje', 'Bilene', 'cruzamento da Macia, virar a leste'],
  'beach-ent-xai-xai': ['Praia de Xai-Xai', 'Praia de Xai-Xai', 'a leste de Xai-Xai, virar para a costa'],
  'beach-ent-chongoene': ['Praia de Chongoene', 'Chongoene', 'desvio de Chongoene, virar a leste'],
  'beach-ent-chidenguele': ['Chidenguele e Nhambavale', 'Chidenguele e Nhambavale', 'desvio de Chidenguele, virar a leste'],
  'beach-ent-quissico': ['Lagoa de Quissico', 'Lagoa de Quissico', 'desvio na vila de Quissico, virar a leste'],
  'beach-ent-zavora': ['Praia de Závora e farol', 'Praia de Závora', 'a norte de Inharrime, virar a leste'],
  'beach-ent-cumbana-jangamo': ['Cumbana: Coconut Bay e Jangamo', 'Coconut Bay e Jangamo', 'desvio de Cumbana, virar a leste'],
  'beach-ent-lindela-tofo-barra': ['Cruzamento de Lindela: Tofo, Tofinho, Barra e Guinjata', 'Tofo, Barra e Guinjata', 'cruzamento de Lindela, virar a leste'],
  'beach-ent-maxixe-bay': ['Baía da Maxixe e barco para Inhambane', 'Baía da Maxixe', 'marginal da Maxixe, lado leste da EN1'],
};

const tr = text => TEXT_PT[text] ?? text;

export function localizePack(pack) {
  if (!pack) return pack;
  const place = p => (p ? { ...p, name: tr(p.name) } : p);
  return {
    ...pack,
    name: tr(pack.name),
    attribution: tr(pack.attribution),
    origin: place(pack.origin),
    destination: place(pack.destination),
    pois: pack.pois?.map(place),
    beachEntrances: pack.beachEntrances?.map(e => {
      const pt = BEACH_PT[e.id];
      return pt ? { ...e, name: pt[0], shortName: pt[1], junctionHint: pt[2] } : e;
    }),
  };
}

export function formatKmPt(km) {
  return `${String(km).replace('.', ',')} km`;
}

/** Distance label for the display: metres below 1 km, otherwise km with a decimal comma. */
export function formatDistancePt(meters, km) {
  return meters < 1000 ? `${Math.round(meters / 50) * 50} m` : formatKmPt(km.toFixed(1));
}
