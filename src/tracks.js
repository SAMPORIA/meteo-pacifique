// Trajectoires de cyclones / dépressions tropicales (ECMWF, tracks.json).
// Dessinées sur un canevas au-dessus des couches météo, avec la même projection (View).
import { fmt, label } from './units.js';

const MS_TO_KT = 1.94384;
const CLASSES = [                        // vent moyen à 10 m (m/s), d'après la prévision du modèle
  [32.7, '#ff4fd8', 'Cyclone tropical'],
  [24.5, '#ff5a4d', 'Forte tempête'],
  [17.2, '#ff9f43', 'Tempête tropicale'],
  [0, '#7cc8ff', 'Dépression / perturbation'],
];
export const colorFor = (w) => (CLASSES.find((c) => (w ?? 0) >= c[0]) || CLASSES[3])[1];
export const classFor = (w) => (CLASSES.find((c) => (w ?? 0) >= c[0]) || CLASSES[3])[2];

export async function loadTracks(urls) {
  let err;
  for (const u of urls) {
    try {
      const r = await fetch(u, { cache: 'no-cache' });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const d = await r.json();
      d.runMs = Date.parse(d.run);
      return d;
    } catch (e) { err = e; }
  }
  throw err;
}

/** Position interpolée d'une trace [[h, lon, lat, hPa, m/s], …] à l'heure h (null hors de la trace). */
export function at(pts, h) {
  if (!pts.length || h < pts[0][0] || h > pts[pts.length - 1][0]) return null;
  let i = 0;
  while (i < pts.length - 1 && pts[i + 1][0] <= h) i++;
  const a = pts[i], b = pts[Math.min(i + 1, pts.length - 1)];
  const f = b[0] === a[0] ? 0 : (h - a[0]) / (b[0] - a[0]);
  const mix = (x, y) => (x == null || y == null ? (x ?? y) : x + (y - x) * f);
  return { lon: mix(a[1], b[1]), lat: mix(a[2], b[2]), p: mix(a[3], b[3]), w: mix(a[4], b[4]), h };
}

export class Tracks {
  constructor(canvas, view) {
    this.cv = canvas; this.view = view;
    this.data = null; this.showEns = false; this.on = true;
    this.now = [];           // positions « à l'heure affichée » : { s, p } (tempête) et { q } (membres)
    this.members = [];
    this.timeLabel = '';
  }

  resize() {
    const dpr = Math.min(window.devicePixelRatio || 1, 2.5), r = this.cv.getBoundingClientRect();
    this.cv.width = Math.max(1, Math.round(r.width * dpr)); this.cv.height = Math.max(1, Math.round(r.height * dpr));
    this.dpr = dpr; this.w = r.width; this.h = r.height;
  }

  setData(d) { this.data = d; this.draw(); }

  applyVisibility() { this.draw(); }

  /** Met à jour les positions à l'heure affichée ; hModel = heures depuis le début du run du modèle affiché. */
  update(modelRunMs, hModel, timeLabel) {
    this.modelRunMs = modelRunMs; this.hModel = hModel; this.timeLabel = timeLabel;
    this.draw();
  }

  draw() {
    const c = this.cv.getContext('2d'), v = this.view, d = this.data;
    if (!this.w) this.resize();
    c.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    c.clearRect(0, 0, this.w, this.h);
    if (!d || !this.on) return;
    const X = (lon) => v.X(lon), Y = (lat) => v.Y(lat);
    const path = (pts, a = 0, b = pts.length - 1) => {
      c.beginPath();
      let prev = null;
      for (let i = a; i <= b; i++) {
        const x = X(pts[i][1]), y = Y(pts[i][2]);
        if (prev === null || Math.abs(x - prev) > this.w) c.moveTo(x, y); else c.lineTo(x, y);
        prev = x;
      }
    };
    c.lineJoin = 'round'; c.lineCap = 'round';
    if (this.showEns) {
      c.strokeStyle = 'rgba(255,255,255,0.3)'; c.lineWidth = 1;
      for (const s of d.storms) for (const m of s.members) { path(m); c.stroke(); }
    }
    const h = this.hModel + ((this.modelRunMs ?? d.runMs) - d.runMs) / 3.6e6;   // heures depuis le run des trajectoires
    for (const s of d.storms) {
      const P = s.hres;
      if (P.length > 1) {
        c.strokeStyle = 'rgba(4,14,22,0.75)'; c.lineWidth = 7; path(P); c.stroke();
        c.lineWidth = 3.5;
        for (let i = 0; i < P.length - 1; i++) {
          c.strokeStyle = colorFor(Math.max(P[i][4] ?? 0, P[i + 1][4] ?? 0));
          path(P, i, i + 1); c.stroke();
        }
      }
      for (const p of P) {                              // un point toutes les 6 h, plus gros à minuit UTC
        const big = p[0] % 24 === 0;
        c.beginPath(); c.arc(X(p[1]), Y(p[2]), big ? 4.5 : 2.6, 0, 7);
        c.fillStyle = colorFor(p[4]); c.fill(); c.lineWidth = 1; c.strokeStyle = '#04121b'; c.stroke();
      }
    }
    if (this.showEns) {                                 // nuage des membres à l'heure affichée
      c.fillStyle = 'rgba(255,255,255,0.8)';
      for (const s of d.storms) for (const m of s.members) {
        const q = at(m, h); if (!q) continue;
        c.beginPath(); c.arc(X(q.lon), Y(q.lat), 2.6, 0, 7); c.fill();
      }
    }
    c.font = '600 12px system-ui, sans-serif'; c.textBaseline = 'middle';
    for (const s of d.storms) {                         // position à l'heure affichée + étiquette
      const p = at(s.hres, h); if (!p) continue;
      const x = X(p.lon), y = Y(p.lat), col = colorFor(p.w);
      c.beginPath(); c.arc(x, y, 9, 0, 7); c.fillStyle = 'rgba(4,18,27,0.85)'; c.fill();
      c.lineWidth = 3.5; c.strokeStyle = col; c.stroke();
      const kt = p.w != null ? p.w * MS_TO_KT : null;
      const txt = `${s.name || s.id}${p.p ? `  ${fmt('pres', p.p)} ${label('pres')}` : ''}${kt != null ? `  ${fmt('wind', kt)} ${label('wind')}` : ''}`;
      const tw = c.measureText(txt).width;
      c.fillStyle = 'rgba(4,18,27,0.88)'; c.strokeStyle = col; c.lineWidth = 1.5;
      c.beginPath(); c.roundRect(x + 14, y - 11, tw + 14, 22, 8); c.fill(); c.stroke();
      c.fillStyle = '#fff'; c.fillText(txt, x + 21, y + 0.5);
    }
  }

  summary() {
    if (!this.data) return 'Trajectoires indisponibles.';
    const n = this.data.storms.length;
    return `${n} système${n > 1 ? 's' : ''} suivi${n > 1 ? 's' : ''} par ECMWF (run du ${this.data.run.slice(8, 10)}/${this.data.run.slice(5, 7)} ${this.data.run.slice(11, 13)} h UTC).`;
  }
}
