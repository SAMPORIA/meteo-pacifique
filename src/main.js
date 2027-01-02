import { Map as MLMap, setWorkerUrl } from 'maplibre-gl';
import workerUrl from 'maplibre-gl/dist/maplibre-gl-worker.mjs?worker&url';
import 'maplibre-gl/dist/maplibre-gl.css';
import './style.css';
import { loadForecast } from './data.js';
import { loadGeo, graticule } from './geo.js';
import { LAYERS } from './layers.js';
import { View, Overlay, Particles } from './overlay.js';
import { drawMeteogram, localDate } from './meteogram.js';
import { DetailTable } from './table.js';
import { Capacitor, registerPlugin } from '@capacitor/core';
import { units, OPTIONS, setUnit, fmt, label } from './units.js';
import { Tracks, loadTracks } from './tracks.js';
import { loadMeteoblue, nearest, align } from './meteoblue.js';

// MapLibre 6 charge son worker depuis un fichier séparé : on le fait emballer par Vite (sinon absent du build)
setWorkerUrl(new URL(workerUrl, document.baseURI).href);
const NATIVE = Capacitor.isNativePlatform();
const Widget = NATIVE ? registerPlugin('MeteoWidget') : null;
const $ = (id) => document.getElementById(id);
const BASE = import.meta.env.BASE_URL;
const REMOTE = import.meta.env.VITE_DATA_URL;          // ex. https://meteo.example.com/data/  (dossier qui contient gfs/, ecmwf/, icon/)
const basesFor = (id) => [...(REMOTE ? [`${REMOTE}${id}/`] : []), `${BASE}data/${id}/`];
const NC = { center: [165.7, -21.3], zoom: 5.6 };
const JOURS = ['dim.', 'lun.', 'mar.', 'mer.', 'jeu.', 'ven.', 'sam.'];
const JOURS_LONGS = ['Dimanche', 'Lundi', 'Mardi', 'Mercredi', 'Jeudi', 'Vendredi', 'Samedi'];
const MOIS = ['janv.', 'févr.', 'mars', 'avr.', 'mai', 'juin', 'juil.', 'août', 'sept.', 'oct.', 'nov.', 'déc.'];

const state = { tab: 'num', t: 0, layer: LAYERS[0], playing: false, particles: true, iso: true, series: null, mg: null };
let modelId = 'gfs';
let F, geo, map, view, overlay, parts, table, tracks, moving = false, token = 0;
const pref = (k, d) => { try { const v = localStorage.getItem(`meteo.${k}`); return v === null ? d : v === '1'; } catch { return d; } };
const setPref = (k, v) => { try { localStorage.setItem(`meteo.${k}`, v ? '1' : '0'); } catch { /* stockage indisponible */ } };
let useMb = pref('src.mb', false);   // source du tableau chiffré : meteoblue IA (true) ou modèle affiché (false)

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

function redraw(fast = false) { overlay.draw(fast); tracks?.draw(); }
function updateTracks() { tracks?.update(F.runMs, state.t, fmtLocal(state.t)); }

const PXH = 6;                                     // pixels par heure sur la bande de temps
function updateLabels() {
  $('tmain').textContent = fmtLocal(state.t, false);
  $('tsub').textContent = fmtLocal(state.t).replace(/ \d\d:\d\d$/, '');
  const x = state.t * PXH;
  if (Math.abs($('tl').scrollLeft - x) > 0.6) $('tl').scrollLeft = x;
}

async function setTime(t, { keepPlaying = false } = {}) {
  state.t = Math.min(Math.max(t, 0), F.maxH);
  if (!keepPlaying && state.playing) togglePlay(false);
  updateLabels();
  updateTracks();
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
  $('track').style.width = `${F.maxH * PXH}px`;
  const startLocalH = new Date(F.runMs).getUTCHours() + 11;
  const cuts = [0];                                            // minuits locaux
  for (let h = 1; h < F.maxH; h++) if ((h + startLocalH) % 24 === 0) cuts.push(h);
  cuts.push(F.maxH);
  for (let k = 0; k < cuts.length - 1; k++) {
    const a = cuts[k], b = cuts[k + 1], d = localDate(F.runMs, a + 0.01);
    if (k > 0) { const u = document.createElement('u'); u.style.left = `${a * PXH}px`; el.appendChild(u); }
    const s = document.createElement('span');
    s.style.left = `${((a + b) / 2) * PXH}px`;
    s.textContent = (b - a) * PXH < 80 ? `${JOURS[d.getUTCDay()]} ${d.getUTCDate()}` : `${JOURS_LONGS[d.getUTCDay()]} ${d.getUTCDate()}`;
    if ((b - a) * PXH < 44) s.textContent = `${d.getUTCDate()}`;
    el.appendChild(s);
  }
  sizeSpacers();
}

function sizeSpacers() {
  const w = $('tl').clientWidth / 2;
  $('sp-l').style.width = $('sp-r').style.width = `${w}px`;
  $('tl').scrollLeft = state.t * PXH;
}

/** Bande de temps façon Windy : on fait défiler la bande sous le repère central. */
function initTimeline() {
  const tl = $('tl');
  tl.addEventListener('scroll', () => {
    const x = tl.scrollLeft;
    if (Math.abs(x - state.t * PXH) < 1) return;               // défilement provoqué par la lecture
    setTime(x / PXH);
  }, { passive: true });
  tl.addEventListener('scrollend', () => {                     // aimante sur l'heure pleine
    const t = tl.scrollLeft / PXH, r = Math.round(t);
    if (!state.playing && Math.abs(t - r) > 0.03) { state.t = r; updateLabels(); setTime(r); }
  });
  tl.addEventListener('pointerdown', () => { if (state.playing) togglePlay(false); });
  tl.addEventListener('wheel', (e) => {                        // molette verticale -> horizontale
    if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) { tl.scrollLeft += e.deltaY; e.preventDefault(); }
  }, { passive: false });
  let drag = null;                                             // glisser à la souris (bureau)
  tl.addEventListener('pointerdown', (e) => {
    if (e.pointerType !== 'mouse') return;
    drag = { x: e.clientX, s: tl.scrollLeft }; tl.setPointerCapture(e.pointerId); tl.style.cursor = 'grabbing';
  });
  tl.addEventListener('pointermove', (e) => { if (drag) tl.scrollLeft = drag.s - (e.clientX - drag.x); });
  const end = () => { drag = null; tl.style.cursor = ''; };
  tl.addEventListener('pointerup', end); tl.addEventListener('pointercancel', end);
  new ResizeObserver(sizeSpacers).observe(tl);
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
      if (now - lastPaint > 70) updateTracks();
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
  else state.mg = drawMeteogram($('mg'), F, activeSeries(), state.t);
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
  state.place = { name: title, lat, lon };
  state.pt = { lon, lat, place };
  if (Widget) Widget.setPlace(state.place).catch(() => {});
  state.subBase = `${ctxt}${fmtCoord(lon, lat)}`;
  state.mb = null;
  $('sheet-sub').textContent = `${state.subBase} · ${F.m.label.split(' ')[0]}`;
  $('sheet').hidden = false;
  state.series = null;
  if (!F.inDomain(lon, lat)) { $('sheet-sub').textContent = 'Hors de la zone de prévision'; $('tablewrap').innerHTML = ''; $('daystrip').innerHTML = ''; return; }
  try {
    state.series = await F.series(lon, lat);
    state.mbDoc = await loadMeteoblue([...(REMOTE ? [`${REMOTE}meteoblue/places.json`] : []), `${BASE}data/meteoblue/places.json`]);
    const mp = nearest(state.mbDoc, lon, lat);
    state.mb = mp ? align(F, state.series.hours, mp, state.series) : null;
    showSource();
    table.highlight(state.t);
    paintMeteogram();
  } catch (e) { $('sheet-sub').textContent = `Erreur : ${e.message}`; }
}

/** Glisser la fiche vers le bas pour la fermer (en-tête, onglets, bandeau des jours ; le tableau seulement s'il est tout en haut). */
function initSheetSwipe() {
  const sh = $('sheet'), wrap = $('tablewrap');
  let y0 = 0, x0 = 0, dy = 0, mode = 0, t0 = 0;           // mode : 0 en attente, 1 glisse, -1 ignoré
  const set = (v) => { sh.style.translate = v ? `0 ${v}px` : ''; };
  sh.addEventListener('touchstart', (e) => {
    if (e.touches.length !== 1 || e.target.closest('#mg')) { mode = -1; return; }
    y0 = e.touches[0].clientY; x0 = e.touches[0].clientX; dy = 0; t0 = Date.now(); mode = 0;
  }, { passive: true });
  sh.addEventListener('touchmove', (e) => {
    if (mode === -1) return;
    const dyy = e.touches[0].clientY - y0, dxx = e.touches[0].clientX - x0;
    if (mode === 0) {
      if (Math.abs(dyy) < 8 && Math.abs(dxx) < 8) return;
      const inTable = wrap.contains(e.target);
      mode = dyy > 0 && Math.abs(dyy) > Math.abs(dxx) * 1.4 && (!inTable || wrap.scrollTop <= 0) ? 1 : -1;
      if (mode === -1) return;
      sh.style.transition = 'none';
    }
    dy = Math.max(0, dyy); set(dy);
    if (e.cancelable) e.preventDefault();
  }, { passive: false });
  const end = () => {
    if (mode !== 1) { mode = 0; return; }
    mode = 0;
    const fast = dy / Math.max(1, Date.now() - t0) > 0.6;
    sh.style.transition = 'translate .18s ease-out';
    if (dy > 90 || (fast && dy > 30)) {
      set(sh.offsetHeight);
      setTimeout(() => { closeSheet(); sh.style.transition = ''; set(0); }, 180);
    } else { set(0); setTimeout(() => { sh.style.transition = ''; }, 200); }
  };
  sh.addEventListener('touchend', end); sh.addEventListener('touchcancel', end);
}

function closeSheet() { $('sheet').hidden = true; overlay.marker = null; state.series = null; redraw(); }

// ----------------------------------------------------------------- réglages ----
const UNIT_TITLES = { wind: 'Vent', temp: 'Température', pres: 'Pression' };
const MODELS = [
  ['gfs', 'GFS 0,25° (NOAA)', 'jusqu\'à 10 jours'],
  ['ecmwf', 'ECMWF IFS 0,25°', 'jusqu\'à 10 jours'],
  ['icon', 'ICON 13 km (DWD)', 'jusqu\'à 7 jours'],
  ['arome', 'AROME Nouvelle-Calédonie 2,5 km', 'Calédonie, 48 h'],
];

function renderSettings() {
  $('models').innerHTML = MODELS.map(([id, name, st]) => {
    const off = false;
    return `<label class="model ${off ? 'off' : id === modelId ? 'on' : ''}"><input type="radio" name="model" value="${id}" ${id === modelId ? 'checked' : ''} ${off ? 'disabled' : ''} /><span>${name}</span><small>${st}</small></label>`;
  }).join('');
  $('trackrows').innerHTML = `<label class="model ${tracks?.on ? 'on' : ''}"><input type="checkbox" name="tk-on" ${tracks?.on ? 'checked' : ''} /><span>Trajectoires de cyclones</span><small>ECMWF</small></label>`
    + `<label class="model ${tracks?.showEns ? 'on' : ''} ${tracks?.on ? '' : 'off'}"><input type="checkbox" name="tk-ens" ${tracks?.showEns ? 'checked' : ''} ${tracks?.on ? '' : 'disabled'} /><span>Ensemble (50 membres)</span><small>incertitude</small></label>`
    + `<p class="note" id="tk-note">${tracks ? tracks.summary() : ''}</p>`;
  $('mbrows').innerHTML = `<label class="model ${useMb ? '' : 'on'}"><input type="radio" name="tsrc" value="model" ${useMb ? '' : 'checked'} /><span>Modèle affiché</span><small>${F.m.label.split(' ')[0]}</small></label>`
    + `<label class="model ${useMb ? 'on' : ''}"><input type="radio" name="tsrc" value="mb" ${useMb ? 'checked' : ''} /><span>meteoblue IA</span><small>Dumbéa</small></label>`
    + '<p class="note">Source des chiffres et des courbes d\'un lieu. meteoblue (Learning MultiModel) n\'existe que pour Dumbéa et La Haute Couvelée, actualisé une fois par jour ; ailleurs, le modèle est utilisé.</p>';
  $('unitrows').innerHTML = Object.keys(OPTIONS).map((k) =>
    `<div class="urow"><span>${UNIT_TITLES[k]}</span><div class="seg">${OPTIONS[k].map(([v, t]) =>
      `<button data-k="${k}" data-v="${v}" class="${units[k] === v ? 'on' : ''}">${t}</button>`).join('')}</div></div>`).join('');
}

function pushUnits() { if (Widget) Widget.setUnits({ wind: units.wind, temp: units.temp }).catch(() => {}); }

function toast(msg) {
  const t = document.createElement('div'); t.className = 'toast'; t.textContent = msg; document.body.appendChild(t);
  setTimeout(() => t.remove(), 6000);
}

/** Bouton cible : centre la carte sur la position GPS et ouvre la prévision du lieu. */
let locating = false;
function locateMe() {
  if (locating) return;
  if (!navigator.geolocation) { toast('Localisation indisponible sur cet appareil.'); return; }
  locating = true; $('btn-nc').classList.add('on');
  navigator.geolocation.getCurrentPosition((pos) => {
    locating = false; $('btn-nc').classList.remove('on');
    const lon = pos.coords.longitude, lat = pos.coords.latitude;
    map.flyTo({ center: [lon, lat], zoom: Math.max(map.getZoom(), 9) });
    if (F.inDomain(lon, lat)) openPoint(lon, lat, null);
    else toast('Vous êtes hors de la zone couverte par les prévisions.');
  }, (err) => {
    locating = false; $('btn-nc').classList.remove('on');
    toast(err.code === 1 ? "Localisation refusée : autorisez la position pour l'appli dans les réglages du téléphone." : "Position introuvable : activez le GPS et réessayez.");
  }, { enableHighAccuracy: true, timeout: 15000, maximumAge: 30000 });
}

function onUnitsChanged() {
  pushUnits();
  buildLegend();
  if (state.series) { table.render(F, activeSeries(), state.pt); table.highlight(state.t, false); paintMeteogram(); }
}

/** Série affichée dans le tableau et les courbes : meteoblue IA si choisie et disponible ici, sinon le modèle. */
function activeSeries() { return useMb && state.mb ? state.mb : state.series; }

/** Affiche la série choisie et indique la source dans le sous-titre de la fiche. */
function showSource() {
  const mbOn = useMb && state.mb;
  const src = mbOn ? 'meteoblue IA' : F.m.label.split(' ')[0] + (useMb ? ' (meteoblue indisponible ici)' : '');
  $('sheet-sub').textContent = `${state.subBase} · ${src}`;
  table.render(F, activeSeries(), state.pt);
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
    const saved = localStorage.getItem('meteo.model') || 'gfs';
    const first = loadForecast(basesFor(saved)).then((f) => { modelId = saved; return f; },
      () => loadForecast(basesFor('gfs')));            // modèle enregistré indisponible : retour à GFS
    [F, geo] = await Promise.all([first, loadGeo(BASE)]);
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
  tracks = new Tracks($('tk'), view);
  tracks.on = pref('tk.on', true); tracks.showEns = pref('tk.ens', false);
  loadTracks([...(REMOTE ? [`${REMOTE}tracks.json`] : []), `${BASE}data/tracks.json`])
    .then((d) => { tracks.setData(d); updateTracks(); renderSettings(); })
    .catch(() => { /* pas de trajectoires : la couche reste vide */ });

  const resize = () => { overlay.resize(); parts.resize(); tracks.resize(); redraw(); };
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
  initTimeline();
  $('play').addEventListener('click', () => togglePlay());
  $('btn-nc').addEventListener('click', locateMe);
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
  initSheetSwipe();
  pushUnits();
  if (NATIVE) {
    $('btn-widget').hidden = false;
    $('btn-widget').addEventListener('click', async () => {
      const p = state.place; if (!p) return;
      try {
        const r = await Widget.pin(p);
        if (!r.supported) toast(`Appui long sur l'écran d'accueil → Widgets → Météo Pacifique : il reprendra « ${p.name} ».`);
      } catch (e) { toast(`Widget impossible : ${e.message}`); }
    });
  }
  renderSettings();
  $('btn-settings').addEventListener('click', () => { renderSettings(); $('settings').hidden = false; });
  $('settings-close').addEventListener('click', () => { $('settings').hidden = true; });
  $('settings').addEventListener('click', (e) => {
    if (e.target === $('settings')) { $('settings').hidden = true; return; }
    const src = e.target.closest('input[name=tsrc]');
    if (src) {
      useMb = src.value === 'mb'; setPref('src.mb', useMb); renderSettings();
      if (state.series) { showSource(); table.highlight(state.t, false); paintMeteogram(); }
      return;
    }
    const ck = e.target.closest('input[name=tk-on], input[name=tk-ens]');
    if (ck) {
      if (ck.name === 'tk-on') { tracks.on = ck.checked; setPref('tk.on', ck.checked); } else { tracks.showEns = ck.checked; setPref('tk.ens', ck.checked); }
      tracks.draw(); renderSettings(); return;
    }
    const r = e.target.closest('input[name=model]');
    if (r) { switchModel(r.value); return; }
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

  updateAvailability();
  startPrefetch();

  // toucher sur le widget : ouvre directement le détail du lieu affiché
  if (Widget) {
    const openFromWidget = (p) => {
      if (!p || typeof p.lat !== 'number') return;
      map.flyTo({ center: [p.lon, p.lat], zoom: Math.max(map.getZoom(), 9), offset: [0, -120] });
      openPoint(p.lon, p.lat, { n: p.name, x: p.lon, y: p.lat, r: 1 });
    };
    Widget.addListener('widgetOpen', openFromWidget);
    Widget.getLaunchPoint().then(openFromWidget).catch(() => {});
  }
}

/** Reste de la prévision en arrière-plan (s'arrête si l'on change de modèle). */
function startPrefetch() {
  const f = F, bar = $('loadbar');
  bar.style.opacity = 1; bar.firstElementChild.style.width = '0';
  f.prefetchAll((p) => { if (f === F) bar.firstElementChild.style.width = `${Math.round(p * 100)}%`; }, () => f !== F, () => state.t)
    .then(() => { if (f === F) bar.style.opacity = 0.3; });
}

/** Masque les couches dont le modèle courant ne fournit pas les données. */
function updateAvailability() {
  const miss = new Set(F.m.unavailable || []);
  document.querySelectorAll('#chips button').forEach((b) => {
    const l = LAYERS.find((x) => x.id === b.dataset.id);
    const need = l?.wind || [];
    b.hidden = need.some((v) => miss.has(v));
  });
  if (state.layer.wind?.some((v) => miss.has(v))) setLayer('wind');
}

async function switchModel(id) {
  if (id === modelId) return;
  let nf;
  try { nf = await loadForecast(basesFor(id)); }
  catch { toast('Ce modèle n\'est pas encore disponible.'); renderSettings(); return; }
  modelId = id; localStorage.setItem('meteo.model', id);
  if (state.playing) togglePlay(false);
  F = nf;
  overlay.setForecast(F);
  $('runinfo').textContent = `${F.m.label} · run du ${fmtLocal(0)} (Nouméa)`;
  state.t = Math.min(state.t, F.maxH);
  if (id === 'arome') map.flyTo({ center: NC.center, zoom: NC.zoom });
  buildDays(); updateAvailability(); renderSettings(); buildLegend();
  await setTime(state.t);
  if (!$('sheet').hidden && state.pt) openPoint(state.pt.lon, state.pt.lat, state.pt.place);
  startPrefetch();
}

init();
window.__meteo = { get F() { return F; }, state, get map() { return map; }, get overlay() { return overlay; }, get tracks() { return tracks; }, setTime, setLayer, openPoint };
