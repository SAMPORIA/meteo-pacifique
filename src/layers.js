import { KT } from './data.js';

// Rampes de couleurs : [valeur, '#rrggbb', opacité 0-1]
const WIND = [
  [0, '#3b6fb6', 0.30], [5, '#4a93c4', 0.45], [10, '#46b3a6', 0.55], [15, '#7cc96a', 0.62],
  [20, '#c5dc45', 0.68], [25, '#f3d23c', 0.72], [30, '#f2a22e', 0.76], [40, '#e65a2e', 0.80],
  [50, '#c9244b', 0.84], [64, '#8d1f90', 0.86], [80, '#5b1a70', 0.88],
];
const RAIN = [
  [0, '#7fc8ff', 0.0], [0.1, '#7fc8ff', 0.35], [0.5, '#3a8de0', 0.6], [1, '#2a62d2', 0.68],
  [2.5, '#35b247', 0.72], [5, '#e6e33c', 0.78], [10, '#f29b2f', 0.82], [20, '#e03a2b', 0.86], [40, '#b01e8a', 0.9],
];
const PRES = [
  [970, '#5b2a86', 0.6], [985, '#3b5fc0', 0.6], [1000, '#3fb4d6', 0.55], [1010, '#9fd9b8', 0.5],
  [1015, '#e8e9c2', 0.5], [1020, '#f3c96b', 0.55], [1030, '#ee8a3a', 0.6],
];
const TEMP = [
  [5, '#4a49b8', 0.6], [12, '#3b8ed6', 0.6], [18, '#46b9b0', 0.6], [22, '#8fd06a', 0.62],
  [26, '#eadc45', 0.66], [30, '#f2a02e', 0.7], [34, '#e65a2e', 0.74], [40, '#a8203f', 0.8],
];

function hex(c) { return [parseInt(c.slice(1, 3), 16), parseInt(c.slice(3, 5), 16), parseInt(c.slice(5, 7), 16)]; }

/** Table de 256 couleurs RGBA entre vmin et vmax. */
export function makeLUT(stops, vmin, vmax) {
  const lut = new Uint8ClampedArray(256 * 4);
  for (let k = 0; k < 256; k++) {
    const v = vmin + (k / 255) * (vmax - vmin);
    let a = stops[0], b = stops[stops.length - 1];
    for (let s = 0; s < stops.length - 1; s++) {
      if (v >= stops[s][0] && v <= stops[s + 1][0]) { a = stops[s]; b = stops[s + 1]; break; }
    }
    const w = b[0] === a[0] ? 0 : Math.min(Math.max((v - a[0]) / (b[0] - a[0]), 0), 1);
    const ca = hex(a[1]), cb = hex(b[1]);
    lut[k * 4] = ca[0] + (cb[0] - ca[0]) * w;
    lut[k * 4 + 1] = ca[1] + (cb[1] - ca[1]) * w;
    lut[k * 4 + 2] = ca[2] + (cb[2] - ca[2]) * w;
    lut[k * 4 + 3] = 255 * (a[2] + (b[2] - a[2]) * w);
  }
  return lut;
}

function speed(F, uId, vId, t, factor) {
  const u = F.field(uId, t), v = F.field(vId, t);
  if (!u || !v) return null;
  const out = new Float32Array(u.length);
  for (let k = 0; k < out.length; k++) out[k] = Math.hypot(u[k], v[k]) * factor;
  return out;
}

export const LAYERS = [
  {
    id: 'wind', label: 'Vent', unit: 'nd', vmin: 0, vmax: 70, stops: WIND, ticks: [0, 10, 20, 30, 40, 50, 64],
    value: (F, t) => speed(F, 'u10', 'v10', t, KT), wind: ['u10', 'v10'],
  },
  {
    id: 'gust', label: 'Rafales', unit: 'nd', vmin: 0, vmax: 90, stops: WIND, ticks: [0, 20, 30, 40, 50, 64, 80],
    value: (F, t) => { const g = F.field('gust', t); if (!g) return null; for (let k = 0; k < g.length; k++) g[k] *= KT; return g; },
    wind: ['u10', 'v10'],
  },
  {
    id: 'rain', label: 'Pluie', unit: 'mm/h', vmin: 0, vmax: 40, stops: RAIN, ticks: [0.1, 1, 2.5, 5, 10, 20, 40],
    value: (F, t) => F.rate(t), wind: ['u10', 'v10'],
    // échelle quasi logarithmique : on écrase les faibles valeurs pour garder de la lisibilité
    scale: (v) => Math.sqrt(v / 40) * 40,
  },
  {
    id: 'pres', label: 'Pression', unit: 'hPa', vmin: 970, vmax: 1030, stops: PRES, ticks: [975, 990, 1000, 1010, 1020, 1030],
    value: (F, t) => F.field('prmsl', t), wind: ['u10', 'v10'],
  },
  {
    id: 'temp', label: 'Température', unit: '°C', vmin: 5, vmax: 40, stops: TEMP, ticks: [10, 18, 22, 26, 30, 34, 40],
    value: (F, t) => F.field('t2m', t), wind: ['u10', 'v10'],
  },
  {
    id: 'w850', label: 'Vent 1500 m', unit: 'nd', vmin: 0, vmax: 70, stops: WIND, ticks: [0, 10, 20, 30, 40, 50, 64],
    value: (F, t) => speed(F, 'u850', 'v850', t, KT), wind: ['u850', 'v850'],
  },
];

// Pluie : les valeurs sont mises à la racine pour un dégradé plus lisible (LUT sur l'échelle transformée).
for (const L of LAYERS) {
  if (L.scale) {
    const lutStops = L.stops.map(([v, c, a]) => [L.scale(v), c, a]);
    L.lut = makeLUT(lutStops, L.scale(L.vmin), L.scale(L.vmax));
    L.toIndex = (v) => (L.scale(v) - L.scale(L.vmin)) / (L.scale(L.vmax) - L.scale(L.vmin));
  } else {
    L.lut = makeLUT(L.stops, L.vmin, L.vmax);
    L.toIndex = (v) => (v - L.vmin) / (L.vmax - L.vmin);
  }
}

const KIND = { wind: 'wind', gust: 'wind', w850: 'wind', temp: 'temp', pres: 'pres', rain: 'rain' };
for (const L of LAYERS) L.kind = KIND[L.id];
