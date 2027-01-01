// Météogramme : quatre graphiques empilés (vent, pression, pluie, température) sur toute la prévision.
import { convert, label } from './units.js';
const TZ_OFFSET_H = 11; // Pacific/Noumea, sans heure d'été
const JOURS = ['dim.', 'lun.', 'mar.', 'mer.', 'jeu.', 'ven.', 'sam.'];

export function localDate(runMs, hours) {
  return new Date(runMs + (hours + TZ_OFFSET_H) * 3600e3); // lire avec getUTC*
}

export function drawMeteogram(canvas, F, s0, t) {
  const cv = (kind, arr) => arr.map((v) => convert(kind, v));
  const s = { ...s0, wind: cv('wind', s0.wind), gust: cv('wind', s0.gust), pres: cv('pres', s0.pres), temp: cv('temp', s0.temp) };
  const dpr = Math.min(window.devicePixelRatio || 1, 2.5);
  const r = canvas.getBoundingClientRect();
  canvas.width = Math.round(r.width * dpr); canvas.height = Math.round(r.height * dpr);
  const ctx = canvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  const W = r.width, H = r.height;
  ctx.clearRect(0, 0, W, H);

  const padL = 40, padR = 8, top = 6, axis = 18;
  const charts = [
    { key: 'wind', label: `Vent · rafales (${label('wind')})`, color: '#5ec8ff', min: 0, fmt: (v) => Math.round(v) },
    { key: 'pres', label: `Pression (${label('pres')})`, color: '#ffd166', fmt: (v) => Math.round(v) },
    { key: 'rain', label: 'Pluie (mm/h)', color: '#4aa3ff', min: 0, bars: true, fmt: (v) => (v < 10 ? v.toFixed(1) : Math.round(v)) },
    { key: 'temp', label: `Température (${label('temp')})`, color: '#ff8a5c', fmt: (v) => Math.round(v) },
  ];
  const ch = (H - top - axis) / charts.length;
  const xOf = (h) => padL + (h / F.maxH) * (W - padL - padR);

  // jours (minuit local)
  const startLocalH = new Date(F.runMs).getUTCHours() + TZ_OFFSET_H;
  const days = [];
  for (let h = 0; h <= F.maxH; h++) if ((h + startLocalH) % 24 === 0) days.push(h);

  charts.forEach((c, n) => {
    const y0 = top + n * ch, y1 = y0 + ch - 6;
    const vals = s[c.key];
    const list = c.key === 'wind' ? vals.concat(s.gust) : vals;
    let lo = Math.min(...list.filter(Number.isFinite)), hi = Math.max(...list.filter(Number.isFinite));
    if (c.min !== undefined) lo = Math.min(lo, c.min);
    if (!(hi > lo)) hi = lo + 1;
    const pad = (hi - lo) * 0.08;
    if (c.min === undefined) lo -= pad;
    hi += pad;
    const yOf = (v) => y1 - ((v - lo) / (hi - lo)) * (y1 - y0 - 10);

    ctx.fillStyle = 'rgba(255,255,255,0.04)'; ctx.fillRect(padL, y0, W - padL - padR, y1 - y0);
    ctx.strokeStyle = 'rgba(255,255,255,0.08)'; ctx.lineWidth = 1;
    days.forEach((d) => { const x = xOf(d); ctx.beginPath(); ctx.moveTo(x, y0); ctx.lineTo(x, y1); ctx.stroke(); });

    ctx.fillStyle = 'rgba(255,255,255,0.55)'; ctx.font = '10px system-ui, sans-serif'; ctx.textAlign = 'right'; ctx.textBaseline = 'middle';
    ctx.fillText(String(c.fmt(hi - pad)), padL - 4, y0 + 8);
    ctx.fillText(String(c.fmt(lo + (c.min === undefined ? pad : 0))), padL - 4, y1 - 6);
    ctx.textAlign = 'left'; ctx.fillStyle = 'rgba(255,255,255,0.75)'; ctx.font = '600 10px system-ui, sans-serif';
    ctx.fillText(c.label, padL + 4, y0 + 8);

    if (c.bars) {
      ctx.fillStyle = c.color;
      s.hours.forEach((h, i) => {
        const v = vals[i]; if (!Number.isFinite(v) || v <= 0.01) return;
        const prev = i > 0 ? s.hours[i - 1] : h - 3;
        const xa = xOf(prev), xb = xOf(h);
        ctx.fillRect(xa + 0.5, yOf(v), Math.max(1, xb - xa - 1), y1 - yOf(v));
      });
    } else {
      if (c.key === 'wind') {
        ctx.beginPath();
        s.hours.forEach((h, i) => { const v = s.gust[i]; if (Number.isFinite(v)) (i ? ctx.lineTo(xOf(h), yOf(v)) : ctx.moveTo(xOf(h), yOf(v))); });
        ctx.strokeStyle = 'rgba(255,120,120,0.85)'; ctx.lineWidth = 1.2; ctx.stroke();
      }
      ctx.beginPath(); let started = false;
      s.hours.forEach((h, i) => { const v = vals[i]; if (!Number.isFinite(v)) return; started ? ctx.lineTo(xOf(h), yOf(v)) : ctx.moveTo(xOf(h), yOf(v)); started = true; });
      ctx.strokeStyle = c.color; ctx.lineWidth = 2; ctx.stroke();
    }
  });

  // axe : jours
  ctx.fillStyle = 'rgba(255,255,255,0.7)'; ctx.font = '10px system-ui, sans-serif'; ctx.textBaseline = 'alphabetic'; ctx.textAlign = 'left';
  days.forEach((d) => {
    const ld = localDate(F.runMs, d);
    ctx.fillText(`${JOURS[ld.getUTCDay()]} ${ld.getUTCDate()}`, xOf(d) + 3, H - 5);
  });

  // curseur temporel
  const x = xOf(Math.min(Math.max(t, 0), F.maxH));
  ctx.strokeStyle = '#ffffff'; ctx.lineWidth = 1.5;
  ctx.beginPath(); ctx.moveTo(x, top); ctx.lineTo(x, H - axis); ctx.stroke();
  return { xToHour: (px) => Math.min(Math.max(((px - padL) / (W - padL - padR)) * F.maxH, 0), F.maxH) };
}
