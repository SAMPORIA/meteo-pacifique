// Pictogrammes météo (ciel + pluie) pour le tableau chiffré, dessinés en SVG, sans image à charger.
// Les règles suivent celles des applications grand public : nébulosité totale (%) + intensité de pluie (mm/h) + jour/nuit.
const RAD = Math.PI / 180;

/** Le soleil est-il levé en (lat, lon) à l'instant ms (UTC) ? Formule astronomique simplifiée (±1 min), horizon à -0,83°. */
export function sunUp(ms, lat, lon) {
  const d = ms / 86400000 + 2440587.5 - 2451545.0;                  // jours depuis J2000
  const g = ((357.529 + 0.98560028 * d) % 360) * RAD;
  const q = (280.459 + 0.98564736 * d) % 360;
  const L = (q + 1.915 * Math.sin(g) + 0.02 * Math.sin(2 * g)) * RAD;
  const e = (23.439 - 3.6e-7 * d) * RAD;
  const decl = Math.asin(Math.sin(e) * Math.sin(L));
  const ra = Math.atan2(Math.cos(e) * Math.sin(L), Math.cos(L));
  const gmst = ((280.46061837 + 360.98564736629 * d) % 360) * RAD;
  const H = gmst + lon * RAD - ra;
  const la = lat * RAD;
  const el = Math.asin(Math.sin(la) * Math.sin(decl) + Math.cos(la) * Math.cos(decl) * Math.cos(H));
  return el > -0.0145;
}

/** Catégorie de ciel : { sky: clear|few|part|over|none, rain: 0..3, night }. tcc en %, rate en mm/h. */
export function classify(tcc, rate, night, mm = NaN) {
  const r = Number.isFinite(rate) ? rate : 0;
  // `trace` suit la colonne « Pluie » du tableau (0,1 mm sur l'intervalle)
  const rain = r >= 4 ? 3 : r >= 1 ? 2 : r >= 0.15 ? 1 : 0;
  const trace = !rain && mm >= 0.1;                                // trace de pluie : ciel inchangé + petite goutte
  let sky;
  if (!Number.isFinite(tcc)) sky = rain ? 'over' : 'none';
  else sky = tcc < 15 ? 'clear' : tcc < 40 ? 'few' : tcc < 72 ? 'part' : 'over';
  if (rain && sky === 'clear') sky = 'few';                      // de la pluie sans nuage n'existe pas
  return { sky, rain, night: !!night, trace };
}

export const SKY_LABEL = {
  clear: 'Dégagé', few: 'Peu nuageux', part: 'Éclaircies', over: 'Nuageux', none: '',
};
export const RAIN_LABEL = ['', 'Pluie faible', 'Pluie', 'Forte pluie'];

const CLOUD = 'M10 24h13a4.5 4.5 0 0 0 .6-8.96A7 7 0 0 0 10.2 14.2 5 5 0 0 0 10 24z';
const RAYS = [0, 45, 90, 135, 180, 225, 270, 315]
  .map((a) => `<line x1="16" y1="3.5" x2="16" y2="6.2" transform="rotate(${a} 16 16)"/>`).join('');
const sun = (t = '') => `<g transform="${t}"><circle cx="16" cy="16" r="5.6" fill="#ffc83d"/><g stroke="#ffc83d" stroke-width="2" stroke-linecap="round">${RAYS}</g></g>`;
const moon = (t = '') => `<g transform="${t}"><path d="M21.5 21.4A9.2 9.2 0 0 1 12.3 6.6a9.6 9.6 0 1 0 9.2 14.8z" fill="#dfe8f2"/></g>`;
const cloud = (t = '', fill = '#eef4f9') => `<path transform="${t}" d="${CLOUD}" fill="${fill}"/>`;
const drops = (n, y = 0) => {
  const xs = n === 1 ? [16] : n === 2 ? [13, 19] : [11, 16, 21];
  const len = n === 3 ? 4.2 : 3;
  return `<g stroke="#4db8ff" stroke-width="2" stroke-linecap="round">${xs.map((x, i) => {
    const o = (i % 2) * 1.6;
    return `<line x1="${x}" y1="${25.6 + y + o}" x2="${x - 1}" y2="${25.6 + y + o + len}"/>`;
  }).join('')}</g>`;
};

/** SVG du pictogramme (32×32) pour une catégorie renvoyée par classify(). */
export function skySvg({ sky, rain, night, trace }) {
  if (sky === 'none' && !trace) return '';
  const body = night ? moon : sun;
  let g = '';
  if (rain) {
    const dark = rain === 3 ? '#b4c2cf' : '#dbe5ee';
    const up = 'translate(0 -4.5)';
    if (sky === 'few' || sky === 'part') g = body(night ? 'translate(0 -1) scale(.72)' : 'translate(-1.5 -2) scale(.72)') + cloud(`${up} translate(2 0)`, dark);
    else g = cloud('translate(-3.5 -6) scale(.85)', '#9fb0bf') + cloud(`${up} translate(1 0)`, dark);
    g += drops(rain, -0.5);
  } else if (sky === 'clear') g = body();
  else if (sky === 'few') g = body(night ? 'translate(0 -1) scale(.72)' : 'translate(-1.5 -2) scale(.72)') + cloud('translate(3.5 0) scale(.78) translate(4 6.5)');
  else if (sky === 'part') g = body(night ? 'translate(0 -1) scale(.72)' : 'translate(-1.5 -2) scale(.72)') + cloud('translate(1.5 0)');
  else g = cloud('translate(-3.5 -5) scale(.85)', '#9fb0bf') + cloud('translate(1 0)');
  if (trace) g += '<path d="M26 19.2c-1.5 2.2-2.6 3.6-2.6 5.2a2.6 2.6 0 0 0 5.2 0c0-1.6-1.100-3-2.600-5.200z" fill="#4db8ff"/>';
  return `<svg class="wx" viewBox="0 0 32 32" aria-hidden="true">${g}</svg>`;
}

/** Libellé lisible d'une catégorie (info-bulle). */
export function skyText({ sky, rain, night, trace }) {
  if (sky === 'none' && !trace) return '';
  const base = sky === 'clear' && night ? 'Ciel dégagé (nuit)' : SKY_LABEL[sky];
  return rain ? `${base} · ${RAIN_LABEL[rain].toLowerCase()}` : trace ? `${base} · traces de pluie` : base;
}
