/* Tableau de bord SRE de SRV-PILAT.
 *
 * Interroge le serveur (server.py), qui relaie en lecture seule Prometheus,
 * Alertmanager, demo-flask et Toxiproxy. Graphiques en SVG, sans bibliothèque.
 * Les noms et valeurs venus des API sont insérés avec textContent, jamais innerHTML.
 */
'use strict';

// --- Périodes : durée, pas des séries, fenêtre des rate() ------------------------
const RANGES = {
  '1h': { seconds: 3600, step: 30, window: '2m' },
  '6h': { seconds: 21600, step: 120, window: '4m' },
  '24h': { seconds: 86400, step: 300, window: '10m' },
  '7d': { seconds: 604800, step: 1800, window: '1h' },
};
const REFRESH_MS = 30000;
const SLO_TARGET = 0.999;
const BURN_ALERT = 14.4;

let rangeKey = RANGES[localStorage.getItem('sre-range')] ? localStorage.getItem('sre-range') : '1h';
const drawn = new Map(); // id de carte -> fonction de dessin (redessin au redimensionnement / changement de thème)

// --- Outils ----------------------------------------------------------------------
const $ = (sel) => document.querySelector(sel);
const NS = 'http://www.w3.org/2000/svg';

function svgEl(tag, attrs, parent) {
  const e = document.createElementNS(NS, tag);
  for (const [k, v] of Object.entries(attrs || {})) e.setAttribute(k, v);
  if (parent) parent.appendChild(e);
  return e;
}

function htmlEl(tag, cls, text, parent) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined && text !== null) e.textContent = text;
  if (parent) parent.appendChild(e);
  return e;
}

const cssVar = (name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();

function num(v, digits = 1) {
  if (v === null || v === undefined || Number.isNaN(v)) return '—';
  return v.toLocaleString('fr-FR', { minimumFractionDigits: digits, maximumFractionDigits: digits });
}

function axisNum(v) {
  const abs = Math.abs(v);
  if (abs >= 10000) return (v / 1000).toLocaleString('fr-FR', { maximumFractionDigits: 0 }) + 'K';
  const digits = abs === 0 || abs >= 10 ? 0 : abs >= 1 ? 1 : 2;
  return v.toLocaleString('fr-FR', { maximumFractionDigits: digits });
}

function duration(minutes) {
  if (!Number.isFinite(minutes)) return '—';
  if (minutes < 1) return 'moins d\'une minute';
  const d = Math.floor(minutes / 1440);
  const h = Math.floor((minutes % 1440) / 60);
  const m = Math.round(minutes % 60);
  if (d > 0) return `${d} j ${h} h`;
  if (h > 0) return `${h} h ${String(m).padStart(2, '0')}`;
  return `${m} min`;
}

function timeLabel(t, withDay) {
  const d = new Date(t * 1000);
  return withDay
    ? d.toLocaleString('fr-FR', { weekday: 'short', day: '2-digit', hour: '2-digit', minute: '2-digit' })
    : d.toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' });
}

function setHostLinks() {
  // Les liens vers Grafana suivent l'adresse utilisée pour ouvrir ce tableau de bord
  document.querySelectorAll('[data-host-link]').forEach((a) => {
    const [port, path] = a.dataset.hostLink.split(':');
    a.href = `${location.protocol}//${location.hostname}:${port}${path}`;
  });
}

// --- Accès aux données -------------------------------------------------------------
async function getJSON(url) {
  const r = await fetch(url, { cache: 'no-store' });
  if (!r.ok) throw new Error(`${url} : HTTP ${r.status}`);
  return r.json();
}

async function prom(query) {
  const data = await getJSON('/api/prom/query?' + new URLSearchParams({ query }));
  return data.data.result;
}

async function promRange(query, step) {
  const r = RANGES[rangeKey];
  const end = Math.floor(Date.now() / 1000);
  const s = step || r.step;
  const data = await getJSON('/api/prom/query_range?' + new URLSearchParams({
    query, start: end - r.seconds, end, step: s,
  }));
  return data.data.result.map((res) => ({
    metric: res.metric,
    points: res.values.map(([t, v]) => [t, v === 'NaN' ? null : Number(v)]),
  }));
}

const scalar = (result) => (result.length && result[0].value[1] !== 'NaN' ? Number(result[0].value[1]) : null);

// --- Infobulle ---------------------------------------------------------------------
const tooltip = $('#tooltip');

function showTooltip(x, y, title, rows) {
  tooltip.replaceChildren();
  htmlEl('div', 'tt-title', title, tooltip);
  for (const row of rows) {
    const line = htmlEl('div', 'tt-row', null, tooltip);
    if (row.color) htmlEl('span', 'tt-key', null, line).style.background = row.color;
    htmlEl('span', 'tt-value', row.value, line);
    if (row.name) htmlEl('span', 'tt-name', row.name, line);
  }
  tooltip.hidden = false;
  const w = tooltip.offsetWidth;
  const h = tooltip.offsetHeight;
  const left = x + 14 + w > window.innerWidth ? x - w - 14 : x + 14;
  const top = Math.min(y + 14, window.innerHeight - h - 8);
  tooltip.style.left = `${Math.max(8, left)}px`;
  tooltip.style.top = `${Math.max(8, top)}px`;
}

const hideTooltip = () => { tooltip.hidden = true; };

// --- En-tête de carte : titre, sous-titre, bouton tableau --------------------------
function cardHead(card, title, sub) {
  card.replaceChildren();
  const head = htmlEl('div', 'chart-head', null, card);
  const left = htmlEl('div', null, null, head);
  htmlEl('div', 'chart-title', title, left);
  if (sub) htmlEl('div', 'chart-sub', sub, left);
  return head;
}

function addTableToggle(head, card, buildTable) {
  const btn = htmlEl('button', 'table-toggle', 'Tableau', head);
  btn.type = 'button';
  btn.setAttribute('aria-expanded', 'false');
  let table = null;
  btn.addEventListener('click', () => {
    if (table) {
      table.remove(); table = null;
      btn.textContent = 'Tableau'; btn.setAttribute('aria-expanded', 'false');
    } else {
      table = buildTable(); card.appendChild(table);
      btn.textContent = 'Masquer'; btn.setAttribute('aria-expanded', 'true');
    }
  });
}

function showError(card, title, err) {
  cardHead(card, title);
  htmlEl('div', 'empty', 'Données indisponibles', card);
  console.warn(title, err);
}

// --- Graphique en courbes -------------------------------------------------------------
// cfg : { title, sub, series: [{ name, color: '--series-1', points }], fmt, unit,
//         yMax, threshold: { value, label }, stepped, height }
function niceMax(v) {
  if (!(v > 0)) return 1;
  const p = 10 ** Math.floor(Math.log10(v));
  const n = v / p;
  return (n <= 1 ? 1 : n <= 2 ? 2 : n <= 2.5 ? 2.5 : n <= 5 ? 5 : 10) * p;
}

function lineChart(card, cfg) {
  const draw = () => {
    const head = cardHead(card, cfg.title, cfg.sub);
    const series = cfg.series.filter((s) => s.points.some((p) => p[1] !== null));
    if (!series.length) {
      htmlEl('div', 'empty', cfg.empty || 'Aucune donnée sur la période', card);
      return;
    }
    if (series.length >= 2) {
      const legend = htmlEl('div', 'legend', null, card);
      for (const s of series) {
        const item = htmlEl('span', 'legend-item', null, legend);
        htmlEl('span', 'legend-key', null, item).style.background = cssVar(s.color);
        htmlEl('span', null, s.name, item);
      }
    }
    addTableToggle(head, card, () => dataTable(series, cfg));

    const box = htmlEl('div', 'chart', null, card);
    const W = Math.max(box.clientWidth, 240);
    const H = cfg.height || 190;
    const m = { l: 44, r: series.length === 1 ? 58 : 12, t: 12, b: 24 };
    const svg = svgEl('svg', { viewBox: `0 0 ${W} ${H}`, height: H, role: 'img', 'aria-label': cfg.title }, box);

    const r = RANGES[rangeKey];
    const t1 = Math.floor(Date.now() / 1000);
    const t0 = t1 - r.seconds;
    let maxV = cfg.yMax || 0;
    for (const s of series) for (const [, v] of s.points) if (v !== null && v > maxV) maxV = v;
    if (cfg.threshold) maxV = Math.max(maxV, cfg.threshold.value * 1.2);
    let minV = 0;
    for (const s of series) for (const [, v] of s.points) if (v !== null && v < minV) minV = v;
    const top = cfg.fixedMax || niceMax(maxV);
    const bottom = minV < 0 ? -niceMax(-minV) : 0;
    const x = (t) => m.l + ((t - t0) / (t1 - t0)) * (W - m.l - m.r);
    const y = (v) => m.t + (1 - (v - bottom) / (top - bottom)) * (H - m.t - m.b);

    // Grille et axe Y
    const ticks = 4;
    for (let i = 0; i <= ticks; i++) {
      const v = bottom + ((top - bottom) * i) / ticks;
      svgEl('line', { x1: m.l, x2: W - m.r, y1: y(v), y2: y(v), class: v === 0 ? 'baseline' : 'gridline' }, svg);
      svgEl('text', { x: m.l - 6, y: y(v) + 4, 'text-anchor': 'end' }, svg).textContent = axisNum(v);
    }
    // Axe X : sur plusieurs jours, un repère par minuit (un sur deux si la place manque) ;
    // sinon 5 repères horaires
    const withDay = r.seconds > 86400;
    if (withDay) {
      const minuits = [];
      const d = new Date(t0 * 1000);
      d.setHours(24, 0, 0, 0);
      for (; d.getTime() / 1000 < t1; d.setDate(d.getDate() + 1)) minuits.push(d.getTime() / 1000);
      const pas = (W - m.l - m.r) / minuits.length < 56 ? 2 : 1;
      minuits.forEach((t, k) => {
        if (k % pas) return;
        svgEl('text', { x: x(t), y: H - 6, 'text-anchor': 'middle' }, svg).textContent =
          new Date(t * 1000).toLocaleDateString('fr-FR', { weekday: 'short', day: '2-digit' });
      });
    } else {
      for (let i = 0; i <= 4; i++) {
        const t = t0 + ((t1 - t0) * i) / 4;
        const anchor = i === 0 ? 'start' : i === 4 ? 'end' : 'middle';
        svgEl('text', { x: x(t), y: H - 6, 'text-anchor': anchor }, svg).textContent = timeLabel(t, false);
      }
    }

    // Seuil
    if (cfg.threshold && cfg.threshold.value <= top) {
      const ty = y(cfg.threshold.value);
      svgEl('line', { x1: m.l, x2: W - m.r, y1: ty, y2: ty, class: 'threshold' }, svg);
      svgEl('text', { x: m.l + 6, y: ty - 5, class: 'threshold-label' }, svg).textContent = cfg.threshold.label;
    }

    // Séries : une coupure là où il manque des points
    const gap = (cfg.step || r.step) * 2.5;
    for (const s of series) {
      const color = cssVar(s.color);
      // Segments continus : coupés par un point manquant ou un trou de plus de 2,5 pas
      const segments = [];
      let seg = null;
      let prevT = null;
      for (const [t, v] of s.points) {
        if (v === null) { seg = null; continue; }
        if (!seg || t - prevT > gap) { seg = []; segments.push(seg); }
        seg.push([x(t), y(Math.max(Math.min(v, top), bottom))]);
        prevT = t;
      }
      const base = y(Math.max(bottom, 0)).toFixed(1);
      let d = '';
      let area = '';
      for (const pts of segments) {
        let path = `M${pts[0][0].toFixed(1)},${pts[0][1].toFixed(1)}`;
        for (const [px, py] of pts.slice(1)) {
          path += cfg.stepped ? `H${px.toFixed(1)}V${py.toFixed(1)}` : `L${px.toFixed(1)},${py.toFixed(1)}`;
        }
        d += path;
        area += `${path}L${pts[pts.length - 1][0].toFixed(1)},${base}L${pts[0][0].toFixed(1)},${base}Z`;
      }
      if (series.length === 1 && area) {
        svgEl('path', { d: area, fill: color, 'fill-opacity': 0.1, stroke: 'none' }, svg);
      }
      svgEl('path', { d, fill: 'none', stroke: color, 'stroke-width': 2, 'stroke-linejoin': 'round', 'stroke-linecap': 'round' }, svg);

      // Point final (anneau couleur surface) et valeur au bout pour une série seule
      const last = [...s.points].reverse().find((p) => p[1] !== null);
      if (last) {
        const lx = x(last[0]);
        const ly = y(Math.max(Math.min(last[1], top), bottom));
        svgEl('circle', { cx: lx, cy: ly, r: 4, fill: color, stroke: cssVar('--surface'), 'stroke-width': 2 }, svg);
        if (series.length === 1) {
          svgEl('text', { x: lx + 8, y: ly + 4, class: 'end-label' }, svg).textContent = cfg.fmt(last[1]);
        }
      }
    }

    // Réticule + infobulle : toutes les séries à l'instant le plus proche
    const cross = svgEl('line', { y1: m.t, y2: H - m.b, class: 'crosshair', visibility: 'hidden' }, svg);
    const dots = series.map((s) => svgEl('circle', { r: 4, fill: cssVar(s.color), stroke: cssVar('--surface'), 'stroke-width': 2, visibility: 'hidden' }, svg));
    const hit = svgEl('rect', { x: m.l, y: 0, width: W - m.l - m.r, height: H, fill: 'transparent' }, svg);
    const times = [...new Set(series.flatMap((s) => s.points.map((p) => p[0])))].sort((a, b) => a - b);
    const onMove = (ev) => {
      const rect = svg.getBoundingClientRect();
      const px = ((ev.clientX - rect.left) / rect.width) * W;
      const t = t0 + ((px - m.l) / (W - m.l - m.r)) * (t1 - t0);
      let best = times[0];
      for (const tt of times) if (Math.abs(tt - t) < Math.abs(best - t)) best = tt;
      cross.setAttribute('x1', x(best)); cross.setAttribute('x2', x(best));
      cross.setAttribute('visibility', 'visible');
      const rows = [];
      series.forEach((s, i) => {
        const p = s.points.find((q) => q[0] === best);
        const v = p ? p[1] : null;
        if (v !== null) {
          dots[i].setAttribute('cx', x(best));
          dots[i].setAttribute('cy', y(Math.max(Math.min(v, top), bottom)));
          dots[i].setAttribute('visibility', 'visible');
        } else dots[i].setAttribute('visibility', 'hidden');
        rows.push({ color: cssVar(s.color), value: v === null ? '—' : cfg.fmt(v), name: series.length > 1 ? s.name : '' });
      });
      showTooltip(ev.clientX, ev.clientY, timeLabel(best, true), rows);
    };
    hit.addEventListener('pointermove', onMove);
    hit.addEventListener('pointerleave', () => {
      cross.setAttribute('visibility', 'hidden');
      dots.forEach((d) => d.setAttribute('visibility', 'hidden'));
      hideTooltip();
    });
  };
  drawn.set(card.id, draw);
  draw();
}

function dataTable(series, cfg) {
  const table = htmlEl('table', 'data-table');
  const tr = htmlEl('tr', null, null, htmlEl('thead', null, null, table));
  htmlEl('th', null, 'Heure', tr);
  for (const s of series) htmlEl('th', null, s.name, tr);
  const body = htmlEl('tbody', null, null, table);
  const times = [...new Set(series.flatMap((s) => s.points.map((p) => p[0])))].sort((a, b) => b - a);
  const every = Math.max(1, Math.ceil(times.length / 24)); // au plus 24 lignes, les plus récentes d'abord
  times.filter((_, i) => i % every === 0).forEach((t) => {
    const row = htmlEl('tr', null, null, body);
    htmlEl('td', null, timeLabel(t, true), row);
    for (const s of series) {
      const p = s.points.find((q) => q[0] === t);
      htmlEl('td', null, p && p[1] !== null ? cfg.fmt(p[1]) : '—', row);
    }
  });
  return table;
}

// --- Barres horizontales -----------------------------------------------------------
function barChart(card, cfg) {
  const draw = () => {
    const head = cardHead(card, cfg.title, cfg.sub);
    if (!cfg.items.length) { htmlEl('div', 'empty', 'Aucune donnée', card); return; }
    addTableToggle(head, card, () => {
      const table = htmlEl('table', 'data-table');
      const tr = htmlEl('tr', null, null, htmlEl('thead', null, null, table));
      htmlEl('th', null, 'Conteneur', tr); htmlEl('th', null, cfg.valueLabel, tr);
      const body = htmlEl('tbody', null, null, table);
      for (const it of cfg.items) {
        const row = htmlEl('tr', null, null, body);
        htmlEl('td', null, it.label, row); htmlEl('td', null, cfg.fmt(it.value), row);
      }
      return table;
    });
    const wrap = htmlEl('div', 'chart', null, card);
    const max = niceMax(Math.max(...cfg.items.map((i) => i.value)));
    for (const it of cfg.items) {
      const row = htmlEl('div', 'bar-row', null, wrap);
      htmlEl('span', 'bar-label', it.label, row);
      const track = htmlEl('div', 'bar-track', null, row);
      const bar = htmlEl('div', 'bar', null, track);
      const pct = (it.value / max) * 100;
      bar.style.width = `max(2px, calc(${pct}% - 56px))`;
      const label = htmlEl('span', 'bar-value', cfg.fmt(it.value), track);
      label.style.left = `max(2px, calc(${pct}% - 56px))`;
      track.addEventListener('pointermove', (ev) => showTooltip(ev.clientX, ev.clientY, it.label, [{ color: cssVar('--series-1'), value: cfg.fmt(it.value), name: cfg.valueLabel }]));
      track.addEventListener('pointerleave', hideTooltip);
    }
  };
  drawn.set(card.id, draw);
  draw();
}

// --- Tuiles et statuts ---------------------------------------------------------------
const STATUS = {
  good: { icon: '✓', label: 'Opérationnel' },
  warning: { icon: '!', label: 'Sous surveillance' },
  serious: { icon: '!', label: 'Dégradé' },
  critical: { icon: '✕', label: 'Incident' },
  nodata: { icon: '?', label: 'Inconnu' },
};

function badge(parent, level, text) {
  const b = htmlEl('span', 'badge', null, parent);
  htmlEl('span', `dot ${level}`, STATUS[level].icon, b).setAttribute('aria-hidden', 'true');
  htmlEl('span', null, text, b);
  return b;
}

function setTile(id, value, level, subText) {
  const tile = document.getElementById(id);
  tile.querySelector('.tile-value').textContent = value;
  const sub = tile.querySelector('.tile-sub');
  sub.replaceChildren();
  if (level) badge(sub, level, subText); else sub.textContent = subText;
}

function burnLevel(b) {
  if (b === null) return ['nodata', 'Pas de trafic'];
  if (b >= BURN_ALERT) return ['critical', 'Seuil d\'alerte dépassé'];
  if (b > 1) return ['warning', 'Plus vite que prévu'];
  return ['good', 'Rythme soutenable'];
}

function setMeter(meter, ratio, level) {
  const fill = meter.querySelector('.meter-fill');
  fill.style.width = `${Math.max(0, Math.min(1, ratio)) * 100}%`;
  fill.className = `meter-fill ${level || ''}`;
  meter.setAttribute('aria-valuenow', Math.round(Math.max(0, Math.min(1, ratio)) * 100));
}

// --- Blocs du tableau de bord ------------------------------------------------------------
async function loadSlo() {
  const [restant, total, sli30, burn1h, burn5m] = await Promise.all([
    prom('slo:demo_flask_budget_restant:minutes'),
    prom('slo:demo_flask_budget_total:minutes'),
    prom('slo:demo_flask_sli:ratio_rate30d'),
    prom('slo:demo_flask_burn_rate:1h'),
    prom('slo:demo_flask_burn_rate:5m'),
  ]).then((rs) => rs.map(scalar));

  // Chiffre principal : budget restant
  const budgetTotal = total || 43.2;
  $('#budget-value').textContent = restant === null ? '—' : num(restant, 1);
  $('#budget-of').textContent = `min sur ${num(budgetTotal, 1)}`;
  const ratio = restant === null ? 0 : restant / budgetTotal;
  setMeter($('#budget-meter'), ratio, ratio <= 0 ? 'critical' : ratio < 0.25 ? 'warning' : '');
  const note = $('#budget-note');
  note.replaceChildren();
  if (restant === null) {
    note.textContent = 'Pas encore de données de SLO.';
  } else if (restant <= 0) {
    badge(note, 'critical', 'Budget épuisé : le SLO n\'est plus tenu sur 30 jours. Priorité à la fiabilité.');
  } else if (burn1h !== null && burn1h > 1 && burn5m !== null && burn5m <= 1) {
    // Incident dans l'heure, mais terminé : projeter le rythme d'une heure n'aurait plus de sens
    note.append(`${num(Math.max(0, ratio * 100), 0)} % du budget restant. Un incident a entamé le budget dans la dernière heure ; `);
    htmlEl('strong', null, 'la consommation est revenue à la normale', note);
    note.append('.');
  } else if (burn1h !== null && burn1h > 1) {
    // À un burn rate b, on dépense b × 0,001 minute de budget par minute
    const left = restant / (burn1h * (1 - SLO_TARGET));
    note.append(`${num(Math.max(0, ratio * 100), 0)} % du budget restant. Au rythme de la dernière heure, il sera épuisé dans `);
    htmlEl('strong', null, duration(left), note);
    note.append('.');
  } else {
    note.append(`${num(Math.max(0, ratio * 100), 0)} % du budget restant. Au rythme de la dernière heure, `);
    htmlEl('strong', null, 'il tient sur 30 jours', note);
    note.append('.');
  }

  setTile('tile-sli', sli30 === null ? '—' : `${num(sli30 * 100, 3)} %`,
    sli30 === null ? 'nodata' : sli30 >= SLO_TARGET ? 'good' : 'critical',
    sli30 === null ? 'Pas de données' : sli30 >= SLO_TARGET ? 'Objectif 99,9 % tenu' : 'Sous l\'objectif de 99,9 %');
  const [l1, t1] = burnLevel(burn1h);
  setTile('tile-burn1h', burn1h === null ? '—' : `× ${num(burn1h, burn1h < 10 ? 2 : 0)}`, l1, t1);
  const [l5, t5] = burnLevel(burn5m);
  setTile('tile-burn5m', burn5m === null ? '—' : `× ${num(burn5m, burn5m < 10 ? 2 : 0)}`, l5, t5);

  const [budgetSeries, burnSeries] = await Promise.all([
    promRange('slo:demo_flask_budget_restant:minutes'),
    Promise.all([promRange('slo:demo_flask_burn_rate:5m'), promRange('slo:demo_flask_burn_rate:1h')]),
  ]);
  lineChart($('#chart-budget'), {
    title: 'Budget d\'erreur restant',
    sub: 'Minutes de panne encore permises sur 30 jours · chaque incident y laisse une marche',
    series: [{ name: 'Budget restant', color: '--series-1', points: budgetSeries[0] ? budgetSeries[0].points : [] }],
    fmt: (v) => `${num(v, 1)} min`,
    yMax: budgetTotal,
  });
  lineChart($('#chart-burn'), {
    title: 'Burn rate',
    sub: 'Vitesse de consommation du budget · 1 = il dure 30 jours',
    series: [
      { name: 'sur 5 min', color: '--series-1', points: burnSeries[0][0] ? burnSeries[0][0].points : [] },
      { name: 'sur 1 h', color: '--series-2', points: burnSeries[1][0] ? burnSeries[1][0].points : [] },
    ],
    fmt: (v) => `× ${num(v, v < 10 ? 2 : 0)}`,
    threshold: { value: BURN_ALERT, label: 'seuil d\'alerte × 14,4' },
  });

  return { burn1h, burn5m, restant };
}

async function loadGolden() {
  const W = RANGES[rangeKey].window;
  const sel = 'exported_job="demo-flask"';
  const [traffic, errors, latency, cpu] = await Promise.all([
    promRange(`sum(rate(http_server_duration_milliseconds_count{${sel}}[${W}]))`),
    promRange(`100 * (sum(rate(http_server_duration_milliseconds_count{${sel}, http_status_code=~"5.."}[${W}])) or vector(0)) / sum(rate(http_server_duration_milliseconds_count{${sel}}[${W}]))`),
    promRange(`histogram_quantile(0.95, sum by (le, http_target) (rate(http_server_duration_milliseconds_bucket{${sel}, http_target=~"/|/health|/slow"}[${W}])))`),
    promRange(`100 * sum(rate(container_cpu_usage_seconds_total{name="demo-flask"}[${W}]))`),
  ]);
  const one = (res) => (res[0] ? res[0].points : []);
  lineChart($('#chart-traffic'), {
    title: 'Trafic', sub: 'Requêtes par seconde',
    series: [{ name: 'Trafic', color: '--series-1', points: one(traffic) }],
    fmt: (v) => `${num(v, 2)} req/s`, height: 160,
  });
  lineChart($('#chart-errors'), {
    title: 'Erreurs', sub: 'Part des réponses 5xx',
    series: [{ name: 'Erreurs', color: '--series-1', points: one(errors) }],
    fmt: (v) => `${num(v, v < 1 ? 2 : 1)} %`, height: 160,
    threshold: { value: 0.1, label: 'budget 0,1 %' },
  });
  // Couleur fixée par route : elle suit l'entité, pas son rang
  const ROUTES = [['/', '--series-1'], ['/health', '--series-2'], ['/slow', '--series-3']];
  lineChart($('#chart-latency'), {
    title: 'Latence p95', sub: 'Par route, en millisecondes',
    series: ROUTES.map(([route, color]) => {
      const res = latency.find((s) => s.metric.http_target === route);
      return { name: route, color, points: res ? res.points : [] };
    }),
    fmt: (v) => `${num(v, v < 10 ? 1 : 0)} ms`, height: 160,
  });
  lineChart($('#chart-saturation'), {
    title: 'Saturation', sub: 'CPU du conteneur, en % d\'un cœur',
    series: [{ name: 'CPU', color: '--series-1', points: one(cpu) }],
    fmt: (v) => `${num(v, 1)} %`, height: 160,
  });
}

// --- Services et conteneurs : SLO de disponibilité de chacun des 20 conteneurs -------------
// Même définition que apps/prometheus/rules/slo-conteneurs.yml : sonde HTTP ou TCP quand le
// conteneur en a une, sinon réussite de la collecte Prometheus (up). fenetre = null : valeur instantanée.
function dispoExpr(fenetre) {
  const f = (sel) => (fenetre ? `avg_over_time(${sel}[${fenetre}])` : sel);
  return `max by (conteneur) (label_replace(${f('probe_success{job=~"blackbox-http|blackbox-tcp"}')}, "conteneur", "$1", "instance", "(?:https?://)?([^:/]+).*"))`
    + ` or max by (conteneur) (label_replace(label_replace(${f('up{job=~"node|cadvisor|nginx|otel-collector|alloy|blackbox-exporter"}')}, "conteneur", "$1", "job", "(.*)"), "conteneur", "$1-exporter", "job", "(node|nginx)"))`;
}

const NOMS = {
  'pilat-web': 'Site Pilat Industries', portail: 'Portail', 'demo-flask': 'demo-flask', grafana: 'Grafana',
  glpi: 'GLPI', 'glpi-db': 'Base GLPI (MariaDB)', 'uptime-kuma': 'Uptime Kuma', mailpit: 'Mailpit',
  prometheus: 'Prometheus', alertmanager: 'Alertmanager', loki: 'Loki', tempo: 'Tempo', toxiproxy: 'Toxiproxy',
  'sre-dashboard': 'Tableau SRE', 'node-exporter': 'node-exporter', cadvisor: 'cAdvisor',
  'nginx-exporter': 'nginx-exporter', 'otel-collector': 'OTel Collector', alloy: 'Alloy', 'blackbox-exporter': 'Blackbox exporter',
};
const COLLECTE = ['node-exporter', 'cadvisor', 'nginx-exporter', 'otel-collector', 'alloy', 'blackbox-exporter'];
const SOURCE = (c) => (c === 'glpi-db' ? 'sonde TCP 3306' : COLLECTE.includes(c) ? 'collecte Prometheus' : 'sonde HTTP');

function octets(v) {
  if (v >= 1024 ** 3) return `${num(v / 1024 ** 3, 1)} Go`;
  return `${num(v / 1024 ** 2, 0)} Mo`;
}

async function loadAvailability() {
  const r = RANGES[rangeKey];
  const cellStep = Math.max(r.step, Math.round(r.seconds / 48));
  const parC = (res, cle = 'conteneur') => Object.fromEntries(res.map((s) => [s.metric[cle], Number(s.value[1])]));
  const [now, periode, history, sli30, restant, burn, latence, cpu, mem, meta] = await Promise.all([
    prom(dispoExpr(null)),
    prom(dispoExpr(`${r.seconds}s`)),
    promRange(dispoExpr(`${cellStep}s`), cellStep),
    prom('slo:conteneur_sli:ratio_rate30d'),
    prom('slo:conteneur_budget_restant:minutes'),
    prom('slo:conteneur_burn_rate:1h'),
    prom(`max by (conteneur) (label_replace(avg_over_time(probe_duration_seconds{job=~"blackbox-http|blackbox-tcp"}[${r.window}]), "conteneur", "$1", "instance", "(?:https?://)?([^:/]+).*"))`),
    prom(`sum by (name) (rate(container_cpu_usage_seconds_total{name!=""}[${r.seconds}s])) * 100`),
    prom('sum by (name) (container_memory_working_set_bytes{name!=""})'),
    prom('max by (name, container_label_pilat_category) (container_last_seen{name!=""})'),
  ]);
  const nowMap = parC(now); const perMap = parC(periode); const sliMap = parC(sli30);
  const resMap = parC(restant); const burnMap = parC(burn); const latMap = parC(latence);
  const cpuMap = parC(cpu, 'name'); const memMap = parC(mem, 'name');
  const catMap = Object.fromEntries(meta.map((s) => [s.metric.name, s.metric.container_label_pilat_category]));
  const histMap = Object.fromEntries(history.map((s) => [s.metric.conteneur, s.points]));
  const budgetTotal = (1 - SLO_TARGET) * 43200;

  const conteneurs = Object.keys({ ...nowMap, ...perMap });
  const down = conteneurs.filter((c) => nowMap[c] !== 1);
  const sousObjectif = conteneurs.filter((c) => resMap[c] !== undefined && resMap[c] <= 0);
  // Priorité : en panne, puis le budget le plus entamé, puis l'ordre alphabétique
  conteneurs.sort((a, b) => ((nowMap[a] === 1) - (nowMap[b] === 1))
    || ((resMap[a] ?? budgetTotal) - (resMap[b] ?? budgetTotal))
    || (NOMS[a] || a).localeCompare(NOMS[b] || b));

  const card = $('#availability');
  card.replaceChildren();
  const resume = htmlEl('div', 'avail-summary', null, card);
  badge(resume, down.length ? 'critical' : 'good', down.length
    ? `${down.length} conteneur(s) injoignable(s) sur ${conteneurs.length}` : `${conteneurs.length} conteneurs joignables`);
  badge(resume, sousObjectif.length ? 'warning' : 'good', sousObjectif.length
    ? `${sousObjectif.length} sous l'objectif de 30 jours` : 'Tous tiennent leur SLO de 30 jours');
  const plusBas = conteneurs.find((c) => resMap[c] !== undefined && resMap[c] < budgetTotal);
  if (plusBas) htmlEl('span', 'muted', `Budget le plus entamé : ${NOMS[plusBas] || plusBas}, ${num(resMap[plusBas], 1)} min restantes`, resume);

  const head = htmlEl('div', 'avail-row head', null, card);
  ['Conteneur', 'Dispo. période', 'SLI 30 j', 'Budget', 'Burn 1 h', 'Latence', 'CPU', 'Mémoire', 'Historique de la période']
    .forEach((t, i) => htmlEl('span', i > 0 && i < 8 ? `num col-${i}` : null, t, head));

  const t1 = Math.floor(Date.now() / 1000);
  const t0 = t1 - r.seconds;
  const pct = (v, d) => (v === undefined ? '—' : `${num(v * 100, d)} %`);
  for (const c of conteneurs) {
    const ok = nowMap[c] === 1;
    const row = htmlEl('div', 'avail-row', null, card);
    const name = htmlEl('div', 'avail-cell-name', null, row);
    badge(name, ok ? 'good' : 'critical', NOMS[c] || c).classList.add('avail-name');
    htmlEl('div', 'avail-url', `${c} · ${catMap[c] || '—'} · ${SOURCE(c)}`, name);

    htmlEl('span', 'num col-1', pct(perMap[c], 2), row);
    const sli = htmlEl('span', 'num col-2', pct(sliMap[c], 3), row);
    if (sliMap[c] !== undefined && sliMap[c] < SLO_TARGET) sli.classList.add('below');

    const b = htmlEl('div', 'num col-3 budget-cell', null, row);
    const res = resMap[c];
    htmlEl('span', null, res === undefined ? '—' : `${num(res, 1)} min`, b);
    const meter = htmlEl('div', 'meter small', null, b);
    const fill = htmlEl('div', 'meter-fill', null, meter);
    const ratio = res === undefined ? 0 : Math.max(0, Math.min(1, res / budgetTotal));
    fill.style.width = `${ratio * 100}%`;
    if (res !== undefined && res <= 0) fill.classList.add('critical');
    else if (ratio < 0.25) fill.classList.add('warning');

    const bu = burnMap[c];
    const burnCell = htmlEl('span', 'num col-4', bu === undefined ? '—' : `× ${num(bu, bu < 10 ? 1 : 0)}`, row);
    if (bu >= BURN_ALERT) burnCell.classList.add('below');
    htmlEl('span', 'num col-5', latMap[c] === undefined ? '—' : `${num(latMap[c] * 1000, 0)} ms`, row);
    htmlEl('span', 'num col-6', cpuMap[c] === undefined ? '—' : `${num(cpuMap[c], cpuMap[c] < 10 ? 1 : 0)} %`, row);
    htmlEl('span', 'num col-7', memMap[c] === undefined ? '—' : octets(memMap[c]), row);

    // Frise : 48 cases sur la période, couleur de statut + infobulle
    const strip = htmlEl('div', 'strip', null, row);
    strip.setAttribute('role', 'img');
    strip.setAttribute('aria-label', `Historique de disponibilité de ${NOMS[c] || c}`);
    const pts = histMap[c] || [];
    for (let i = 0; i < 48; i++) {
      const a = t0 + (i * r.seconds) / 48;
      const e = a + r.seconds / 48;
      const inCell = pts.filter(([t, v]) => t > a && t <= e && v !== null).map(([, v]) => v);
      const v = inCell.length ? inCell.reduce((s, x) => s + x, 0) / inCell.length : null;
      const cell = htmlEl('span', `cell ${v === null ? '' : v >= 0.999 ? 'good' : v >= 0.9 ? 'warning' : 'critical'}`, null, strip);
      cell.addEventListener('pointermove', (ev) => showTooltip(ev.clientX, ev.clientY,
        `${timeLabel(a, true)} → ${timeLabel(e, false)}`,
        [{ value: v === null ? 'pas de données' : `${num(v * 100, 1)} %`, name: v === null ? '' : 'disponible' }]));
      cell.addEventListener('pointerleave', hideTooltip);
    }
  }
  return { total: conteneurs.length, down: down.length };
}

async function loadInfra() {
  const r = RANGES[rangeKey];
  const W = r.window;
  const [cpu, mem, disk, memTotal] = await Promise.all([
    prom('100 - avg(rate(node_cpu_seconds_total{mode="idle"}[2m])) * 100'),
    prom('(1 - node_memory_MemAvailable_bytes / node_memory_MemTotal_bytes) * 100'),
    prom('(1 - node_filesystem_avail_bytes{mountpoint="/"} / node_filesystem_size_bytes{mountpoint="/"}) * 100'),
    prom('node_memory_MemTotal_bytes'),
  ]).then((rs) => rs.map(scalar));
  const level = (v) => (v >= 90 ? 'critical' : v >= 80 ? 'warning' : '');
  const tile = (id, v, extra) => {
    const t = document.getElementById(id);
    t.querySelector('.tile-value').textContent = v === null ? '—' : `${num(v, 0)} %${extra || ''}`;
    setMeter(t.querySelector('.meter'), (v || 0) / 100, level(v || 0));
  };
  tile('tile-cpu', cpu);
  tile('tile-mem', mem, memTotal ? ` de ${num(memTotal / 1024 ** 3, 1)} Go` : '');
  tile('tile-disk', disk);

  const [cpuS, memS, top] = await Promise.all([
    promRange(`100 - avg(rate(node_cpu_seconds_total{mode="idle"}[${W}])) * 100`),
    promRange('(1 - node_memory_MemAvailable_bytes / node_memory_MemTotal_bytes) * 100'),
    prom(`topk(8, 100 * sum by (name) (rate(container_cpu_usage_seconds_total{name!=""}[${r.seconds}s])))`),
  ]);
  lineChart($('#chart-vm'), {
    title: 'CPU et mémoire de la VM', sub: 'En % de la capacité',
    series: [
      { name: 'CPU', color: '--series-1', points: cpuS[0] ? cpuS[0].points : [] },
      { name: 'Mémoire', color: '--series-2', points: memS[0] ? memS[0].points : [] },
    ],
    fmt: (v) => `${num(v, 1)} %`, fixedMax: 100,
  });
  barChart($('#chart-containers'), {
    title: 'Conteneurs les plus gourmands en CPU',
    sub: 'Moyenne sur la période, en % d\'un cœur',
    valueLabel: 'CPU moyen',
    items: top.map((s) => ({ label: s.metric.name, value: Number(s.value[1]) })).sort((a, b) => b.value - a.value),
    fmt: (v) => `${num(v, v < 10 ? 1 : 0)} %`,
  });
}

const SEVERITY_ORDER = { critical: 0, warning: 1 };

async function loadAlerts() {
  const alerts = await getJSON('/api/alerts');
  alerts.sort((a, b) => (SEVERITY_ORDER[a.labels.severity] ?? 2) - (SEVERITY_ORDER[b.labels.severity] ?? 2)
    || a.startsAt.localeCompare(b.startsAt));
  const card = $('#alerts-list');
  cardHead(card, 'Alertes actives', `${alerts.length} en cours`);
  if (!alerts.length) {
    const ok = htmlEl('div', 'all-clear', null, card);
    badge(ok, 'good', 'Aucune alerte active : tout fonctionne normalement.');
  }
  for (const a of alerts) {
    const item = htmlEl('div', 'alert-item', null, card);
    const sev = a.labels.severity === 'critical' ? 'critical' : 'warning';
    htmlEl('span', `dot ${sev}`, STATUS[sev].icon, item).setAttribute('aria-label', sev === 'critical' ? 'critique' : 'avertissement');
    const text = htmlEl('div', null, null, item);
    htmlEl('div', 'alert-name', a.labels.alertname, text);
    htmlEl('div', 'alert-summary', a.annotations.summary || a.annotations.description || '', text);
    const since = (Date.now() - Date.parse(a.startsAt)) / 60000;
    htmlEl('span', 'alert-since', `depuis ${duration(since)}`, item);
  }
  const history = await promRange('count(ALERTS{alertstate="firing"}) or vector(0)');
  lineChart($('#chart-alerts'), {
    title: 'Alertes déclenchées dans le temps', sub: 'Nombre d\'alertes en cours (Prometheus)',
    series: [{ name: 'Alertes', color: '--series-1', points: history[0] ? history[0].points : [] }],
    fmt: (v) => `${num(v, 0)}`, stepped: true, yMax: 2,
  });
  setTile('tile-alerts', String(alerts.length),
    alerts.length === 0 ? 'good' : alerts.some((a) => a.labels.severity === 'critical') ? 'critical' : 'warning',
    alerts.length === 0 ? 'Aucune' : `dont ${alerts.filter((a) => a.labels.severity === 'critical').length} critique(s)`);
  return alerts;
}

async function loadChaos() {
  const banner = $('#chaos-banner');
  const parts = [];
  try {
    const chaos = await getJSON('/api/chaos');
    if (chaos.actif) parts.push(`demo-flask en mode panne : ${num(chaos.taux * 100, 0)} % d'échecs, encore ${duration(chaos.secondes_restantes / 60)}`);
  } catch (e) { /* demo-flask injoignable : la disponibilité le montre déjà */ }
  try {
    const proxies = await getJSON('/api/toxiproxy');
    for (const p of Object.values(proxies)) {
      if (!p.enabled) parts.push(`proxy ${p.name} coupé`);
      for (const t of p.toxics || []) parts.push(`toxique ${t.type} sur ${p.name}`);
    }
  } catch (e) { /* Toxiproxy injoignable */ }
  banner.replaceChildren();
  banner.hidden = parts.length === 0;
  if (parts.length) {
    htmlEl('span', 'status-icon serious', '!', banner).setAttribute('aria-hidden', 'true');
    const text = htmlEl('div', null, null, banner);
    htmlEl('strong', null, 'Test de panne en cours. ', text);
    text.append(parts.join(' · ') + '. Arrêt : toxi reset, ou curl -X POST "http://localhost:5000/chaos?minutes=0" dans la VM.');
  }
  return parts.length > 0;
}

function setGlobalStatus({ alerts, probes, slo, chaos }) {
  let level = 'good';
  let label = 'Tous les services sont opérationnels';
  const critical = alerts.filter((a) => a.labels.severity === 'critical').length;
  if (probes.down > 0 || critical > 0) {
    level = 'critical';
    label = probes.down > 0 ? `Incident : ${probes.down} conteneur(s) injoignable(s)` : `Incident : ${critical} alerte(s) critique(s)`;
  } else if (slo.restant !== null && slo.restant <= 0) {
    level = 'warning';
    label = 'Budget d\'erreur épuisé';
  } else if (alerts.length > 0) {
    level = 'warning';
    label = `${alerts.length} alerte(s) à surveiller`;
  } else if (slo.burn1h > 1 && slo.burn5m > 1) {
    // Même logique que l'alerte SLOBudgetBrule : les deux fenêtres doivent brûler
    level = 'warning';
    label = 'Budget d\'erreur consommé trop vite';
  }
  if (chaos && level === 'good') { level = 'serious'; label = 'Test de panne en cours'; }
  const pill = $('#global-status');
  pill.className = `status-pill ${level}`;
  const icon = pill.querySelector('.status-icon');
  icon.className = `status-icon ${level}`;
  icon.textContent = STATUS[level].icon;
  pill.querySelector('.status-text').textContent = label;
}

// --- Actualisation -------------------------------------------------------------------
let refreshing = false;

async function refresh() {
  if (refreshing) return;
  refreshing = true;
  document.body.classList.add('loading'); // les graphiques gardent leur rendu, en transparence
  const safe = (p, card, title) => p.catch((e) => { if (card) showError(card, title, e); return null; });
  const [alerts, slo, probes, chaos] = await Promise.all([
    safe(loadAlerts(), $('#alerts-list'), 'Alertes actives'),
    safe(loadSlo(), $('#chart-budget'), 'Budget d\'erreur restant'),
    safe(loadAvailability(), $('#availability'), 'Services et conteneurs'),
    safe(loadChaos(), null),
    safe(loadGolden(), $('#chart-traffic'), 'Trafic'),
    safe(loadInfra(), $('#chart-vm'), 'CPU et mémoire de la VM'),
  ]);
  setGlobalStatus({
    alerts: alerts || [],
    probes: probes || { down: 0 },
    slo: slo || { burn1h: null, burn5m: null, restant: null },
    chaos: !!chaos,
  });
  $('#last-refresh').textContent = `Mis à jour à ${new Date().toLocaleTimeString('fr-FR')}`;
  document.body.classList.remove('loading');
  refreshing = false;
}

function selectRange(key) {
  rangeKey = key;
  localStorage.setItem('sre-range', key);
  document.querySelectorAll('[data-range]').forEach((b) => b.setAttribute('aria-checked', String(b.dataset.range === key)));
  refresh();
}

function redrawAll() { for (const draw of drawn.values()) draw(); }

document.querySelectorAll('[data-range]').forEach((b) => b.addEventListener('click', () => selectRange(b.dataset.range)));
let resizeTimer;
window.addEventListener('resize', () => { clearTimeout(resizeTimer); resizeTimer = setTimeout(redrawAll, 150); });
setHostLinks();
selectRange(rangeKey);
setInterval(refresh, REFRESH_MS);
