// Détail chiffré façon Windy : bande des jours + tableau heure par heure (colonnes = échéances).
import { LAYERS } from './layers.js';
import { localDate } from './meteogram.js';
import { fmt, label } from './units.js';
import { classify, skySvg, skyText, sunUp } from './sky.js';

const JOURS_LONG = ['DIMANCHE', 'LUNDI', 'MARDI', 'MERCREDI', 'JEUDI', 'VENDREDI', 'SAMEDI'];
const JOURS = ['DIM.', 'LUN.', 'MAR.', 'MER.', 'JEU.', 'VEN.', 'SAM.'];
const byId = Object.fromEntries(LAYERS.map((l) => [l.id, l]));

function tint(layer, v, k = 1) {
  if (!Number.isFinite(v)) return 'transparent';
  let i = Math.round(layer.toIndex(v) * 255);
  i = i < 0 ? 0 : i > 255 ? 255 : i;
  const l = layer.lut;
  return `rgba(${l[i * 4]},${l[i * 4 + 1]},${l[i * 4 + 2]},${(l[i * 4 + 3] / 255) * k})`;
}


export class DetailTable {
  constructor(dayStrip, wrap, onPick) {
    this.dayStrip = dayStrip; this.wrap = wrap; this.onPick = onPick;
    this.cols = new Map(); // heure -> [éléments de la colonne]
    this.current = null;
  }

  /** loc = { lon, lat } du lieu : sert à savoir s'il fait jour (soleil / lune). */
  render(F, s, loc = null) {
    this.F = F;
    const n = s.hours.length;
    const local = s.hours.map((h) => localDate(F.runMs, h));
    const dayKey = local.map((d) => `${d.getUTCFullYear()}-${d.getUTCMonth()}-${d.getUTCDate()}`);

    // ---- bande des jours ----
    const days = [];
    s.hours.forEach((h, i) => {
      let d = days[days.length - 1];
      if (!d || d.key !== dayKey[i]) { d = { key: dayKey[i], first: h, date: local[i], tmin: Infinity, tmax: -Infinity, rain: 0, gust: -Infinity, cs: 0, cn: 0, rmax: 0 }; days.push(d); }
      if (Number.isFinite(s.temp[i])) { d.tmin = Math.min(d.tmin, s.temp[i]); d.tmax = Math.max(d.tmax, s.temp[i]); }
      if (Number.isFinite(s.mm[i])) d.rain += s.mm[i];
      if (Number.isFinite(s.gust[i])) d.gust = Math.max(d.gust, s.gust[i]);
      if (Number.isFinite(s.rain[i])) d.rmax = Math.max(d.rmax, s.rain[i]);
      if (Number.isFinite(s.tcc?.[i]) && (!loc || sunUp(F.runMs + h * 3.6e6, loc.lat, loc.lon))) { d.cs += s.tcc[i]; d.cn++; }
    });
    this.dayStrip.innerHTML = days.map((d) => {
      // jour sans aucune valeur (ex. meteoblue avant son début) : « – » plutôt que ±Infinity
      if (d.tmin === Infinity) d.tmin = d.tmax = NaN;
      if (d.gust === -Infinity) d.gust = NaN;
      const r = d.rain;
      const rainTxt = r >= 0.5 ? `<i class="d-rain">${r < 10 ? r.toFixed(1) : Math.round(r)} mm</i>` : '<i class="d-rain none">&nbsp;</i>';
      // pictogramme du jour : nébulosité moyenne de la journée + pluie cumulée (au moins 1 mm = jour de pluie)
      const dayPic = classify(d.cn ? d.cs / d.cn : NaN, r >= 15 ? Math.max(d.rmax, 4) : r >= 5 ? Math.max(d.rmax, 1) : r >= 1 ? Math.max(d.rmax, 0.2) : 0, false);
      return `<button data-h="${d.first}" style="--c:${tint(byId.wind, d.gust, 0.9)}" title="${skyText(dayPic)}">
        <span class="d-name">${JOURS[d.date.getUTCDay()]}</span>
        <span class="d-date">${d.date.getUTCDate()}</span>
        <span class="d-pic">${skySvg(dayPic)}</span>
        <b>${fmt('temp', d.tmax)}°</b><span class="d-min">${fmt('temp', d.tmin)}°</span>
        ${rainTxt}<em>${fmt('wind', d.gust)} ${label('wind')}</em></button>`;
    }).join('');

    // ---- tableau ----
    const rows = { day: '', hour: '', sky: '', temp: '', rain: '', wind: '', gust: '', dir: '', pres: '' };
    let i = 0;
    while (i < n) {
      let j = i; while (j + 1 < n && dayKey[j + 1] === dayKey[i]) j++;
      const d = local[i];
      rows.day += `<th colspan="${j - i + 1}" class="dayh"><span class="dl">${JOURS_LONG[d.getUTCDay()]} ${d.getUTCDate()}</span></th>`;
      i = j + 1;
    }
    s.hours.forEach((h, k) => {
      const first = k === 0 || dayKey[k] !== dayKey[k - 1];
      const cls = `c${first ? ' first' : ''}${k && s.hours[k] - s.hours[k - 1] > 3 ? ' wide' : ''}`;
      const td = (content, style = '', extra = '') => `<td class="${cls} ${extra}" data-h="${h}" style="${style}">${content}</td>`;
      rows.hour += td(String(local[k].getUTCHours()), '', 'hr');
      const night = loc ? !sunUp(F.runMs + h * 3.6e6, loc.lat, loc.lon) : false;
      const cat = classify(s.tcc?.[k], s.rain[k], night, s.mm[k]);
      rows.sky += td(skySvg(cat), '', 'sk').replace('<td ', `<td title="${skyText(cat)}" `);
      rows.temp += td(`<b>${fmt('temp', s.temp[k])}°</b>`, `background:${tint(byId.temp, s.temp[k], 0.35)}`);
      const mm = s.mm[k];
      rows.rain += td(Number.isFinite(mm) && mm >= 0.1 ? (mm < 10 ? mm.toFixed(1) : String(Math.round(mm))) : '', `background:${tint(byId.rain, s.rain[k], 0.85)}`);
      rows.wind += td(`<b>${fmt('wind', s.wind[k])}</b>`);
      rows.gust += td(fmt('wind', s.gust[k]), `background:${tint(byId.wind, s.gust[k], 0.85)}`, 'g');
      rows.dir += td(Number.isFinite(s.dir[k]) ? `<span class="arrow" style="transform:rotate(${Math.round(s.dir[k] + 180)}deg)">↑</span>` : '');
      rows.pres += td(fmt('pres', s.pres[k]), '', 'pr');
    });
    const lab = (t, u) => `<th class="rl"><span>${t}</span><small>${u}</small></th>`;
    this.wrap.innerHTML = `<table>
      <tr class="r-day"><th class="rl"></th>${rows.day}</tr>
      <tr class="r-hour">${lab('h', 'Nouméa')}${rows.hour}</tr>
      <tr class="r-sky">${lab('Ciel', '')}${rows.sky}</tr>
      <tr>${lab('Temp.', label('temp'))}${rows.temp}</tr>
      <tr>${lab('Pluie', 'mm')}${rows.rain}</tr>
      <tr>${lab('Vent', label('wind'))}${rows.wind}</tr>
      <tr>${lab('Rafales', label('wind'))}${rows.gust}</tr>
      <tr class="r-dir">${lab('Direction', '')}${rows.dir}</tr>
      <tr>${lab('Pression', label('pres'))}${rows.pres}</tr>
    </table>`;

    this.cols.clear();
    this.wrap.querySelectorAll('td[data-h]').forEach((td) => {
      const h = Number(td.dataset.h);
      if (!this.cols.has(h)) this.cols.set(h, []);
      this.cols.get(h).push(td);
    });
    this.current = null;
  }

  /** Met en évidence la colonne la plus proche de l'heure t (et la fait défiler si besoin). */
  highlight(t, scroll = true) {
    if (!this.F) return;
    const h = this.F.nearestHour(t);
    if (h === this.current) return;
    (this.cols.get(this.current) || []).forEach((td) => td.classList.remove('now', 'now-top', 'now-bot'));
    const list = this.cols.get(h) || [];
    list.forEach((td, idx) => {
      td.classList.add('now');
      if (idx === 0) td.classList.add('now-top');
      if (idx === list.length - 1) td.classList.add('now-bot');
    });
    this.current = h;
    if (scroll && list[0]) {
      const w = this.wrap, x = list[0].offsetLeft, cw = list[0].offsetWidth, lab = 58;
      if (x < w.scrollLeft + lab) w.scrollTo({ left: x - lab - 4, behavior: 'smooth' });
      else if (x + cw > w.scrollLeft + w.clientWidth) w.scrollTo({ left: x + cw - w.clientWidth + 4, behavior: 'smooth' });
    }
    // jour courant dans la bande
    const sel = [...this.dayStrip.children].filter((b) => Number(b.dataset.h) <= h).pop();
    [...this.dayStrip.children].forEach((b) => b.classList.toggle('sel', b === sel));
  }

  bind() {
    this.wrap.addEventListener('click', (e) => {
      const td = e.target.closest('td[data-h]');
      if (td) this.onPick(Number(td.dataset.h));
    });
    this.dayStrip.addEventListener('click', (e) => {
      const b = e.target.closest('button');
      if (!b) return;
      const h = Number(b.dataset.h);
      this.onPick(h);
      const td = (this.cols.get(h) || [])[0];
      if (td) this.wrap.scrollTo({ left: td.offsetLeft - 62, behavior: 'smooth' });
    });
  }
}
