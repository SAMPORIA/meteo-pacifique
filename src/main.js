import { Map as MLMap } from 'maplibre-gl';
import 'maplibre-gl/dist/maplibre-gl.css';
import './style.css';
import { loadForecast } from './data.js';
import { loadGeo, graticule } from './geo.js';
import { LAYERS } from './layers.js';
import { View, Overlay, Particles } from './overlay.js';
import { drawMeteogram, localDate } from './meteogram.js';
import { DetailTable } from './table.js';
import { units, OPTIONS, setUnit, fmt, label } from './units.js';

const $ = (id) => document.getElementById(id);
const BASE = import.meta.env.BASE_URL;
const REMOTE = import.meta.env.VITE_DATA_URL;          // ex. https://meteo.example.com/data/gfs/
const DATA_BASES = [...(REMOTE ? [REMOTE] : []), `${BASE}data/gfs/`];
const NC = { center: [165.7, -21.3], zoom: 5.6 };
const JOURS = ['dim.', 'lun.', 'mar.', 'mer.', 'jeu.', 'ven.', 'sam.'];
const MOIS = ['janv.', 'févr.', 'mars', 'avr.', 'mai', 'juin', 'juil.', 'août', 'sept.', 'oct.', 'nov.', 'déc.'];

const state = { tab: 'num', t: 0, layer: LAYERS[0], playing: false, particles: true, iso: true, series: null, mg: null };
let F, geo, map, view, overlay, parts, table, moving = false, token = 0;

function fmtLocal(t, withDay = true) {
  const d = localDate(F.runMs, t);
  const hh = String(d.getUTCHours()).padStart(2, '0'), mm = String(d.getUTCMinutes()).padStart(2, '0');
  return `${withDay ? `${JOURS[d.getUTCDay()]} ${d.getUTCDate()} ${MOIS[d.getUTCMonth()]} ` : ''}${hh}:${mm}`;
}

// ------------------------------------------------------------ calcul & dessin ----
function recompute() {
  const L = state.layer;
  const values = L.value(F, state.t);
  if (!values) return false;
  overlay.setValues(L, values);
  overlay.setPressureStep(F.nearestHour(state.t));
  const u = F.field(L.wind[0], state.t), v = F.field(L.wind[1], state.t);
  if (u && v) parts.setField(u, v, F.g);
  return true;
}

function redraw(fast = false) { overlay.draw(fast); }

function updateLabels() {
  $('tmain').textContent = fmtLocal(state.t);
  $('tsub').textContent = `+${Math.round(state.t)} h`;
  $('slider').value = state.t;
}

async function setTime(t, { keepPlaying = false } = {}) {
  state.t = Math.min(Math.max(t, 0), F.maxH);
  if (!keepPlaying && state.playing) togglePlay(false);
  updateLabels();
  const mine = ++token;
  await F.ensure(state.t);
  if (mine !== token) return;
  if (recompute()) redraw();
  if (state.series) paintMeteogram();
}

function setLayer(id) {
  state.layer = LAYERS.find((l) => l.id === id);
  document.querySelectorAll('#chips button').forEach((b) => b.classList.toggle('on', b.dataset.id === id));
  buildLegend();
  if (F.ready(state.t)) { recompute(); redraw(); }
}

function buildLegend() {
  const L = state.layer;
  const n = 24, cols = [];
  for (let k = 0; k <= n; k++) {
    const i = Math.round((k / n) * 255);
    cols.push(`rgba(${L.lut[i * 4]},${L.lut[i * 4 + 1]},${L.lut[i * 4 + 2]},${Math.max(L.lut[i * 4 + 3] / 255, 0.35)}) ${(k / n) * 100}%`);
  }
  $('legend-bar').style.background = `linear-gradient(90deg, ${cols.join(',')})`;
  $('legend-ticks').innerHTML = L.ticks.map((v) => {
    const pos = Math.min(Math.max(L.toIndex(v), 0), 1) * 100;
    return `<span style="left:${pos}%">${L.kind === 'rain' ? v : fmt(L.kind, v)}</span>`;
  }).join('');
  $('legend-unit').textContent = label(L.kind);
}

function buildDays() {
  const el = $('days'); el.innerHTML = '';
  const startLocalH = new Date(F.runMs).getUTCHours() + 11;
  for (let h = 0; h <= F.maxH; h++) {
    if ((h + startLocalH) % 24 !== 0) continue;
    const d = localDate(F.runMs, h);
    const s = document.createElement('span');
    s.style.left = `${(h / F.maxH) * 100}%`;
    s.textContent = `${JOURS[d.getUTCDay()]} ${d.getUTCDate()}`;
    el.appendChild(s);
  }
}

// ------------------------------------------------------------------ lecture ----
let lastFrame = 0, lastPaint = 0;
function togglePlay(on = !state.playing) {
  state.playing = on;
  $('play').textContent = on ? '❚❚' : '▶';
  lastFrame = performance.now();
}

function frame(now) {
  requestAnimationFrame(frame);
  if (state.playing) {
    const dt = Math.min((now - lastFrame) / 1000, 0.1);
    lastFrame = now;
    let nt = state.t + dt * 6;                     // 6 h de prévision par seconde
    if (nt > F.maxH) nt = 0;
    if (F.ready(nt)) {
      state.t = nt; updateLabels();
      if (now - lastPaint > 70) { lastPaint = now; if (recompute()) redraw(); if (state.series) paintMeteogram(); }
    }
    F.ensure(Math.min(nt + 4, F.maxH));            // décode à l'avance
  }
  if (!moving && state.particles) parts.tick();
}

// -------------------------------------------------------------- météogramme ----
function distKm(lon1, lat1, lon2, lat2) {
  let dx = (lon2 - lon1) % 360; if (dx > 180) dx -= 360; if (dx < -180) dx += 360;
  return Math.hypot(dx * Math.cos((lat1 * Math.PI) / 180), lat2 - lat1) * 111.2;
}

/** Lieu-dit le plus proche (≤ 4 km) et ville la plus proche, parmi OpenStreetMap + Natural Earth. */
function locate(lon, lat) {
  let lieu = null, ld = 1e9, ville = null, vd = 1e9;
  for (const l of geo.lieux) {
    const d = distKm(lon, lat, l.x, l.y);
    if (d < ld) { ld = d; lieu = l; }
    if (l.r === 1 && d < vd) { vd = d; ville = l; }
  }
  for (const p of geo.places) {
    const d = distKm(lon, lat, p.x, p.y);
    if (d < vd) { vd = d; ville = p; }
    if (d < ld) { ld = d; lieu = p; }
  }
  return { lieu: ld <= 4 ? lieu : null, ld, ville, vd };
}

function fmtCoord(lon, lat) {
  const l = (((lon + 180) % 360) + 360) % 360 - 180;
  return `${Math.abs(lat).toFixed(2)}°${lat < 0 ? 'S' : 'N'} ${Math.abs(l).toFixed(2)}°${l < 0 ? 'O' : 'E'}`;
}

function paintMeteogram() {
  if ($('sheet').hidden || !state.series) return;
  if (state.tab === 'num') table.highlight(state.t, !state.playing);
  else state.mg = drawMeteogram($('mg'), F, state.series, state.t);
}

function setTab(tab) {
  state.tab = tab;
  $('tab-num').classList.toggle('on', tab === 'num');
  $('tab-chart').classList.toggle('on', tab === 'chart');
  $('daystrip').hidden = $('tablewrap').hidden = tab !== 'num';
  $('mg').hidden = tab !== 'chart';
  if (state.series) { if (tab === 'num') table.highlight(state.t); paintMeteogram(); }
}

async function openPoint(lon, lat, place = null) {
  overlay.marker = { lon, lat }; redraw();
  const loc = locate(lon, lat);
  if (place) loc.lieu = place;
  let title = 'Point sélectionné', ctxt = '';
  if (loc.lieu) {
    title = loc.lieu.n;
    if (loc.ville && loc.ville !== loc.lieu) ctxt = `à ${Math.max(1, Math.round(loc.vd))} km de ${loc.ville.n} · `;
  } else if (loc.ville && loc.vd < 60) title = `À ${Math.round(loc.vd)} km de ${loc.ville.n}`;
  $('sheet-title').textContent = title;
  $('sheet-sub').textContent = `${ctxt}${fmtCoord(lon, lat)} · GFS · heure de Nouméa`;
  $('sheet').hidden = false;
  state.series = null;
  if (!F.inDomain(lon, lat)) { $('sheet-sub').textContent = 'Hors de la zone de prévision'; $('tablewrap').innerHTML = ''; $('daystrip').innerHTML = ''; return; }
  try {
    state.series = await F.series(lon, lat);
    table.render(F, state.series);
    table.highlight(state.t);
    paintMeteogram();
  } catch (e) { $('sheet-sub').textContent = `Erreur : ${e.message}`; }
}

function closeSheet() { $('sheet').hidden = true; overlay.marker = null; state.series = null; redraw(); }

// ----------------------------------------------------------------- réglages ----
const UNIT_TITLES = { wind: 'Vent', temp: 'Température', pres: 'Pression' };
const MODELS = [
  ['gfs', 'GFS 0,25° (NOAA)', 'actif'],
  ['ecmwf', 'ECMWF IFS 0,25°', 'bientôt'],
  ['icon', 'ICON 13 km (DWD)', 'bientôt'],
  ['arome', 'AROME Nouvelle-Calédonie', 'à étudier'],
];

function renderSettings() {
  $('models').innerHTML = MODELS.map(([id, name, st]) =>
    `<label class="model ${st === 'actif' ? 'on' : 'off'}"><input type="radio" name="model" ${st === 'actif' ? 'checked' : 'disabled'} /><span>${name}</span><small>${st}</small></label>`).join('');
  $('unitrows').innerHTML = Object.keys(OPTIONS).map((k) =>
    `<div class="urow"><span>${UNIT_TITLES[k]}</span><div class="seg">${OPTIONS[k].map(([v, t]) =>
      `<button data-k="${k}" data-v="${v}" class="${units[k] === v ? 'on' : ''}">${t}</button>`).join('')}</div></div>`).join('');
}

function onUnitsChanged() {
  buildLegend();
  if (state.series) { table.render(F, state.series); table.highlight(state.t, false); paintMeteogram(); }
}

// ---------------------------------------------------------------- recherche ----
const norm = (s) => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
const TYPES = { 1: 'ville', 2: 'village', 3: 'hameau / quartier', 4: 'lieu-dit' };
let searchIndex = null;

function runSearch(text) {
  const q = norm(text.trim());
  if (q.length < 2) return [];
  if (!searchIndex) searchIndex = [...geo.lieux, ...geo.places].map((p) => ({ p, k: norm(p.n) }));
  const hits = [];
  for (const e of searchIndex) {
    const i = e.k.indexOf(q);
    if (i >= 0) hits.push({ p: e.p, s: (i === 0 ? 0 : 10) + (e.p.r || 3) });
  }
  hits.sort((a, b) => a.s - b.s || a.p.n.length - b.p.n.length);
  return hits.slice(0, 8).map((h) => h.p);
}

function openSearch() { $('search').hidden = false; $('q').value = ''; $('results').innerHTML = ''; $('q').focus(); }
function closeSearch() { $('search').hidden = true; $('q').blur(); }

function goTo(p) {
  closeSearch();
  map.flyTo({ center: [p.x, p.y], zoom: Math.max(map.getZoom(), p.r <= 1 ? 9 : 10.5), offset: [0, -120] });
  openPoint(p.x, p.y, p);
}

// ------------------------------------------------------------------- init ----
async function init() {
  try {
    [F, geo] = await Promise.all([loadForecast(DATA_BASES), loadGeo(BASE)]);
  } catch (e) {
    $('loading-msg').textContent = `Impossible de charger la prévision (${e.message}).`;
    document.querySelector('.spin').style.display = 'none';
    return;
  }

  const abs = (p) => new URL(`${BASE}${p}`, location.href).href;
  map = new MLMap({
    container: 'map',
    style: {
      version: 8,
      sources: {
        land: { type: 'geojson', data: abs('geo/land.json') },
        grat: { type: 'geojson', data: graticule() },
      },
      layers: [
        { id: 'bg', type: 'background', paint: { 'background-color': '#0c2233' } },
        { id: 'grat', type: 'line', source: 'grat', paint: { 'line-color': 'rgba(255,255,255,0.08)', 'line-width': 1 } },
        { id: 'land', type: 'fill', source: 'land', paint: { 'fill-color': '#2b3d4b' } },
      ],
    },
    center: NC.center, zoom: NC.zoom, minZoom: 1.6, maxZoom: 12,
    attributionControl: false, dragRotate: false, pitchWithRotate: false, doubleClickZoom: true,
  });
  map.touchZoomRotate.disableRotation();
  map.touchPitch?.disable?.();

  view = new View(map);
  overlay = new Overlay($('ov'), view, geo);
  overlay.setForecast(F);
  parts = new Particles($('pt'), view);

  const resize = () => { overlay.resize(); parts.resize(); redraw(); };
  window.addEventListener('resize', () => { map.resize(); resize(); });
  await new Promise((res) => (map.loaded() ? res() : map.once('load', res)));
  resize();

  map.on('movestart', () => { moving = true; parts.clear(); });
  map.on('move', () => redraw(true));
  map.on('moveend', () => { moving = false; parts.reset(); redraw(); });
  map.on('click', (e) => {
    if (!$('search').hidden) { closeSearch(); return; }
    const hit = overlay.hitAt(e.point.x, e.point.y);          // un nom de lieu a été touché
    if (hit) { openPoint(hit.x, hit.y, hit); return; }
    const lon = e.lngLat.lng, lat = e.lngLat.lat;
    if (F.inDomain(lon, lat)) openPoint(lon, lat);
  });

  // interface
  $('runinfo').textContent = `${F.m.label} · run du ${fmtLocal(0)} (Nouméa)`;
  $('chips').innerHTML = LAYERS.map((l) => `<button data-id="${l.id}">${l.label}</button>`).join('');
  $('chips').addEventListener('click', (e) => { const b = e.target.closest('button'); if (b) setLayer(b.dataset.id); });
  $('slider').max = F.maxH;
  $('slider').addEventListener('input', (e) => setTime(parseFloat(e.target.value)));
  $('play').addEventListener('click', () => togglePlay());
  $('btn-nc').addEventListener('click', () => map.flyTo({ center: NC.center, zoom: NC.zoom }));
  $('btn-pac').addEventListener('click', () => {
    const zoom = Math.log2(((overlay.w / 86) * 360) / 512);
    map.flyTo({ center: [170, -22], zoom: Math.max(zoom, 1.6) });
  });
  $('btn-part').addEventListener('click', (e) => {
    state.particles = !state.particles; parts.enabled = state.particles; e.currentTarget.classList.toggle('on', state.particles);
    if (!state.particles) parts.clear(); else parts.reset();
  });
  $('btn-iso').addEventListener('click', (e) => {
    state.iso = !state.iso; overlay.showIso = state.iso; e.currentTarget.classList.toggle('on', state.iso); redraw();
  });
  $('sheet-close').addEventListener('click', closeSheet);
  renderSettings();
  $('btn-settings').addEventListener('click', () => { renderSettings(); $('settings').hidden = false; });
  $('settings-close').addEventListener('click', () => { $('settings').hidden = true; });
  $('settings').addEventListener('click', (e) => {
    if (e.target === $('settings')) { $('settings').hidden = true; return; }
    const b = e.target.closest('.seg button');
    if (b) { setUnit(b.dataset.k, b.dataset.v); renderSettings(); onUnitsChanged(); }
  });
  $('btn-search').addEventListener('click', () => ($('search').hidden ? openSearch() : closeSearch()));
  let found = [];
  $('q').addEventListener('input', (e) => {
    found = runSearch(e.target.value);
    $('results').innerHTML = found.length
      ? found.map((p, i) => `<li data-i="${i}"><b>${p.n}</b><small>${TYPES[p.r] || 'lieu'}</small></li>`).join('')
      : (e.target.value.trim().length >= 2 ? '<li class="none">Aucun lieu trouvé</li>' : '');
  });
  $('q').addEventListener('keydown', (e) => { if (e.key === 'Enter' && found[0]) goTo(found[0]); if (e.key === 'Escape') closeSearch(); });
  $('results').addEventListener('click', (e) => { const li = e.target.closest('li[data-i]'); if (li) goTo(found[Number(li.dataset.i)]); });
  table = new DetailTable($('daystrip'), $('tablewrap'), (h) => setTime(h));
  table.bind();
  $('tab-num').addEventListener('click', () => setTab('num'));
  $('tab-chart').addEventListener('click', () => setTab('chart'));
  const mgPick = (e) => {
    if (!state.mg || !(e.buttons || e.type === 'pointerdown')) return;
    const r = $('mg').getBoundingClientRect();
    setTime(state.mg.xToHour(e.clientX - r.left));
  };
  $('mg').addEventListener('pointerdown', mgPick);
  $('mg').addEventListener('pointermove', mgPick);

  buildDays();
  setLayer('wind');
  await setTime(0);
  $('loading').classList.add('done');
  setTimeout(() => $('loading').remove(), 400);
  requestAnimationFrame(frame);

  // reste de la prévision en arrière-plan
  F.prefetchAll((p) => { $('loadbar').firstElementChild.style.width = `${Math.round(p * 100)}%`; })
    .then(() => { $('loadbar').style.opacity = 0.3; });
}

init();
window.__meteo = { get F() { return F; }, state, get map() { return map; }, get overlay() { return overlay; }, setTime, setLayer, openPoint };
