// Prévisions meteoblue (Learning MultiModel) par point : quelques lieux, publiés par le workflow (clé gardée côté serveur).
let cache = null;

export async function loadMeteoblue(urls) {
  if (cache) return cache;
  cache = (async () => {
    for (const u of urls) {
      try {
        const r = await fetch(u, { cache: 'no-cache' });
        if (r.ok) return await r.json();
      } catch { /* source suivante */ }
    }
    return null;
  })();
  return cache;
}

function distKm(lon1, lat1, lon2, lat2) {
  return Math.hypot((lon2 - lon1) * Math.cos((lat1 * Math.PI) / 180), lat2 - lat1) * 111.2;
}

/** Lieu meteoblue le plus proche (≤ maxKm) du point demandé, ou null. */
export function nearest(doc, lon, lat, maxKm = 8) {
  if (!doc?.places?.length) return null;
  let best = null, bd = 1e9;
  for (const p of doc.places) { const d = distKm(lon, lat, p.lon, p.lat); if (d < bd) { bd = d; best = p; } }
  return bd <= maxKm ? best : null;
}

// Nébulosité (%) déduite du pictogramme meteoblue (1 = ensoleillé … 4 = couvert ; 5 brouillard ; 6-17 = temps à pluie).
const CODE_TCC = { 1: 5, 2: 22, 3: 50, 4: 95, 5: 90, 6: 95, 7: 65, 8: 75, 9: 95, 10: 65, 11: 85, 12: 95, 13: 95, 14: 85, 15: 85, 16: 80, 17: 80 };
const codeTcc = (c) => (c == null ? NaN : CODE_TCC[c > 17 ? c - 17 : c] ?? NaN);

/** Série au même format que F.series() : valeurs meteoblue sur les colonnes du modèle affiché (F.runMs + h).
 *  `base` (série du modèle) fournit la nébulosité tant que le fichier meteoblue n'a pas de pictogrammes. */
export function align(F, hours, p, base = null) {
  const n = hours.length;
  const out = { name: p.name, hours, temp: [], wind: [], gust: [], dir: [], mm: [], rain: [], pres: [], tcc: [] };
  const idx = (ms) => Math.round((ms - p.t0) / 3.6e6);
  const get = (a, i) => (i >= 0 && i < a.length && a[i] != null ? a[i] : NaN);
  for (let k = 0; k < n; k++) {
    const ms = F.runMs + hours[k] * 3.6e6, i = idx(ms);
    out.temp.push(get(p.temp, i)); out.wind.push(get(p.wind, i)); out.gust.push(get(p.gust, i));
    out.dir.push(get(p.dir, i)); out.pres.push(get(p.pres, i));
    const c = p.code ? codeTcc(get(p.code, i)) : NaN;
    out.tcc.push(Number.isFinite(c) ? c : base?.tcc?.[k] ?? NaN);
    // pluie : somme des heures de l'intervalle (h-dt, h] comme pour le modèle
    const dt = k === 0 ? 0 : hours[k] - hours[k - 1];
    let s = 0, any = false;
    for (let q = 0; q < dt; q++) { const v = get(p.rain, i - q); if (Number.isFinite(v)) { s += v; any = true; } }
    const mm = any ? s : NaN;
    out.mm.push(mm);
    out.rain.push(dt > 0 ? mm / dt : NaN);   // mm/h moyens, comme le modèle
  }
  return out;
}
