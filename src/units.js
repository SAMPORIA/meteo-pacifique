// Unités d'affichage (réglables, mémorisées sur l'appareil). Les données internes restent en nœuds, °C et hPa.
const KEY = 'meteo.units';
const defaults = { wind: 'kt', temp: 'C', pres: 'hPa' };
let saved = {};
try { saved = JSON.parse(localStorage.getItem(KEY) || '{}'); } catch { /* valeurs par défaut */ }
export const units = { ...defaults, ...saved };

export const OPTIONS = {
  wind: [['kt', 'nœuds'], ['kmh', 'km/h'], ['ms', 'm/s']],
  temp: [['C', '°C'], ['F', '°F']],
  pres: [['hPa', 'hPa'], ['inHg', 'inHg']],
};

export function setUnit(kind, value) {
  units[kind] = value;
  try { localStorage.setItem(KEY, JSON.stringify(units)); } catch { /* stockage indisponible */ }
}

const WIND = { kt: [1, 'nd'], kmh: [1.852, 'km/h'], ms: [0.514444, 'm/s'] };

export function convert(kind, v) {
  if (kind === 'wind') return v * WIND[units.wind][0];
  if (kind === 'temp') return units.temp === 'F' ? (v * 9) / 5 + 32 : v;
  if (kind === 'pres') return units.pres === 'inHg' ? v * 0.02953 : v;
  return v;
}

export function label(kind) {
  if (kind === 'wind') return WIND[units.wind][1];
  if (kind === 'temp') return units.temp === 'F' ? '°F' : '°C';
  if (kind === 'pres') return units.pres;
  if (kind === 'rain') return 'mm/h';
  return '';
}

/** Valeur convertie, arrondie et prête à afficher ('–' si absente). */
export function fmt(kind, v) {
  const x = convert(kind, v);
  if (!Number.isFinite(x)) return '–';
  return kind === 'pres' && units.pres === 'inHg' ? x.toFixed(2) : String(Math.round(x));
}
