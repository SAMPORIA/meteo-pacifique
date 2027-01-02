// Accès aux grilles de prévision (un fichier .bin.gz par échéance).
const pad3 = (h) => String(h).padStart(3, '0');
export const KT = 1.943844; // m/s -> nœuds

async function gunzip(buf) {
  const u8 = new Uint8Array(buf);
  // Certains serveurs décompressent déjà à la volée : on ne décompresse que si l'en-tête gzip est présent.
  if (u8[0] === 0x1f && u8[1] === 0x8b) {
    const stream = new Blob([buf]).stream().pipeThrough(new DecompressionStream('gzip'));
    return new Response(stream).arrayBuffer();
  }
  return buf;
}

export class Forecast {
  constructor(manifest, baseUrl) {
    this.m = manifest;
    this.base = baseUrl;
    this.hours = manifest.hours;
    this.g = manifest.grid;
    this.n = this.g.ni * this.g.nj;
    this.vars = manifest.vars;
    this.vi = Object.fromEntries(this.vars.map((v, i) => [v.id, i]));
    this.runMs = Date.parse(manifest.run);
    this.maxH = this.hours[this.hours.length - 1];
    this._raw = new Map();    // heure -> Promise<ArrayBuffer compressé>
    this._dec = new Map();    // heure -> Int16Array (LRU par ordre d'insertion)
    this._decP = new Map();
    this.loaded = 0;
  }

  url(h) { return `${this.base}${this.m.path.replace('{hhh}', pad3(h))}?v=${this.m.run_id}`; }

  /** Cache navigateur persistant (Cache Storage) : un run déjà reçu ne se retélécharge pas d'une visite à l'autre. */
  _store() {
    if (!this._storeP) {
      this._storeP = (async () => {
        try {
          if (!('caches' in globalThis)) return null;
          const pre = `meteo-${this.m.model}-`, name = pre + this.m.run_id;
          for (const k of await caches.keys()) if (k.startsWith(pre) && k !== name) await caches.delete(k);   // anciens runs
          return await caches.open(name);
        } catch { return null; }
      })();
    }
    return this._storeP;
  }

  async _download(u) {
    // Dans l'APK, Android retire l'extension .gz des fichiers embarqués : on retente sans elle.
    let r = await fetch(u);
    if (!r.ok && u.includes('.gz')) r = await fetch(u.replace('.gz', ''));
    return r;
  }

  _getRaw(h) {
    if (!this._raw.has(h)) {
      const u = this.url(h);
      const p = (async () => {
        const store = await this._store();
        let r = store ? await store.match(u).catch(() => null) : null;
        if (!r) {
          r = await this._download(u);
          if (!r.ok) throw new Error(`f${pad3(h)} : HTTP ${r.status}`);
          if (store) store.put(u, r.clone()).catch(() => {});
        }
        const b = await r.arrayBuffer();
        this.loaded++;
        return b;
      })();
      p.catch(() => this._raw.delete(h));
      this._raw.set(h, p);
    }
    return this._raw.get(h);
  }

  /** Décode une échéance (mise en cache, 14 au plus en mémoire). */
  async step(h) {
    if (this._dec.has(h)) {
      const v = this._dec.get(h); this._dec.delete(h); this._dec.set(h, v); // rafraîchit le LRU
      return v;
    }
    if (!this._decP.has(h)) {
      const p = this._getRaw(h).then(gunzip).then((ab) => {
        const arr = new Int16Array(ab);
        this._dec.set(h, arr);
        while (this._dec.size > 14) this._dec.delete(this._dec.keys().next().value);
        this._decP.delete(h);
        return arr;
      });
      p.catch(() => this._decP.delete(h));
      this._decP.set(h, p);
    }
    return this._decP.get(h);
  }

  /** Décode sans toucher au cache (utilisé pour les séries complètes). */
  async stepOnce(h) {
    if (this._dec.has(h)) return this._dec.get(h);
    return new Int16Array(await gunzip(await this._getRaw(h)));
  }

  bracket(t) {
    const H = this.hours;
    t = Math.min(Math.max(t, 0), this.maxH);
    let i = 0;
    while (i < H.length - 2 && H[i + 1] <= t) i++;
    const a = H[i], b = H[i + 1];
    return [a, b, (t - a) / (b - a)];
  }

  async ensure(t) {
    const [a, b] = this.bracket(t);
    await Promise.all([this.step(a), this.step(b)]);
  }

  ready(t) {
    const [a, b] = this.bracket(t);
    return this._dec.has(a) && this._dec.has(b);
  }

  _plane(arr, id) {
    const vi = this.vi[id], n = this.n, s = this.vars[vi].scale, off = this.vars[vi].offset || 0, miss = this.m.missing;
    const out = new Float32Array(n);
    const o = vi * n;
    for (let k = 0; k < n; k++) { const v = arr[o + k]; out[k] = v === miss ? NaN : v / s - off; }
    return out;
  }

  /** Grille d'une variable à l'heure t (interpolation linéaire entre deux échéances). */
  field(id, t) {
    const [a, b, w] = this.bracket(t);
    const A = this._dec.get(a), B = this._dec.get(b);
    if (!A || !B) return null;
    const pa = this._plane(A, id);
    if (w < 1e-3 || a === b) return pa;
    const pb = this._plane(B, id);
    for (let k = 0; k < pa.length; k++) pa[k] = pa[k] + (pb[k] - pa[k]) * w;
    return pa;
  }

  /** Intensité de pluie (mm/h) à l'heure t, chaque échéance étant ramenée à la durée de son intervalle. */
  rate(t) {
    const [a, b, w] = this.bracket(t);
    const A = this._dec.get(a), B = this._dec.get(b);
    if (!A || !B) return null;
    const dtOf = (h) => { const i = this.hours.indexOf(h); return i > 0 ? h - this.hours[i - 1] : NaN; };
    const rb = this._plane(B, 'precip');
    const db = dtOf(b);
    for (let k = 0; k < rb.length; k++) rb[k] /= db;
    const da = dtOf(a);
    if (Number.isNaN(da)) return rb;              // échéance 0 : pas de cumul, on reprend la suivante
    const ra = this._plane(A, 'precip');
    for (let k = 0; k < ra.length; k++) ra[k] = ra[k] / da + (rb[k] - ra[k] / da) * w;
    return ra;
  }

  /** Grille de l'échéance exacte (sans interpolation), ou null si non décodée. */
  plane(id, h) {
    const A = this._dec.get(h);
    return A ? this._plane(A, id) : null;
  }

  nearestHour(t) {
    const [a, b, w] = this.bracket(t);
    return w < 0.5 ? a : b;
  }

  /** Précharge toutes les échéances (octets compressés), en commençant par celles proches de l'heure affichée. */
  async prefetchAll(onProgress, cancelled = () => false, getT = () => 0, workers = 4) {
    const rest = new Set(this.hours);
    const next = () => {
      const t = getT();
      let best = null, bs = Infinity;
      for (const h of rest) { const s = h >= t ? h - t : 1000 + (t - h); if (s < bs) { bs = s; best = h; } }
      if (best !== null) rest.delete(best);
      return best;
    };
    const worker = async () => {
      for (let h = next(); h !== null && !cancelled(); h = next()) {
        try { await this._getRaw(h); } catch { /* réessayé à la demande */ }
        onProgress?.(this.loaded / this.hours.length);
      }
    };
    await Promise.all(Array.from({ length: workers }, worker));
  }

  /** Interpolation bilinéaire d'une grille en (lon, lat). */
  sample(arr, lon, lat) {
    const g = this.g;
    let x = (((lon - g.lon0) % 360) + 360) % 360 / g.dlon;
    const y = (g.lat0 - lat) / g.dlat;
    if (x > g.ni - 1 || y < 0 || y > g.nj - 1) return NaN;
    const i = Math.min(Math.floor(x), g.ni - 2), j = Math.min(Math.floor(y), g.nj - 2);
    const fx = x - i, fy = y - j, k = j * g.ni + i;
    return (arr[k] * (1 - fx) + arr[k + 1] * fx) * (1 - fy) + (arr[k + g.ni] * (1 - fx) + arr[k + g.ni + 1] * fx) * fy;
  }

  inDomain(lon, lat) {
    const g = this.g;
    const x = (((lon - g.lon0) % 360) + 360) % 360 / g.dlon;
    const y = (g.lat0 - lat) / g.dlat;
    return x >= 0 && x <= g.ni - 1 && y >= 0 && y <= g.nj - 1;
  }

  /** Série temporelle complète en un point (toutes les échéances). */
  async series(lon, lat) {
    const out = { hours: this.hours, wind: [], gust: [], pres: [], rain: [], mm: [], dir: [], temp: [], tcc: [] };
    const g = this.g, n = this.n;
    const x = (((lon - g.lon0) % 360) + 360) % 360 / g.dlon, y = (g.lat0 - lat) / g.dlat;
    const i = Math.min(Math.floor(x), g.ni - 2), j = Math.min(Math.floor(y), g.nj - 2);
    const fx = x - i, fy = y - j;
    const k = j * g.ni + i;
    const interp = (arr, vi) => {
      const s = this.vars[vi].scale, off = this.vars[vi].offset || 0, o = vi * n, miss = this.m.missing;
      const v = [arr[o + k], arr[o + k + 1], arr[o + k + g.ni], arr[o + k + g.ni + 1]];
      if (v.some((q) => q === miss)) return NaN;
      return ((v[0] * (1 - fx) + v[1] * fx) * (1 - fy) + (v[2] * (1 - fx) + v[3] * fx) * fy) / s - off;
    };
    const vi = this.vi;
    for (let idx = 0; idx < this.hours.length; idx++) {
      const h = this.hours[idx];
      const arr = await this.stepOnce(h);
      const u = interp(arr, vi.u10), v = interp(arr, vi.v10);
      out.wind.push(Math.hypot(u, v) * KT);
      out.dir.push(Number.isFinite(u) ? (((270 - (Math.atan2(v, u) * 180) / Math.PI) % 360) + 360) % 360 : NaN);   // d'où vient le vent
      out.gust.push(interp(arr, vi.gust) * KT);
      out.pres.push(interp(arr, vi.prmsl) / 1);
      const dt = idx === 0 ? NaN : h - this.hours[idx - 1];
      const mm = interp(arr, vi.precip);
      out.mm.push(mm);                                   // mm sur l'intervalle
      out.rain.push(mm / dt);                            // mm/h moyens
      out.temp.push(interp(arr, vi.t2m));
      out.tcc.push(vi.tcc === undefined ? NaN : interp(arr, vi.tcc));     // nébulosité % (runs publiés avant son ajout : absente)
    }
    return out;
  }
}

export async function loadForecast(bases) {
  let lastErr;
  for (const base of bases) {
    try {
      const ctl = new AbortController();
      const to = setTimeout(() => ctl.abort(), 8000);
      const r = await fetch(`${base}manifest.json?t=${Math.floor(Date.now() / 60000)}`, { signal: ctl.signal });
      clearTimeout(to);
      if (!r.ok) throw new Error(`manifest HTTP ${r.status}`);
      return new Forecast(await r.json(), base);
    } catch (e) { lastErr = e; }
  }
  throw lastErr ?? new Error('Aucune source de données');
}
