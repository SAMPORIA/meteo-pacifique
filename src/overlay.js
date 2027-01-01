// Dessin canvas par-dessus la carte MapLibre : couleurs, isobares, côtes, lieux, particules de vent.
const RAD = Math.PI / 180;
const lat2my = (lat) => 0.5 - Math.log(Math.tan(Math.PI / 4 + (lat * RAD) / 2)) / (2 * Math.PI);
const my2lat = (my) => Math.atan(Math.sinh(Math.PI * (1 - 2 * my))) / RAD;
const mod = (a, n) => ((a % n) + n) % n;

/** Projection Mercator identique à MapLibre (tuiles de 512 px, sans rotation ni inclinaison). */
export class View {
  constructor(map) { this.map = map; this.w = 1; this.h = 1; this.update(); }
  update() {
    const c = this.map.getCenter();
    this.clng = c.lng; this.cmy = lat2my(c.lat);
    this.ws = 512 * Math.pow(2, this.map.getZoom());
    this.zoom = this.map.getZoom();
  }
  X(lng) { let d = lng - this.clng; d -= 360 * Math.round(d / 360); return this.w / 2 + (d / 360) * this.ws; }
  Y(lat) { return this.h / 2 + (lat2my(lat) - this.cmy) * this.ws; }
  lngAt(x) { return this.clng + ((x - this.w / 2) / this.ws) * 360; }
  latAt(y) { return my2lat(this.cmy + (y - this.h / 2) / this.ws); }
}

function sizeCanvas(c) {
  const dpr = Math.min(window.devicePixelRatio || 1, 2.5);
  const r = c.getBoundingClientRect();
  c.width = Math.max(1, Math.round(r.width * dpr));
  c.height = Math.max(1, Math.round(r.height * dpr));
  return { w: r.width, h: r.height, dpr };
}

/** Lissage 3x3 léger (un passage) pour des isobares sans crans. */
function smooth(a, ni, nj) {
  const out = new Float32Array(a.length);
  for (let j = 0; j < nj; j++) {
    for (let i = 0; i < ni; i++) {
      let s = 0, w = 0;
      for (let dj = -1; dj <= 1; dj++) {
        for (let di = -1; di <= 1; di++) {
          const jj = j + dj, ii = i + di;
          if (jj < 0 || jj >= nj || ii < 0 || ii >= ni) continue;
          const q = a[jj * ni + ii]; if (q !== q) continue;
          const k = (di === 0 ? 2 : 1) * (dj === 0 ? 2 : 1);
          s += q * k; w += k;
        }
      }
      out[j * ni + i] = w ? s / w : NaN;
    }
  }
  return out;
}

// ---- Isobares : segments de marching squares, en coordonnées de grille (i, j) ----
function isoSegments(p, ni, nj, level) {
  const out = [];
  const lerp = (a, b) => (a === b ? 0.5 : (level - a) / (b - a));
  for (let j = 0; j < nj - 1; j++) {
    for (let i = 0; i < ni - 1; i++) {
      const k = j * ni + i;
      const a = p[k], b = p[k + 1], c = p[k + ni + 1], d = p[k + ni];
      const code = (a > level ? 1 : 0) | (b > level ? 2 : 0) | (c > level ? 4 : 0) | (d > level ? 8 : 0);
      if (code === 0 || code === 15) continue;
      const T = [i + lerp(a, b), j], R = [i + 1, j + lerp(b, c)], B = [i + lerp(d, c), j + 1], L = [i, j + lerp(a, d)];
      const seg = (p1, p2) => out.push(p1[0], p1[1], p2[0], p2[1]);
      switch (code) {
        case 1: case 14: seg(L, T); break;
        case 2: case 13: seg(T, R); break;
        case 3: case 12: seg(L, R); break;
        case 4: case 11: seg(R, B); break;
        case 5: seg(L, T); seg(R, B); break;
        case 6: case 9: seg(T, B); break;
        case 7: case 8: seg(L, B); break;
        case 10: seg(T, R); seg(L, B); break;
        default: break;
      }
    }
  }
  return new Float32Array(out);
}

/** Centres d'action (dépressions / anticyclones) : extrema stricts sur un rayon de ~4°. */
function pressureCentres(p, ni, nj, dlon = 0.25) {
  // rayon ~4° (ou 18 % de la largeur du domaine pour les petits modèles régionaux), exprimé en mailles
  const R = Math.max(8, Math.round(Math.min(4, 0.18 * ni * dlon) / dlon)), step = Math.max(2, Math.round(R / 8)), sub = step, res = [];
  const isExtremum = (i, j, v, low) => {
    for (let dj = -R; dj <= R; dj += sub) {
      for (let di = -R; di <= R; di += sub) {
        const q = p[(j + dj) * ni + i + di];
        if (low ? q < v : q > v) return false;
      }
    }
    return true;
  };
  // relief : écart entre le centre et la moyenne de 16 points sur le cercle de rayon R
  const prominence = (i, j) => {
    let s = 0;
    for (let a = 0; a < 16; a++) {
      const ii = Math.round(i + R * Math.cos((a * Math.PI) / 8)), jj = Math.round(j + R * Math.sin((a * Math.PI) / 8));
      s += p[jj * ni + ii];
    }
    return s / 16 - p[j * ni + i];
  };
  for (let j = R; j < nj - R; j += step) {
    for (let i = R; i < ni - R; i += step) {
      const v = p[j * ni + i];
      if (v !== v) continue;
      if (v < 1012 && isExtremum(i, j, v, true) && prominence(i, j) >= 1.5) res.push({ type: 'D', i, j, v });
      else if (v > 1016 && isExtremum(i, j, v, false) && -prominence(i, j) >= 2) res.push({ type: 'A', i, j, v });
    }
  }
  const kept = [];
  for (const c of res) {
    if (!kept.some((k) => k.type === c.type && Math.hypot(k.i - c.i, k.j - c.j) < R)) kept.push(c);
  }
  return kept;
}

export class Overlay {
  constructor(canvas, view, geo) {
    this.c = canvas; this.ctx = canvas.getContext('2d');
    this.view = view; this.geo = geo;
    this.off = document.createElement('canvas'); this.offCtx = this.off.getContext('2d');
    this.layer = null; this.values = null; this.F = null;
    this.showIso = true; this.marker = null;
    this.isoCache = new Map(); this.isoHour = null; this.centres = [];
    this.BLOCK = 4;
  }

  resize() {
    const s = sizeCanvas(this.c);
    this.w = s.w; this.h = s.h; this.dpr = s.dpr;
    this.view.w = s.w; this.view.h = s.h;
  }

  setForecast(F) { this.F = F; this.isoCache.clear(); }
  setValues(layer, values) { this.layer = layer; this.values = values; }

  setPressureStep(hour) {
    if (!this.F) return;
    if (this.isoHour === hour && this.iso) return;
    let entry = this.isoCache.get(hour);
    if (!entry) {
      const raw = this.F.plane('prmsl', hour);
      if (!raw) return;
      const g = this.F.g;
      const p = smooth(raw, g.ni, g.nj);
      const levels = [];
      for (let lv = 940; lv <= 1050; lv += 2) {
        const segs = isoSegments(p, g.ni, g.nj, lv);
        if (segs.length) levels.push({ lv, segs });
      }
      entry = { levels, centres: pressureCentres(p, g.ni, g.nj, Math.abs(g.dlon)) };
      this.isoCache.set(hour, entry);
      if (this.isoCache.size > 20) this.isoCache.delete(this.isoCache.keys().next().value);
    }
    this.iso = entry; this.isoHour = hour;
  }

  draw(fast = false) {
    const { ctx, w, h, dpr, view } = this;
    this.BLOCK = fast ? 8 : 4;
    view.update();
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);
    if (this.values && this.layer && this.F) this.drawField();
    if (this.showIso && this.iso) this.drawIso();
    this.drawCoast();
    this.drawPlaces();
    if (this.showIso && this.iso) this.drawCentres();
    this.drawMarker();
  }

  drawField() {
    const { view, F, layer, values, BLOCK: b } = this;
    const g = F.g, w = this.w, h = this.h;
    const cw = Math.ceil(w / b), ch = Math.ceil(h / b);
    if (this.off.width !== cw || this.off.height !== ch) { this.off.width = cw; this.off.height = ch; this.img = null; }
    if (!this.img) this.img = this.offCtx.createImageData(cw, ch);
    const px = this.img.data, lut = layer.lut;
    const colI = new Float32Array(cw), rowJ = new Float32Array(ch);
    for (let x = 0; x < cw; x++) {
      const i = mod(view.lngAt((x + 0.5) * b) - g.lon0, 360) / g.dlon;
      colI[x] = i <= g.ni - 1 ? i : -1;
    }
    for (let y = 0; y < ch; y++) {
      const j = (g.lat0 - view.latAt((y + 0.5) * b)) / g.dlat;
      rowJ[y] = j >= 0 && j <= g.nj - 1 ? j : -1;
    }
    const ni = g.ni;
    for (let y = 0; y < ch; y++) {
      const j = rowJ[y];
      for (let x = 0; x < cw; x++) {
        const o = (y * cw + x) * 4, i = colI[x];
        if (j < 0 || i < 0) { px[o + 3] = 0; continue; }
        const i0 = Math.min(i | 0, ni - 2), j0 = Math.min(j | 0, g.nj - 2);
        const fx = i - i0, fy = j - j0, k = j0 * ni + i0;
        const v = (values[k] * (1 - fx) + values[k + 1] * fx) * (1 - fy) + (values[k + ni] * (1 - fx) + values[k + ni + 1] * fx) * fy;
        if (v !== v) { px[o + 3] = 0; continue; }
        let idx = Math.round(layer.toIndex(v) * 255);
        idx = idx < 0 ? 0 : idx > 255 ? 255 : idx;
        px[o] = lut[idx * 4]; px[o + 1] = lut[idx * 4 + 1]; px[o + 2] = lut[idx * 4 + 2]; px[o + 3] = lut[idx * 4 + 3];
      }
    }
    this.offCtx.putImageData(this.img, 0, 0);
    this.ctx.imageSmoothingEnabled = true; this.ctx.imageSmoothingQuality = 'high';
    this.ctx.drawImage(this.off, 0, 0, cw, ch, 0, 0, cw * b, ch * b);
  }

  gridToScreen() {
    const { view, F } = this, g = F.g;
    const dx = (view.ws / 360) * g.dlon;
    const mid = g.lon0 + ((g.ni - 1) * g.dlon) / 2;
    const k = Math.round((view.clng - mid) / 360) * 360;     // copie du monde la plus proche du centre
    const xa = view.w / 2 + ((g.lon0 + k - view.clng) / 360) * view.ws;
    const rowY = new Float32Array(g.nj);
    for (let j = 0; j < g.nj; j++) rowY[j] = view.Y(g.lat0 - j * g.dlat);
    return { xa, dx, rowY };
  }

  drawIso() {
    const { ctx, iso, F } = this;
    const { xa, dx, rowY } = this.gridToScreen();
    const lerpY = (j) => { const j0 = Math.min(Math.floor(j), F.g.nj - 2); return rowY[j0] + (rowY[j0 + 1] - rowY[j0]) * (j - j0); };
    ctx.lineJoin = 'round'; ctx.lineCap = 'round';
    // pas de 4 hPa de loin, de 2 hPa de près ; traits épais tous les 20 hPa
    const fine = this.view.zoom >= 5;
    for (const bold of [false, true]) {
      ctx.beginPath();
      for (const { lv, segs } of iso.levels) {
        if ((lv % 20 === 0) !== bold) continue;
        if (!fine && lv % 4 !== 0) continue;
        for (let s = 0; s < segs.length; s += 4) {
          ctx.moveTo(xa + segs[s] * dx, lerpY(segs[s + 1]));
          ctx.lineTo(xa + segs[s + 2] * dx, lerpY(segs[s + 3]));
        }
      }
      ctx.strokeStyle = bold ? 'rgba(255,255,255,0.85)' : 'rgba(255,255,255,0.45)';
      ctx.lineWidth = bold ? 1.6 : 0.9;
      ctx.stroke();
    }
    this._gs = { xa, dx, lerpY };
  }

  drawCentres() {
    const { ctx, iso } = this, gs = this._gs;
    if (!gs) return;
    ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    for (const c of iso.centres) {
      const x = gs.xa + c.i * gs.dx, y = gs.lerpY(c.j);
      if (x < -30 || x > this.w + 30 || y < -30 || y > this.h + 30) continue;
      const low = c.type === 'D';
      ctx.font = '700 22px system-ui, sans-serif';
      ctx.lineWidth = 4; ctx.strokeStyle = 'rgba(8,20,30,0.85)';
      ctx.strokeText(c.type, x, y); ctx.fillStyle = low ? '#ff6b5e' : '#63b3ff'; ctx.fillText(c.type, x, y);
      ctx.font = '600 11px system-ui, sans-serif';
      const t = String(Math.round(c.v));
      ctx.strokeText(t, x, y + 16); ctx.fillStyle = '#fff'; ctx.fillText(t, x, y + 16);
    }
  }

  drawCoast() {
    const { ctx, view, geo } = this, w = this.w, h = this.h;
    const draw = (items, closed) => {
      ctx.beginPath();
      for (const r of items) {
        const mid = (r.minX + r.maxX) / 2;
        const k = Math.round((view.clng - mid) / 360) * 360;
        const x0 = view.X(r.minX + k), x1 = view.X(r.maxX + k);
        if (x1 < -20 || x0 > w + 20) continue;
        const y0 = view.Y(r.maxY), y1 = view.Y(r.minY);
        if (y1 < -20 || y0 > h + 20) continue;
        const p = r.pts;
        let lx = -1e9, ly = -1e9, first = true;
        for (let n = 0; n < p.length; n += 2) {
          const x = view.w / 2 + (((p[n] + k) - view.clng) / 360) * view.ws;
          const y = view.Y(p[n + 1]);
          if (!first && Math.abs(x - lx) < 0.5 && Math.abs(y - ly) < 0.5) continue;
          if (first) { ctx.moveTo(x, y); first = false; } else ctx.lineTo(x, y);
          lx = x; ly = y;
        }
        if (closed) ctx.closePath();
      }
    };
    ctx.lineJoin = 'round';
    draw(view.zoom < 6 ? geo.coastLo : geo.coastRings, true);
    ctx.strokeStyle = 'rgba(235,242,248,0.85)'; ctx.lineWidth = 1; ctx.stroke();
  }

  drawPlaces() {
    const { ctx, view, geo } = this, z = view.zoom;
    ctx.textAlign = 'left'; ctx.textBaseline = 'middle';
    ctx.font = '600 11px system-ui, sans-serif';
    const boxes = [];
    this.hits = [];
    const free = (x, y, w, h) => !boxes.some((q) => x < q[0] + q[2] && x + w > q[0] && y < q[1] + q[3] && y + h > q[1]);
    // rang 1 = grandes villes, puis villages, hameaux, lieux-dits (affichés de plus en plus tard au zoom)
    const minZoom = { 1: 5.2, 2: 7.2, 3: 8.6, 4: 9.6 };
    const put = (name, lon, lat, place) => {
      const x = view.X(lon), y = view.Y(lat);
      if (x < 0 || x > this.w || y < 0 || y > this.h) return;
      const tw = ctx.measureText(name).width;
      if (!free(x - 3, y - 8, tw + 12, 16)) return;
      boxes.push([x - 3, y - 8, tw + 12, 16]);
      this.hits.push({ x, y, w: tw + 8, p: place });
      ctx.fillStyle = '#fff'; ctx.beginPath(); ctx.arc(x, y, 2.2, 0, 6.3); ctx.fill();
      ctx.lineWidth = 3; ctx.strokeStyle = 'rgba(8,20,30,0.8)';
      ctx.strokeText(name, x + 5, y); ctx.fillStyle = '#fff'; ctx.fillText(name, x + 5, y);
    };
    for (const p of geo.places) {
      if (p.r === 3 && z < 4.6) continue;
      if (p.r === 2 && z < 2.8) continue;
      put(p.n, p.x, p.y, p);
    }
    for (const l of geo.lieux) if (z >= minZoom[l.r]) put(l.n, l.x, l.y, l);
  }

  /** Lieu dont le nom (ou le point) est sous le doigt, sinon null. */
  hitAt(px, py) {
    for (let i = (this.hits || []).length - 1; i >= 0; i--) {
      const q = this.hits[i];
      if (Math.hypot(px - q.x, py - q.y) <= 12 || (px >= q.x - 4 && px <= q.x + q.w + 6 && Math.abs(py - q.y) <= 10)) return q.p;
    }
    return null;
  }

  drawMarker() {
    if (!this.marker) return;
    const { ctx, view } = this;
    const x = view.X(this.marker.lon), y = view.Y(this.marker.lat);
    ctx.beginPath(); ctx.arc(x, y, 7, 0, 6.3);
    ctx.fillStyle = 'rgba(255,214,64,0.25)'; ctx.fill();
    ctx.lineWidth = 2; ctx.strokeStyle = '#ffd640'; ctx.stroke();
    ctx.beginPath(); ctx.arc(x, y, 2, 0, 6.3); ctx.fillStyle = '#ffd640'; ctx.fill();
  }
}

// ---- Particules de vent ----
export class Particles {
  constructor(canvas, view) {
    this.c = canvas; this.ctx = canvas.getContext('2d'); this.view = view;
    this.u = null; this.v = null; this.g = null;
    this.enabled = true; this.n = 0;
  }

  resize() {
    const s = sizeCanvas(this.c);
    this.w = s.w; this.h = s.h; this.dpr = s.dpr;
    this.ctx.setTransform(s.dpr, 0, 0, s.dpr, 0, 0);
    this.reset();
  }

  setField(u, v, grid) {
    this.u = u; this.v = v;
    const first = !this.g;
    this.g = grid;
    if (first) this.reset();
  }

  /** Recalcule les correspondances pixel -> case de grille et relance les particules. */
  reset() {
    const { view, g } = this;
    if (!g || !this.w) return;
    view.update();
    const w = Math.ceil(this.w), h = Math.ceil(this.h);
    this.colI = new Float32Array(w + 1); this.rowJ = new Float32Array(h + 1);
    for (let x = 0; x <= w; x++) { const i = mod(view.lngAt(x) - g.lon0, 360) / g.dlon; this.colI[x] = i <= g.ni - 1 ? i : -1; }
    for (let y = 0; y <= h; y++) { const j = (g.lat0 - view.latAt(y)) / g.dlat; this.rowJ[y] = j >= 0 && j <= g.nj - 1 ? j : -1; }
    this.n = Math.min(5000, Math.max(1200, Math.round((this.w * this.h) / 300)));
    this.x = new Float32Array(this.n); this.y = new Float32Array(this.n); this.age = new Int16Array(this.n);
    for (let k = 0; k < this.n; k++) this.spawn(k, true);
    this.ctx.clearRect(0, 0, this.w, this.h);
  }

  spawn(k, any) {
    this.x[k] = Math.random() * this.w; this.y[k] = Math.random() * this.h;
    this.age[k] = any ? (Math.random() * 90) | 0 : 0;
  }

  tick() {
    if (!this.enabled || !this.u || !this.colI) return;
    const { ctx, g, u, v } = this, ni = g.ni;
    ctx.globalCompositeOperation = 'destination-out';
    ctx.fillStyle = 'rgba(0,0,0,0.06)';
    ctx.fillRect(0, 0, this.w, this.h);
    ctx.globalCompositeOperation = 'source-over';
    ctx.beginPath();
    const S = 0.11;
    for (let k = 0; k < this.n; k++) {
      let x = this.x[k], y = this.y[k];
      const xi = x | 0, yi = y | 0;
      const i = this.colI[xi], j = this.rowJ[yi];
      if (i < 0 || j < 0 || ++this.age[k] > 90) { this.spawn(k, false); continue; }
      const i0 = Math.min(i | 0, ni - 2), j0 = Math.min(j | 0, g.nj - 2);
      const fx = i - i0, fy = j - j0, o = j0 * ni + i0;
      const uu = (u[o] * (1 - fx) + u[o + 1] * fx) * (1 - fy) + (u[o + ni] * (1 - fx) + u[o + ni + 1] * fx) * fy;
      const vv = (v[o] * (1 - fx) + v[o + 1] * fx) * (1 - fy) + (v[o + ni] * (1 - fx) + v[o + ni + 1] * fx) * fy;
      if (uu !== uu || vv !== vv) { this.spawn(k, false); continue; }
      const nx = x + uu * S, ny = y - vv * S;
      ctx.moveTo(x, y); ctx.lineTo(nx, ny);
      this.x[k] = nx; this.y[k] = ny;
      if (nx < 0 || nx >= this.w || ny < 0 || ny >= this.h) this.spawn(k, false);
    }
    ctx.strokeStyle = 'rgba(255,255,255,0.8)'; ctx.lineWidth = 1.1; ctx.stroke();
  }

  clear() { this.ctx.clearRect(0, 0, this.w, this.h); }
}
