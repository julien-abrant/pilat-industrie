/* Tableau de bord SRE de SRV-PILAT.
 *
 * Le SLO vient des règles apps/prometheus/rules/slo-temps-reel.yml (séries slo_tr:*),
 * recalculées toutes les 15 s, et non de slo-infra.yml (budget et SLI 30 j toutes les
 * 5 min, gardé pour les alertes et Grafana). Points de fiabilité :
 *   - la fraîcheur des données, affichée et prise en compte dans l'état général ;
 *   - les chiffres d'une section viennent d'une seule requête (même évaluation des règles),
 *     et l'heure de référence est celle de Prometheus, pas celle du poste.
 *
 * Quatre onglets : Vue d'ensemble (actualisée toutes les 15 s), Alertes (Alertmanager et
 * règles Prometheus interrogés toutes les 2 s, voir pollAlertes), Matériel (serveur hôte et
 * conteneurs toutes les 15 s, tendances et prévisions de saturation toutes les 5 min, voir
 * loadMateriel) et Tickets GLPI (toutes les 30 s, voir pollTickets).
 *
 * Interroge le serveur (server.py), qui relaie en lecture seule Prometheus,
 * Alertmanager, Loki, demo-flask, Toxiproxy et GLPI. Graphiques en SVG, sans bibliothèque.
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
const REFRESH_MS = 15000; // = intervalle du groupe slo-temps-reel
const SLO_TARGET = 0.999; // doit suivre slo_tr:objectif (apps/prometheus/rules/slo-temps-reel.yml)
const BURN_ALERT = 14.4;
// Seuil de latence : une sonde réussie mais plus lente compte comme un échec (conteneur en
// défaut). Lu dans slo_tr:latence_seuil:secondes à chaque actualisation ; 1 s par défaut.
let latenceSeuil = 1;
// Âge de la dernière évaluation des règles au-delà duquel les chiffres sont signalés en retard
// (deux évaluations manquées), puis perdus (plus de mesure du tout)
const RETARD_S = 45;
const PERDU_S = 120;

// Heure de Prometheus : écart avec l'horloge du poste, mesuré à chaque actualisation
let ecartHorloge = 0;
const maintenant = () => Date.now() / 1000 + ecartHorloge;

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
  const end = Math.floor(maintenant());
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

// Toutes les séries d'une famille en une requête : un instantané cohérent (même évaluation).
// Renvoie { nom: valeur } ou, avec cle, { nom: { valeur de cle: valeur } }.
async function instantane(regex, cle) {
  const res = await prom(`{__name__=~"${regex}"}`);
  const out = {};
  for (const s of res) {
    const v = s.value[1] === 'NaN' ? null : Number(s.value[1]);
    const nom = s.metric.__name__;
    if (cle) (out[nom] ||= {})[s.metric[cle]] = v;
    else out[nom] = v;
  }
  return out;
}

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
    const t1 = Math.floor(maintenant());
    const t0 = t1 - r.seconds;
    let maxV = cfg.yMax || 0;
    for (const s of series) for (const [, v] of s.points) if (v !== null && v > maxV) maxV = v;
    if (cfg.threshold) maxV = Math.max(maxV, cfg.threshold.value * 1.2);
    let minV = 0;
    for (const s of series) for (const [, v] of s.points) if (v !== null && v < minV) minV = v;
    const top = cfg.fixedMax || niceMax(maxV);
    // yMin : bas d'axe imposé (SLI en %, lisible seulement près de 100)
    const bottom = cfg.yMin !== undefined ? cfg.yMin : minV < 0 ? -niceMax(-minV) : 0;
    const x = (t) => m.l + ((t - t0) / (t1 - t0)) * (W - m.l - m.r);
    const y = (v) => m.t + (1 - (v - bottom) / (top - bottom)) * (H - m.t - m.b);

    // Grille et axe Y
    const ticks = cfg.ticks || 4;
    for (let i = 0; i <= ticks; i++) {
      const v = bottom + ((top - bottom) * i) / ticks;
      svgEl('line', { x1: m.l, x2: W - m.r, y1: y(v), y2: y(v), class: v === 0 ? 'baseline' : 'gridline' }, svg);
      svgEl('text', { x: m.l - 6, y: y(v) + 4, 'text-anchor': 'end' }, svg).textContent = (cfg.axisFmt || axisNum)(v);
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

function setMeter(meter, ratio, level) {
  const fill = meter.querySelector('.meter-fill');
  fill.style.width = `${Math.max(0, Math.min(1, ratio)) * 100}%`;
  fill.className = `meter-fill ${level || ''}`;
  meter.setAttribute('aria-valuenow', Math.round(Math.max(0, Math.min(1, ratio)) * 100));
}

function setTile(id, value, level, subText) {
  const tile = document.getElementById(id);
  tile.querySelector('.tile-value').textContent = value;
  const sub = tile.querySelector('.tile-sub');
  sub.replaceChildren();
  if (level) badge(sub, level, subText); else sub.textContent = subText;
}

const seuilTexte = () => (latenceSeuil >= 1 ? `${num(latenceSeuil, latenceSeuil % 1 ? 1 : 0)} s` : `${num(latenceSeuil * 1000, 0)} ms`);

// « 2 injoignables et 1 trop lent » : défaut = injoignables (sonde ou collecte en échec) + lents
function defautTexte(defaut, lents) {
  const inj = defaut - lents;
  const parts = [];
  if (inj > 0) parts.push(`${num(inj, 0)} injoignable${inj > 1 ? 's' : ''}`);
  if (lents > 0) parts.push(`${num(lents, 0)} trop lent${lents > 1 ? 's' : ''}`);
  return parts.join(' et ') || `${num(defaut, 0)} en défaut`;
}

function burnLevel(b) {
  if (b === null) return ['nodata', 'Pas de données'];
  if (b >= BURN_ALERT) return ['critical', 'Seuil d\'alerte dépassé'];
  if (b > 1) return ['warning', 'Plus vite que prévu'];
  return ['good', 'Rythme soutenable'];
}

// --- SLO global de l'infrastructure : en défaut dès qu'un conteneur ne répond pas ---------
// Règles : apps/prometheus/rules/slo-temps-reel.yml, toutes les 15 s. Une seule requête : tous
// les chiffres de la section viennent de la même évaluation des règles.
async function loadInfraSlo() {
  const v = await instantane('slo_tr:(infra_.+|budget_total:minutes|latence_seuil:secondes)');
  const val = (nom) => (v[nom] === undefined ? null : v[nom]);
  if (val('slo_tr:latence_seuil:secondes')) latenceSeuil = val('slo_tr:latence_seuil:secondes');
  const lents = val('slo_tr:infra_conteneurs:lents') || 0;
  const restant = val('slo_tr:infra_budget_restant:minutes');
  const total = val('slo_tr:budget_total:minutes');
  const sli30 = val('slo_tr:infra_sli:ratio_30d');
  const sli1h = val('slo_tr:infra_sli:ratio_1h');
  const burn1h = val('slo_tr:infra_burn_rate:1h');
  const burn5m = val('slo_tr:infra_burn_rate:5m');
  const suivis = val('slo_tr:infra_conteneurs:suivis');
  const injoignables = val('slo_tr:infra_conteneurs:injoignables');
  const mesure30 = val('slo_tr:infra_mesure_30j:minutes');

  // Chiffre principal : budget restant de toute l'infrastructure
  const budgetTotal = total || 43.2;
  const enDefaut = injoignables !== null && injoignables > 0;
  $('#budget-card').classList.toggle('defaut', enDefaut);
  $('#budget-value').textContent = restant === null ? '—' : num(restant, 1);
  $('#budget-of').textContent = `min sur ${num(budgetTotal, 1)}`;
  const ratio = restant === null ? 0 : restant / budgetTotal;
  setMeter($('#budget-meter'), ratio, ratio <= 0 ? 'critical' : ratio < 0.25 ? 'warning' : '');
  const note = $('#budget-note');
  note.replaceChildren();
  if (restant === null) {
    note.textContent = 'Pas de données de SLO temps réel : les règles slo-temps-reel.yml sont-elles chargées dans Prometheus ?';
  } else if (restant <= 0) {
    badge(note, 'critical', 'Budget épuisé : le SLO de l\'infrastructure n\'est plus tenu sur 30 jours. Priorité à la fiabilité.');
  } else if (enDefaut) {
    badge(note, 'critical', `Infrastructure en défaut : chaque minute coûte une minute de budget.`);
    if (burn1h !== null && burn1h > 1) {
      note.append(' Au rythme de la dernière heure, épuisé dans ');
      htmlEl('strong', null, duration(restant / (burn1h * (1 - SLO_TARGET))), note);
      note.append('.');
    }
  } else if (burn1h !== null && burn1h > 1) {
    // Défaut dans l'heure, mais terminé : projeter le rythme d'une heure n'aurait plus de sens
    note.append(`${num(Math.max(0, ratio * 100), 0)} % du budget restant. Un défaut a entamé le budget dans la dernière heure ; `);
    htmlEl('strong', null, 'tous les conteneurs répondent de nouveau', note);
    note.append('.');
  } else {
    note.append(`${num(Math.max(0, ratio * 100), 0)} % du budget restant. Au rythme de la dernière heure, `);
    htmlEl('strong', null, 'il tient sur 30 jours', note);
    note.append('.');
  }
  // Historique de moins de 30 jours (règles récentes) : le dire, le SLI 30 j porte sur moins
  if (restant !== null && mesure30 !== null && mesure30 < 43200 - 60) {
    note.append(` Mesuré depuis ${duration(mesure30)} seulement : le SLI « 30 jours » porte sur cette durée.`);
  }

  setTile('tile-up', suivis === null ? '—' : `${num(suivis - (injoignables || 0), 0)} / ${num(suivis, 0)}`,
    suivis === null ? 'nodata' : enDefaut ? 'critical' : 'good',
    suivis === null ? 'Pas de données' : enDefaut ? `${defautTexte(injoignables, lents)} : infra en défaut`
      : `Tous répondent en moins de ${seuilTexte()}`);
  // SLI 1 h : sous 99,9 %, l'heure a brûlé le budget plus vite que prévu ; minutes de défaut de l'heure
  const defaut1h = sli1h === null ? null : Math.max(0, (1 - sli1h) * 60);
  setTile('tile-sli1h', sli1h === null ? '—' : `${num(sli1h * 100, 3)} %`,
    sli1h === null ? 'nodata' : burn1h !== null && burn1h >= BURN_ALERT ? 'critical' : sli1h >= SLO_TARGET ? 'good' : 'warning',
    sli1h === null ? 'Pas de données' : defaut1h < 0.01 ? 'Aucun défaut dans l\'heure'
      : `${num(defaut1h, defaut1h < 10 ? 2 : 1)} min de défaut dans l'heure`);
  setTile('tile-sli', sli30 === null ? '—' : `${num(sli30 * 100, 3)} %`,
    sli30 === null ? 'nodata' : sli30 >= SLO_TARGET ? 'good' : 'critical',
    sli30 === null ? 'Pas de données' : sli30 >= SLO_TARGET ? 'Objectif 99,9 % tenu' : 'Sous l\'objectif de 99,9 %');
  const [l1, t1] = burnLevel(burn1h);
  setTile('tile-burn1h', burn1h === null ? '—' : `× ${num(burn1h, burn1h < 10 ? 2 : 0)}`, l1, t1);
  const [l5, t5] = burnLevel(burn5m);
  setTile('tile-burn5m', burn5m === null ? '—' : `× ${num(burn5m, burn5m < 10 ? 2 : 0)}`, l5, t5);

  // Courbes : pire valeur de chaque pas (max du burn rate, min du SLI), pour qu'un pic plus
  // court que le pas du graphique (30 min sur 7 jours) reste visible
  const pas = `${RANGES[rangeKey].step}s`;
  // Latence des sondes réussies (une sonde en échec attend le délai de 5 s : elle est déjà
  // comptée injoignable, sa durée n'est pas une latence)
  const sondeOk = `(probe_duration_seconds{${SONDES}} and on (instance, job) probe_success{${SONDES}} == 1)`;
  const [budgetSeries, burnSeries, sliSeries, downSeries, latSeries] = await Promise.all([
    promRange('slo_tr:infra_budget_restant:minutes'),
    Promise.all([promRange(`max_over_time(slo_tr:infra_burn_rate:5m[${pas}])`), promRange(`max_over_time(slo_tr:infra_burn_rate:1h[${pas}])`)]),
    promRange(`min_over_time(slo_tr:infra_sli:ratio_1h[${pas}]) * 100`),
    promRange(`count((${dispoExpr(`${Math.max(60, RANGES[rangeKey].step)}s`)}) < 1) or vector(0)`),
    Promise.all([
      promRange(`max(max_over_time(${sondeOk}[${pas}:15s])) * 1000`),
      promRange(`quantile(0.5, avg_over_time(${sondeOk}[${pas}:15s])) * 1000`),
    ]),
  ]);
  const sliPoints = sliSeries[0] ? sliSeries[0].points : [];
  const sliMin = Math.min(100, ...sliPoints.filter((p) => p[1] !== null).map((p) => p[1]));
  const sliBas = sliMin >= 99.5 ? 99.5 : sliMin >= 99 ? 99 : sliMin >= 95 ? 95 : sliMin >= 90 ? 90 : 0;
  lineChart($('#chart-sli'), {
    title: 'SLI sur 1 h',
    sub: `Part de la dernière heure où les 20 conteneurs répondaient en moins de ${seuilTexte()} · sous 99,9 %, le budget fond plus vite que prévu`,
    series: [{ name: 'SLI 1 h', color: '--series-1', points: sliPoints }],
    fmt: (x) => `${num(x, 3)} %`,
    fixedMax: 100, yMin: sliBas, ticks: sliBas > 0 ? 5 : 4,
    axisFmt: (x) => num(x, sliBas >= 99 ? 1 : 0),
    threshold: { value: SLO_TARGET * 100, label: 'objectif 99,9 %' },
  });
  lineChart($('#chart-budget'), {
    title: 'Budget d\'erreur restant',
    sub: 'Minutes de défaut encore permises sur 30 jours · chaque incident y laisse une marche',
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
  lineChart($('#chart-down'), {
    title: 'Conteneurs en défaut',
    sub: `Nombre de conteneurs qui ont manqué au moins une sonde, ou répondu en plus de ${seuilTexte()} · au-dessus de 0, l'infra est en défaut`,
    series: [{ name: 'En défaut', color: '--series-1', points: downSeries[0] ? downSeries[0].points : [] }],
    fmt: (v) => num(v, 0),
    stepped: true, yMax: 2,
  });
  const ms = (v) => (v >= 1000 ? `${num(v / 1000, 2)} s` : `${num(v, v < 10 ? 1 : 0)} ms`);
  lineChart($('#chart-latence'), {
    title: 'Latence des sondes',
    sub: `Durée des sondes réussies : la plus lente et la médiane · au-dessus de ${seuilTexte()}, le conteneur est en défaut comme s'il ne répondait pas`,
    series: [
      { name: 'la plus lente', color: '--series-1', points: latSeries[0][0] ? latSeries[0][0].points : [] },
      { name: 'médiane', color: '--series-2', points: latSeries[1][0] ? latSeries[1][0].points : [] },
    ],
    fmt: ms,
    threshold: { value: latenceSeuil * 1000, label: `seuil ${seuilTexte()} : au-delà, en défaut` },
  });

  return { restant, burn1h, burn5m, injoignables: injoignables || 0, lents };
}

// --- SLO par catégorie : mêmes catégories que le portail, conteneurs et logs ----------------
// Règles : apps/prometheus/rules/slo-temps-reel.yml. Une catégorie est en défaut dès qu'un seul de
// ses conteneurs ne répond pas à temps. Les conteneurs n'ont pas de SLO propre : seulement leur état.
// Disponibilité d'un conteneur : sonde HTTP ou TCP réussie en moins de latenceSeuil, sinon
// collecte Prometheus (up). Mêmes définitions que les règles. fenetre = null : valeur instantanée.
const SONDES = 'job=~"blackbox-http|blackbox-tcp"';
function dispoExpr(fenetre) {
  const sonde = `(probe_success{${SONDES}} * (probe_duration_seconds{${SONDES}} <= bool ${latenceSeuil}))`;
  return `max by (conteneur) (label_replace(${fenetre ? `avg_over_time(${sonde}[${fenetre}:15s])` : sonde}, "conteneur", "$1", "instance", "(?:https?://)?([^:/]+).*"))`
    + ` or max by (conteneur) (label_replace(label_replace(${fenetre ? `avg_over_time(up{job=~"node|cadvisor|nginx|otel-collector|alloy|blackbox-exporter"}[${fenetre}])` : 'up{job=~"node|cadvisor|nginx|otel-collector|alloy|blackbox-exporter"}'}, "conteneur", "$1", "job", "(.*)"), "conteneur", "$1-exporter", "job", "(node|nginx)"))`;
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
// Ordre du portail
const CATEGORIES = ['Applications', 'Supervision', 'Collecte', 'Stockage', 'Outils IT', 'Tests', 'Autres'];
const categoriesOuvertes = new Set(JSON.parse(localStorage.getItem('sre-categories') || '[]'));

function octets(v) {
  if (v >= 1024 ** 3) return `${num(v / 1024 ** 3, 1)} Go`;
  return `${num(v / 1024 ** 2, 0)} Mo`;
}

const niveauDispo = (v) => (v === null || v === undefined ? '' : v >= 0.999 ? 'good' : v >= 0.9 ? 'warning' : 'critical');

// Frise de 48 cases sur la période : points [[t, v]] -> cases colorées avec infobulle
function frise(parent, points, label, t0, duree) {
  const strip = htmlEl('div', 'strip', null, parent);
  strip.setAttribute('role', 'img');
  strip.setAttribute('aria-label', label);
  for (let i = 0; i < 48; i++) {
    const a = t0 + (i * duree) / 48;
    const e = a + duree / 48;
    const vals = points.filter(([t, v]) => t > a && t <= e && v !== null).map(([, v]) => v);
    const v = vals.length ? vals.reduce((s, x) => s + x, 0) / vals.length : null;
    const cell = htmlEl('span', `cell ${niveauDispo(v)}`, null, strip);
    cell.addEventListener('pointermove', (ev) => showTooltip(ev.clientX, ev.clientY,
      `${timeLabel(a, true)} → ${timeLabel(e, false)}`,
      [{ value: v === null ? 'pas de données' : `${num(v * 100, 1)} %`, name: v === null ? '' : 'disponible' }]));
    cell.addEventListener('pointerleave', hideTooltip);
  }
}

async function loadCategories() {
  const r = RANGES[rangeKey];
  const pas = Math.max(60, r.step);
  const parCle = (res, cle) => Object.fromEntries(res.map((s) => [s.metric[cle], Number(s.value[1])]));
  // État des conteneurs et chiffres des catégories : règles slo-temps-reel.yml, toutes les 15 s
  const [etat, lentRes, latNow, cats_tr, periode, histo, latence, cpu, mem] = await Promise.all([
    prom('slo_tr:conteneur:up'),
    prom('slo_tr:conteneur:lent'),
    prom(`max by (conteneur) (label_replace(probe_duration_seconds{${SONDES}}, "conteneur", "$1", "instance", "(?:https?://)?([^:/]+).*"))`),
    instantane('slo_tr:categorie_.+', 'categorie'),
    prom(dispoExpr(`${r.seconds}s`)),
    promRange(dispoExpr(`${pas}s`), pas),
    prom(`max by (conteneur) (label_replace(avg_over_time(probe_duration_seconds{job=~"blackbox-http|blackbox-tcp"}[${r.window}]), "conteneur", "$1", "instance", "(?:https?://)?([^:/]+).*"))`),
    prom(`sum by (name) (rate(container_cpu_usage_seconds_total{name!=""}[${r.seconds}s])) * 100`),
    prom('sum by (name) (container_memory_working_set_bytes{name!=""})'),
  ]);
  const upMap = parCle(etat, 'conteneur');
  const catDe = Object.fromEntries(etat.map((s) => [s.metric.conteneur, s.metric.categorie || 'Autres']));
  const perMap = parCle(periode, 'conteneur');
  const histMap = Object.fromEntries(histo.map((s) => [s.metric.conteneur, s.points]));
  const sliMap = cats_tr['slo_tr:categorie_sli:ratio_30d'] || {};
  const sli1hMap = cats_tr['slo_tr:categorie_sli:ratio_1h'] || {};
  const resMap = cats_tr['slo_tr:categorie_budget_restant:minutes'] || {};
  const burnMap = cats_tr['slo_tr:categorie_burn_rate:1h'] || {};
  const latMap = parCle(latence, 'conteneur');
  const lentMap = parCle(lentRes, 'conteneur');
  const latNowMap = parCle(latNow, 'conteneur');
  const lentsCat = cats_tr['slo_tr:categorie_conteneurs:lents'] || {};
  const cpuMap = parCle(cpu, 'name'); const memMap = parCle(mem, 'name');
  const budgetTotal = (1 - SLO_TARGET) * 43200;

  // Conteneurs par catégorie
  const parCat = {};
  for (const c of Object.keys(upMap)) (parCat[catDe[c]] ||= []).push(c);
  const cats = CATEGORIES.filter((k) => parCat[k]).concat(Object.keys(parCat).filter((k) => !CATEGORIES.includes(k)));
  const enDefaut = cats.filter((k) => parCat[k].some((c) => upMap[c] !== 1));
  const sousObjectif = cats.filter((k) => resMap[k] != null && resMap[k] <= 0);
  // En défaut d'abord, puis l'ordre du portail
  cats.sort((a, b) => (enDefaut.includes(b) - enDefaut.includes(a)) || (CATEGORIES.indexOf(a) - CATEGORIES.indexOf(b)));

  const t1 = Math.floor(maintenant());
  const t0 = t1 - r.seconds;
  // Disponibilité d'une catégorie à chaque pas : celle de son conteneur le moins disponible
  const histoCat = (liste) => {
    const parT = new Map();
    for (const c of liste) {
      for (const [t, v] of histMap[c] || []) {
        if (v === null) continue;
        parT.set(t, Math.min(parT.has(t) ? parT.get(t) : 1, v));
      }
    }
    return [...parT.entries()].sort((a, b) => a[0] - b[0]);
  };
  const pct = (v, d) => (v === undefined || v === null ? '—' : `${num(v * 100, d)} %`);

  const card = $('#categories');
  card.replaceChildren();
  const resume = htmlEl('div', 'avail-summary', null, card);
  const nbDown = Object.values(upMap).filter((v) => v !== 1).length;
  badge(resume, enDefaut.length ? 'critical' : 'good', enDefaut.length
    ? `${enDefaut.length} catégorie(s) en défaut sur ${cats.length}` : `${cats.length} catégories opérationnelles`);
  badge(resume, sousObjectif.length ? 'warning' : 'good', sousObjectif.length
    ? `${sousObjectif.length} sous l'objectif de 30 jours` : 'Toutes tiennent leur SLO de 30 jours');
  htmlEl('span', 'muted', `${Object.keys(upMap).length - nbDown} / ${Object.keys(upMap).length} conteneurs UP · cliquez sur une catégorie pour voir ses conteneurs`, resume);

  const head = htmlEl('div', 'cat-row head', null, card);
  ['Catégorie', 'Dispo. période', 'SLI 1 h', 'SLI 30 j', 'Budget', 'Burn 1 h', 'Historique de la période']
    .forEach((t, i) => htmlEl('span', i > 0 && i < 6 ? `num col-${i}` : null, t, head));

  for (const k of cats) {
    const liste = parCat[k].sort((a, b) => ((upMap[a] === 1) - (upMap[b] === 1)) || (NOMS[a] || a).localeCompare(NOMS[b] || b));
    const defaut = enDefaut.includes(k);
    const det = htmlEl('details', `cat${defaut ? ' defaut' : ''}`, null, card);
    det.open = categoriesOuvertes.has(k);
    det.addEventListener('toggle', () => {
      if (det.open) categoriesOuvertes.add(k); else categoriesOuvertes.delete(k);
      localStorage.setItem('sre-categories', JSON.stringify([...categoriesOuvertes]));
    });
    const sum = htmlEl('summary', 'cat-row', null, det);
    const nom = htmlEl('div', 'avail-cell-name', null, sum);
    badge(nom, defaut ? 'critical' : 'good', k).classList.add('avail-name');
    const up = liste.filter((c) => upMap[c] === 1).length;
    const nbLents = lentsCat[k] || 0;
    htmlEl('div', 'avail-url', `${up} / ${liste.length} conteneurs UP${defaut ? ' · en défaut' : ''}`
      + `${nbLents > 0 ? ` · ${num(nbLents, 0)} trop lent${nbLents > 1 ? 's' : ''}` : ''}`, nom);

    const hc = histoCat(liste);
    const dispoPer = hc.length ? hc.reduce((s, [, v]) => s + v, 0) / hc.length : null;
    htmlEl('span', 'num col-1', pct(dispoPer, 2), sum);
    const s1h = sli1hMap[k];
    const sli1 = htmlEl('span', 'num col-2', pct(s1h, 2), sum);
    if (s1h != null && s1h < SLO_TARGET) sli1.classList.add('below');
    const sli = htmlEl('span', 'num col-3', pct(sliMap[k], 3), sum);
    if (sliMap[k] != null && sliMap[k] < SLO_TARGET) sli.classList.add('below');

    const b = htmlEl('div', 'num col-4 budget-cell', null, sum);
    const res = resMap[k];
    htmlEl('span', null, res == null ? '—' : `${num(res, 1)} min`, b);
    const meter = htmlEl('div', 'meter small', null, b);
    const fill = htmlEl('div', 'meter-fill', null, meter);
    const ratio = res == null ? 0 : Math.max(0, Math.min(1, res / budgetTotal));
    fill.style.width = `${ratio * 100}%`;
    if (res != null && res <= 0) fill.classList.add('critical');
    else if (ratio < 0.25) fill.classList.add('warning');

    const bu = burnMap[k];
    const burnCell = htmlEl('span', 'num col-5', bu == null ? '—' : `× ${num(bu, bu < 10 ? 1 : 0)}`, sum);
    if (bu != null && bu >= BURN_ALERT) burnCell.classList.add('below');
    frise(sum, hc, `Historique de disponibilité de la catégorie ${k}`, t0, r.seconds);

    // Conteneurs de la catégorie (sans SLO propre)
    const corps = htmlEl('div', 'cat-body', null, det);
    const h2 = htmlEl('div', 'ct-row head', null, corps);
    ['Conteneur', 'Dispo. période', 'Latence', 'CPU', 'Mémoire', 'Historique', '']
      .forEach((t, i) => htmlEl('span', i > 0 && i < 5 ? `num col-${i}` : null, t, h2));
    for (const c of liste) {
      const ok = upMap[c] === 1;
      const row = htmlEl('div', 'ct-row', null, corps);
      const n = htmlEl('div', 'avail-cell-name', null, row);
      badge(n, ok ? 'good' : 'critical', NOMS[c] || c).classList.add('avail-name');
      // Sonde réussie mais trop lente : en défaut, et le dire (sinon « répond » prête à confusion)
      const lent = lentMap[c] === 1;
      htmlEl('div', 'avail-url', lent
        ? `${c} · trop lent : ${num(latNowMap[c], 2)} s, seuil ${seuilTexte()}`
        : `${c} · ${SOURCE(c)}`, n);
      htmlEl('span', 'num col-1', pct(perMap[c], 2), row);
      const lat = htmlEl('span', 'num col-2', latMap[c] === undefined ? '—'
        : latMap[c] >= 1 ? `${num(latMap[c], 2)} s` : `${num(latMap[c] * 1000, 0)} ms`, row);
      if (latMap[c] > latenceSeuil) lat.classList.add('below');
      htmlEl('span', 'num col-3', cpuMap[c] === undefined ? '—' : `${num(cpuMap[c], cpuMap[c] < 10 ? 1 : 0)} %`, row);
      htmlEl('span', 'num col-4', memMap[c] === undefined ? '—' : octets(memMap[c]), row);
      frise(row, histMap[c] || [], `Historique de disponibilité de ${NOMS[c] || c}`, t0, r.seconds);
      const btn = htmlEl('button', 'logs-btn', 'Logs', row);
      btn.type = 'button';
      btn.setAttribute('aria-label', `Voir les logs de ${NOMS[c] || c}`);
      btn.addEventListener('click', () => ouvrirLogs(c));
    }
  }
  return { down: nbDown, categoriesEnDefaut: enDefaut.length, sousObjectif: sousObjectif.length };
}

// --- Logs d'un conteneur (Loki, via /api/logs) ---------------------------------------------
let logsConteneur = null;

function ouvrirLogs(c) {
  logsConteneur = c;
  const dlg = $('#logs-dialog');
  $('#logs-title').textContent = `Logs de ${NOMS[c] || c}`;
  $('#logs-sub').textContent = `conteneur ${c} · Loki, collecte par Alloy`;
  const g = $('#logs-grafana');
  g.href = `${location.protocol}//${location.hostname}:3000/d/sre-slo-categories?var-conteneur=${encodeURIComponent(c)}`;
  if (!dlg.open) dlg.showModal();
  chargerLogs();
}

async function chargerLogs() {
  if (!logsConteneur) return;
  const liste = $('#logs-list');
  const etat = $('#logs-state');
  etat.textContent = 'Chargement…';
  const params = new URLSearchParams({
    conteneur: logsConteneur,
    secondes: $('#logs-periode').value,
    limite: $('#logs-limite').value,
  });
  const filtre = $('#logs-filtre').value.trim();
  if (filtre) params.set('filtre', filtre);
  try {
    const data = await getJSON(`/api/logs?${params}`);
    liste.replaceChildren();
    for (const l of data.lignes) {
      const niv = /^(error|critical|fatal)$/.test(l.niveau) ? 'error' : l.niveau === 'warn' ? 'warn' : '';
      const li = htmlEl('li', `log-line ${niv}`, null, liste);
      htmlEl('time', 'log-ts', new Date(l.ts * 1000).toLocaleString('fr-FR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' }), li);
      htmlEl('span', `log-flux ${l.flux}`, l.flux || '—', li);
      htmlEl('span', 'log-text', l.ligne, li);
    }
    etat.textContent = data.lignes.length
      ? `${data.lignes.length} ligne(s), les plus récentes en haut · requête ${data.requete}`
      : `Aucune ligne sur la période · requête ${data.requete}`;
  } catch (e) {
    liste.replaceChildren();
    etat.textContent = `Logs indisponibles : ${e.message}`;
  }
}

function initLogs() {
  const dlg = $('#logs-dialog');
  $('#logs-close').addEventListener('click', () => dlg.close());
  $('#logs-periode').addEventListener('change', chargerLogs);
  $('#logs-limite').addEventListener('change', chargerLogs);
  $('#logs-form').addEventListener('submit', (ev) => { ev.preventDefault(); chargerLogs(); });
  dlg.addEventListener('click', (ev) => { if (ev.target === dlg) dlg.close(); }); // clic hors du cadre
  dlg.addEventListener('close', () => { logsConteneur = null; });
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

// --- Onglet Alertes : Alertmanager et règles Prometheus toutes les 2 s ----------------------
// Indépendant de l'actualisation à 15 s : trois petites réponses JSON, sans calcul côté
// Prometheus. Les alertes « en attente » viennent des règles (/api/v1/rules) : Prometheus les
// connaît dès la première évaluation où la condition est vraie, avant la fin de leur durée for
// et avant qu'Alertmanager les reçoive.
const ALERTES_MS = 2000;
const ALERTES_DELAI_MS = 4000; // réponse abandonnée au-delà (le serveur coupe à 3 s)
const ALERTES_RETARD_S = 10;   // fraîcheur : en retard, puis perdue
const ALERTES_PERDU_S = 30;
// Par source : dernière réponse, heure de réception, dernière erreur
const sources = {
  am: { url: '/api/am/alerts', data: null, recuA: null, erreur: null, nom: 'Alertmanager' },
  regles: { url: '/api/prom/rules?type=alert', data: null, recuA: null, erreur: null, nom: 'Prometheus' },
  silences: { url: '/api/am/silences', data: null, recuA: null, erreur: null, nom: 'Silences' },
};
let alertesEnCours = false;
let reglesSignature = '';

const SEVERITY_ORDER = { critical: 0, warning: 1 };
const sevNiveau = (s) => (s === 'critical' ? 'critical' : s === 'warning' ? 'warning' : 'nodata');
const sevTexte = (s) => (s === 'critical' ? 'critique' : s === 'warning' ? 'avertissement' : s || 'sans gravité');
const triAlertes = (a, b) => ((SEVERITY_ORDER[a.labels.severity] ?? 2) - (SEVERITY_ORDER[b.labels.severity] ?? 2)) || (a.debut - b.debut);
// Labels montrés en étiquettes : tous sauf ceux déjà affichés ou ajoutés à l'envoi (external_labels)
const LABELS_CACHES = new Set(['alertname', 'severity', 'server']);
// Clé d'une alerte, la même dans Prometheus et dans Alertmanager
const cleAlerte = (labels) => Object.keys(labels).filter((k) => k !== 'server').sort().map((k) => `${k}=${labels[k]}`).join(',');

async function getJSONRapide(url) {
  const r = await fetch(url, { cache: 'no-store', signal: AbortSignal.timeout(ALERTES_DELAI_MS) });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return r.json();
}

async function pollAlertes() {
  if (document.hidden) return;
  if (alertesEnCours) { renderFraicheurAlertes(); return; } // la réponse tarde : l'âge affiché, lui, avance
  alertesEnCours = true;
  await Promise.all(Object.values(sources).map(async (s) => {
    try {
      const data = await getJSONRapide(s.url);
      s.data = data; s.recuA = Date.now(); s.erreur = null;
    } catch (e) {
      s.erreur = e.name === 'TimeoutError' ? `pas de réponse en ${ALERTES_DELAI_MS / 1000} s` : e.message;
    }
  }));
  alertesEnCours = false;
  try { renderAlertes(); } catch (e) { console.warn('Alertes', e); }
}

// Alertes d'Alertmanager : [{ labels, annotations, debut, etat }]
function alertesAM() {
  return (sources.am.data || []).map((a) => ({
    labels: a.labels, annotations: a.annotations || {}, debut: Date.parse(a.startsAt) / 1000,
    etat: a.status.state === 'suppressed' ? ((a.status.silencedBy || []).length ? 'silencée' : 'inhibée') : 'active',
  }));
}
const alertesActives = () => alertesAM().filter((a) => a.etat === 'active');

// Règles d'alerte de Prometheus et leurs alertes (en attente ou déclenchées)
function reglesProm() {
  const groupes = sources.regles.data ? sources.regles.data.data.groups : [];
  return groupes.flatMap((g) => g.rules.filter((r) => r.type === 'alerting').map((r) => ({ ...r, groupe: g.name })));
}

function etiquettes(parent, labels) {
  const cles = Object.keys(labels).filter((k) => !LABELS_CACHES.has(k)).sort();
  if (!cles.length) return;
  const box = htmlEl('div', 'chips', null, parent);
  for (const k of cles) htmlEl('span', 'chip', `${k}=${labels[k]}`, box);
}

function ligneAlerte(card, a, droite, extra) {
  const item = htmlEl('div', `alert-item${a.etat === 'silencée' || a.etat === 'inhibée' ? ' suppressed' : ''}`, null, card);
  const sev = sevNiveau(a.labels.severity);
  htmlEl('span', `dot ${sev}`, STATUS[sev].icon, item).setAttribute('aria-label', sevTexte(a.labels.severity));
  const text = htmlEl('div', null, null, item);
  const titre = htmlEl('div', 'alert-name', a.labels.alertname, text);
  if (a.tag) htmlEl('span', `alert-tag ${a.tagNiveau || ''}`, a.tag, titre);
  const resume = a.annotations.summary || a.annotations.description;
  if (resume) htmlEl('div', 'alert-summary', resume, text);
  etiquettes(text, a.labels);
  if (extra) extra(text);
  htmlEl('span', 'alert-since', droite, item);
}

function renderAlertes() {
  const t = maintenant();
  const am = alertesAM();
  const regles = reglesProm();
  const promAlertes = regles.flatMap((r) => (r.alerts || []).map((a) => ({
    labels: a.labels, annotations: a.annotations || {}, etat: a.state,
    debut: Date.parse(a.activeAt) / 1000, duree: r.duration || 0, valeur: a.value,
  })));
  const enAttente = promAlertes.filter((a) => a.etat === 'pending')
    .sort((a, b) => (a.debut + a.duree) - (b.debut + b.duree));
  // Déclenchées dans Prometheus mais pas encore reçues par Alertmanager (le temps d'un envoi)
  const clesAM = new Set(am.map((a) => cleAlerte(a.labels)));
  const envoi = sources.am.data ? promAlertes.filter((a) => a.etat === 'firing' && !clesAM.has(cleAlerte(a.labels))) : [];
  const actives = am.filter((a) => a.etat === 'active');
  const suppr = am.filter((a) => a.etat !== 'active');
  const declenchees = [...actives, ...envoi.map((a) => ({ ...a, etat: 'envoi', tag: 'envoi à Alertmanager', tagNiveau: 'warning' }))].sort(triAlertes);
  const critiques = declenchees.filter((a) => a.labels.severity === 'critical');
  const silencesActifs = (sources.silences.data || []).filter((s) => s.status.state === 'active');
  const amOk = sources.am.data !== null;
  const promOk = sources.regles.data !== null;

  // Compteur de l'onglet
  const compteur = $('#tab-alertes-count');
  compteur.hidden = !declenchees.length;
  compteur.textContent = declenchees.length;
  compteur.className = `tab-count ${critiques.length ? 'critical' : 'warning'}`;

  // Tuiles
  setTile('tile-al-firing', amOk ? num(declenchees.length, 0) : '—',
    !amOk ? 'nodata' : critiques.length ? 'critical' : declenchees.length ? 'warning' : 'good',
    !amOk ? 'Alertmanager injoignable' : declenchees.length ? 'Notifiées par mail' : 'Aucune alerte déclenchée');
  setTile('tile-al-critical', amOk ? num(critiques.length, 0) : '—',
    !amOk ? 'nodata' : critiques.length ? 'critical' : 'good',
    !amOk ? 'Alertmanager injoignable' : critiques.length ? 'Incident en cours' : 'Aucune alerte critique');
  const prochaine = enAttente[0];
  setTile('tile-al-pending', promOk ? num(enAttente.length, 0) : '—',
    !promOk ? 'nodata' : enAttente.length ? 'warning' : 'good',
    !promOk ? 'Prometheus injoignable' : prochaine
      ? `La prochaine se déclenche dans ${duration(Math.max(0, prochaine.debut + prochaine.duree - t) / 60)}`
      : 'Aucune condition d\'alerte vraie');
  setTile('tile-al-silenced', amOk ? num(suppr.length, 0) : '—', null,
    `${num(silencesActifs.length, 0)} silence${silencesActifs.length > 1 ? 's' : ''} actif${silencesActifs.length > 1 ? 's' : ''}`);
  renderFraicheurAlertes();

  // Déclenchées
  const cf = $('#al-firing');
  cardHead(cf, 'Déclenchées', 'Tenues par Alertmanager, les critiques en premier · silencées et inhibées en fin de liste');
  if (!amOk) htmlEl('div', 'empty', `Alertmanager injoignable : ${sources.am.erreur || '…'}`, cf);
  else if (!declenchees.length && !suppr.length) badge(htmlEl('div', 'all-clear', null, cf), 'good', 'Aucune alerte déclenchée : tout fonctionne normalement.');
  for (const a of declenchees) ligneAlerte(cf, a, `depuis ${duration(Math.max(0, t - a.debut) / 60)}`);
  for (const a of suppr.sort(triAlertes)) ligneAlerte(cf, { ...a, tag: a.etat }, `depuis ${duration(Math.max(0, t - a.debut) / 60)}`);

  // En attente
  const cp = $('#al-pending');
  cardHead(cp, 'En attente', 'Condition vraie dans Prometheus, durée for pas encore écoulée : pas encore de mail');
  if (!promOk) htmlEl('div', 'empty', `Prometheus injoignable : ${sources.regles.erreur || '…'}`, cp);
  else if (!enAttente.length) badge(htmlEl('div', 'all-clear', null, cp), 'good', 'Aucune alerte en préparation.');
  for (const a of enAttente) {
    const ecoule = Math.max(0, t - a.debut);
    const reste = a.debut + a.duree - t;
    ligneAlerte(cp, a, reste > 0 ? `dans ${duration(reste / 60)}` : 'imminent', (text) => {
      const meter = htmlEl('div', 'meter small', null, text);
      htmlEl('div', 'meter-fill', null, meter);
      setMeter(meter, a.duree ? ecoule / a.duree : 1, sevNiveau(a.labels.severity) === 'critical' ? 'critical' : 'warning');
      const v = Number(a.valeur);
      htmlEl('div', 'alert-meta', `Condition vraie depuis ${duration(ecoule / 60)} sur ${duration(a.duree / 60)} requises`
        + (Number.isFinite(v) ? ` · valeur ${num(v, Math.abs(v) < 10 ? 2 : 0)}` : ''), text);
    });
  }

  // Silences actifs
  const cs = $('#al-silences');
  cs.hidden = !silencesActifs.length;
  if (silencesActifs.length) {
    cardHead(cs, 'Silences actifs', 'Les alertes qui y correspondent ne sont pas notifiées');
    for (const s of silencesActifs.sort((a, b) => a.endsAt.localeCompare(b.endsAt))) {
      const item = htmlEl('div', 'alert-item', null, cs);
      htmlEl('span', 'dot nodata', '‖', item).setAttribute('aria-hidden', 'true');
      const text = htmlEl('div', null, null, item);
      htmlEl('div', 'alert-name', s.comment || 'Silence sans commentaire', text);
      const box = htmlEl('div', 'chips', null, text);
      for (const m of s.matchers) htmlEl('span', 'chip', `${m.name}${m.isEqual === false ? '!' : ''}${m.isRegex ? '=~' : '='}${m.value}`, box);
      htmlEl('div', 'alert-meta', `par ${s.createdBy || '—'}`, text);
      htmlEl('span', 'alert-since', `encore ${duration(Math.max(0, Date.parse(s.endsAt) / 1000 - t) / 60)}`, item);
    }
  }

  // Règles : redessinées seulement si un état change (garde la sélection de texte)
  const signature = JSON.stringify(regles.map((r) => [r.name, r.state, r.health, (r.alerts || []).length])) + promOk;
  if (signature !== reglesSignature) {
    reglesSignature = signature;
    renderRegles(regles, promOk);
  }

  majStatutGlobal();
}

function renderFraicheurAlertes() {
  const vitales = [sources.am, sources.regles]; // les silences ne sont qu'un complément
  const age = Math.max(...vitales.map((s) => (s.recuA === null ? Infinity : (Date.now() - s.recuA) / 1000)));
  const enPanne = vitales.filter((s) => s.erreur);
  const niveau = age > ALERTES_PERDU_S ? 'critical' : age > ALERTES_RETARD_S || enPanne.length ? 'warning' : 'good';
  setTile('tile-al-fraicheur', Number.isFinite(age) ? `${num(age, 0)} s` : '—', niveau,
    enPanne.length ? `${enPanne.map((s) => s.nom).join(' et ')} : ${enPanne[0].erreur}`
      : Number.isFinite(age) ? `Interrogés toutes les ${ALERTES_MS / 1000} s` : 'Première interrogation…');
}

function renderRegles(regles, promOk) {
  const card = $('#al-rules');
  card.replaceChildren();
  if (!promOk) { htmlEl('div', 'empty', 'Prometheus injoignable', card); return; }
  const ETAT = { firing: ['critical', 'Déclenchée'], pending: ['warning', 'En attente'], inactive: ['good', 'Inactive'] };
  const table = htmlEl('table', 'data-table rules-table', null, card);
  const tr = htmlEl('tr', null, null, htmlEl('thead', null, null, table));
  ['Règle', 'Groupe', 'Gravité', 'Durée for', 'Alertes', 'État'].forEach((h) => htmlEl('th', null, h, tr));
  const body = htmlEl('tbody', null, null, table);
  const ordre = { firing: 0, pending: 1, inactive: 2 };
  for (const r of [...regles].sort((a, b) => ((ordre[a.state] ?? 3) - (ordre[b.state] ?? 3)) || a.name.localeCompare(b.name))) {
    const row = htmlEl('tr', null, null, body);
    const nom = htmlEl('td', null, null, row);
    htmlEl('div', 'alert-name', r.name, nom);
    htmlEl('div', 'avail-url', r.query, nom); // le résumé de la règle est un modèle ({{ $labels… }}) : la requête parle mieux
    htmlEl('td', null, r.groupe, row);
    htmlEl('td', null, sevTexte(r.labels && r.labels.severity), row);
    htmlEl('td', null, r.duration ? duration(r.duration / 60) : 'aucune', row);
    htmlEl('td', null, num((r.alerts || []).length, 0), row);
    const [niv, txt] = r.health === 'err' ? ['critical', 'Erreur d\'évaluation'] : ETAT[r.state] || ['nodata', r.state];
    badge(htmlEl('td', null, null, row), niv, txt);
  }
}

// Historique (actualisation à 15 s) : nombre d'alertes et épisodes de la période, série ALERTS
async function loadAlertesHistorique() {
  const r = RANGES[rangeKey];
  const [compte, series] = await Promise.all([
    promRange('count(ALERTS{alertstate="firing"}) or vector(0)'),
    promRange('ALERTS{alertstate="firing"}'),
  ]);
  lineChart($('#chart-alerts'), {
    title: 'Alertes déclenchées dans le temps', sub: 'Nombre d\'alertes à l\'état firing',
    series: [{ name: 'Alertes', color: '--series-1', points: compte[0] ? compte[0].points : [] }],
    fmt: (v) => `${num(v, 0)}`, stepped: true, yMax: 2,
  });
  // Épisodes : points consécutifs d'une même série ; un trou de plus d'1,5 pas en sépare deux
  const t1 = Math.floor(maintenant());
  const episodes = [];
  for (const s of series) {
    let ep = null;
    for (const [t, v] of s.points) {
      if (v === null) continue;
      if (!ep || t - ep.fin > r.step * 1.5) { ep = { labels: s.metric, debut: t, fin: t }; episodes.push(ep); }
      ep.fin = t;
    }
  }
  episodes.sort((a, b) => b.debut - a.debut);
  const card = $('#al-history');
  cardHead(card, 'Épisodes de la période', `${episodes.length} déclenchement${episodes.length > 1 ? 's' : ''} · début et durée à ${duration(r.step / 60)} près, le pas de la période`);
  if (!episodes.length) { htmlEl('div', 'empty', 'Aucune alerte déclenchée sur la période', card); return; }
  const table = htmlEl('table', 'data-table history-table', null, card);
  const tr = htmlEl('tr', null, null, htmlEl('thead', null, null, table));
  ['Alerte', 'Début', 'Durée'].forEach((h) => htmlEl('th', null, h, tr));
  const body = htmlEl('tbody', null, null, table);
  for (const ep of episodes.slice(0, 40)) {
    const row = htmlEl('tr', null, null, body);
    const nom = htmlEl('td', null, null, row);
    badge(nom, sevNiveau(ep.labels.severity), ep.labels.alertname);
    const detail = ep.labels.instance || ep.labels.categorie || ep.labels.job;
    if (detail) htmlEl('div', 'avail-url', detail, nom);
    htmlEl('td', null, timeLabel(ep.debut, r.seconds > 3600), row);
    const enCours = t1 - ep.fin <= r.step * 1.5;
    htmlEl('td', enCours ? 'en-cours' : null, enCours ? `en cours · ${duration((t1 - ep.debut) / 60)}`
      : duration((ep.fin - ep.debut + r.step) / 60), row);
  }
  if (episodes.length > 40) htmlEl('p', 'muted', `… et ${episodes.length - 40} plus ancien(s)`, card);
}

// --- Onglet Tickets GLPI ------------------------------------------------------------------
// Le serveur ouvre la session GLPI et cherche les tickets (/api/glpi/tickets) ; la page ne
// choisit que la portée (mes tickets ou tous) et le statut (ouverts ou tous). Toutes les 30 s.
const TICKETS_MS = 30000;
const TK_STATUTS = {
  1: ['nouveau', 'Nouveau'], 2: ['encours', 'En cours (attribué)'], 3: ['encours', 'En cours (planifié)'],
  4: ['attente', 'En attente'], 5: ['resolu', 'Résolu'], 6: ['clos', 'Clos'],
};
const TK_PRIORITES = { 1: 'Très basse', 2: 'Basse', 3: 'Moyenne', 4: 'Haute', 5: 'Très haute', 6: 'Majeure' };
const TK_TYPES = { 1: 'Incident', 2: 'Demande' };
const tk = {
  portee: ['moi', 'tous'].includes(localStorage.getItem('sre-tk-portee')) ? localStorage.getItem('sre-tk-portee') : 'moi',
  statut: ['ouverts', 'tous'].includes(localStorage.getItem('sre-tk-statut')) ? localStorage.getItem('sre-tk-statut') : 'ouverts',
  data: null, erreur: null, recuA: null, enCours: false, demande: 0,
};
const tkOuvert = (t) => t.statut !== null && t.statut < 5;
// Dates GLPI « AAAA-MM-JJ HH:MM:SS », à l'heure de GLPI
const tkDate = (s) => (s ? new Date(s.replace(' ', 'T')) : null);
const tkRetard = (t) => tkOuvert(t) && t.echeance && tkDate(t.echeance) < new Date();

function tkQuand(s) {
  const d = tkDate(s);
  if (!d || Number.isNaN(d.getTime())) return '—';
  const jour = d.toDateString() === new Date().toDateString();
  return jour ? `auj. ${d.toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' })}`
    : d.toLocaleDateString('fr-FR', { day: '2-digit', month: '2-digit', year: '2-digit' });
}

function tkLienBase() {
  return (tk.data && tk.data.lien) || `${location.protocol}//${location.hostname}:8080`;
}

async function pollTickets() {
  if (document.hidden || tk.enCours) return;
  tk.enCours = true;
  const demande = ++tk.demande; // un changement de filtre pendant la requête l'emporte
  try {
    const r = await fetch('/api/glpi/tickets?' + new URLSearchParams({ portee: tk.portee, statut: tk.statut }),
      { cache: 'no-store', signal: AbortSignal.timeout(15000) });
    const data = await r.json().catch(() => ({}));
    if (demande !== tk.demande) return;
    if (!r.ok) throw new Error(data.error || `HTTP ${r.status}`);
    tk.data = data; tk.erreur = null; tk.recuA = Date.now();
  } catch (e) {
    if (demande === tk.demande) tk.erreur = e.name === 'TimeoutError' ? 'GLPI ne répond pas en 15 s' : e.message;
  } finally {
    tk.enCours = false;
  }
  try { renderTickets(); } catch (e) { console.warn('Tickets', e); }
}

function tkFiltre(tickets) {
  const q = $('#tk-recherche').value.trim().toLowerCase();
  if (!q) return tickets;
  return tickets.filter((t) => [String(t.id), t.titre, t.categorie, ...t.demandeurs, ...t.techniciens, ...t.groupes]
    .some((v) => v && v.toLowerCase().includes(q)));
}

function renderTickets() {
  const etat = $('#tk-etat');
  const card = $('#tk-liste');
  const compteur = $('#tab-tickets-count');
  if (tk.erreur && !tk.data) {
    etat.textContent = '';
    card.replaceChildren();
    const box = htmlEl('div', 'empty', null, card);
    htmlEl('div', null, 'Tickets GLPI indisponibles', box);
    htmlEl('div', 'tk-erreur', tk.erreur, box);
    ['ouverts', 'nouveaux', 'encours', 'attente', 'retard'].forEach((k) => setTile(`tile-tk-${k}`, '—', null, '—'));
    compteur.hidden = true;
    return;
  }
  if (!tk.data) return;
  if (tk.data.lien) document.querySelectorAll('[data-glpi-link]').forEach((a) => { a.href = tk.data.lien + a.dataset.glpiLink; });
  const tickets = tk.data.tickets;
  const ouverts = tickets.filter(tkOuvert);
  const parStatut = (...s) => ouverts.filter((t) => s.includes(t.statut));
  const retards = ouverts.filter(tkRetard);
  const urgents = ouverts.filter((t) => t.priorite >= 5);
  const qui = tk.portee === 'moi' ? (tk.data.utilisateur ? `de ${tk.data.utilisateur}` : 'à moi') : 'tous';

  setTile('tile-tk-ouverts', num(ouverts.length, 0), urgents.length ? 'serious' : null,
    urgents.length ? `${urgents.length} de priorité très haute ou majeure` : `tickets ${qui}`);
  setTile('tile-tk-nouveaux', num(parStatut(1).length, 0), parStatut(1).length ? 'warning' : null,
    parStatut(1).length ? 'à prendre en charge' : 'aucun en attente de prise en charge');
  setTile('tile-tk-encours', num(parStatut(2, 3).length, 0), null,
    `${parStatut(2).length} attribués · ${parStatut(3).length} planifiés`);
  setTile('tile-tk-attente', num(parStatut(4).length, 0), null, 'en attente d\'un retour');
  setTile('tile-tk-retard', num(retards.length, 0), retards.length ? 'critical' : ouverts.length ? 'good' : null,
    retards.length ? 'délai de résolution dépassé' : 'aucun délai de résolution dépassé');

  compteur.hidden = !ouverts.length;
  compteur.textContent = ouverts.length;
  compteur.className = `tab-count ${retards.length ? 'critical' : 'neutral'}`;

  const age = tk.recuA ? Math.round((Date.now() - tk.recuA) / 1000) : null;
  etat.textContent = tk.erreur ? `Dernière réponse il y a ${age} s · ${tk.erreur}`
    : `${tk.data.total > tickets.length ? `${tickets.length} sur ${tk.data.total}` : num(tickets.length, 0)} ticket${tickets.length > 1 ? 's' : ''} · mis à jour à ${new Date(tk.recuA).toLocaleTimeString('fr-FR')}`;
  etat.className = tk.erreur ? 'muted tk-retard' : 'muted';

  // Ouverts d'abord, puis priorité décroissante, puis dernière modification
  const liste = tkFiltre(tickets).sort((a, b) => (tkOuvert(b) - tkOuvert(a)) || ((b.priorite || 0) - (a.priorite || 0))
    || String(b.modifie || '').localeCompare(String(a.modifie || '')));
  card.replaceChildren();
  if (!liste.length) {
    const vide = $('#tk-recherche').value.trim() ? 'Aucun ticket ne correspond à la recherche'
      : tk.statut === 'ouverts' ? (tk.portee === 'moi' ? 'Aucun ticket ouvert pour vous' : 'Aucun ticket ouvert') : 'Aucun ticket';
    const box = htmlEl('div', 'all-clear', null, card);
    badge(box, 'good', vide);
    return;
  }
  const table = htmlEl('table', 'data-table tk-table', null, card);
  const tr = htmlEl('tr', null, null, htmlEl('thead', null, null, table));
  [['N°', 'num'], ['Ticket'], ['Statut'], ['Priorité', 'col-prio'], ['Demandeur', 'col-pers'], ['Technicien', 'col-pers'],
    ['Ouvert', 'col-date'], ['Modifié', 'col-date'], ['Échéance', 'col-date']]
    .forEach(([h, cls]) => htmlEl('th', cls || null, h, tr));
  const body = htmlEl('tbody', null, null, table);
  const base = tkLienBase();
  for (const t of liste) {
    const row = htmlEl('tr', tkOuvert(t) ? null : 'tk-ferme', null, body);
    htmlEl('td', 'num', `${t.id ?? '—'}`, row);
    const cell = htmlEl('td', 'tk-titre', null, row);
    const a = htmlEl('a', null, t.titre || '(sans titre)', cell);
    a.href = `${base}/front/ticket.form.php?id=${encodeURIComponent(t.id)}`;
    a.target = '_blank'; a.rel = 'noopener';
    const meta = [TK_TYPES[t.type], t.categorie, t.groupes.length ? `groupe ${t.groupes.join(', ')}` : null].filter(Boolean);
    if (meta.length) htmlEl('div', 'tk-meta', meta.join(' · '), cell);
    const [cls, txt] = TK_STATUTS[t.statut] || ['clos', '—'];
    htmlEl('span', `tk-statut ${cls}`, txt, htmlEl('td', null, null, row));
    const prio = htmlEl('td', 'col-prio', null, row);
    htmlEl('span', `tk-prio p${t.priorite || 0}`, TK_PRIORITES[t.priorite] || '—', prio);
    const moi = tk.data.utilisateur;
    for (const personnes of [t.demandeurs, t.techniciens]) {
      const td = htmlEl('td', 'col-pers', null, row);
      if (!personnes.length) td.textContent = '—';
      personnes.forEach((p, i) => {
        if (i) td.append(', ');
        htmlEl('span', p === moi ? 'tk-moi' : null, p, td);
      });
    }
    htmlEl('td', 'col-date', tkQuand(t.ouvert), row).title = t.ouvert || '';
    htmlEl('td', 'col-date', tkQuand(t.modifie), row).title = t.modifie || '';
    const ech = htmlEl('td', `col-date${tkRetard(t) ? ' tk-retard' : ''}`, t.echeance ? tkQuand(t.echeance) : '—', row);
    if (t.echeance) ech.title = tkRetard(t) ? `Dépassée : ${t.echeance}` : t.echeance;
  }
}

function marquerTicketsFiltre(cle) {
  document.querySelectorAll(`[data-tk-${cle}]`)
    .forEach((b) => b.setAttribute('aria-checked', String(b.getAttribute(`data-tk-${cle}`) === tk[cle])));
}

function selectTicketsFiltre(cle, valeur) {
  if (tk[cle] === valeur) return;
  tk[cle] = valeur;
  localStorage.setItem(`sre-tk-${cle}`, valeur);
  marquerTicketsFiltre(cle);
  tk.data = null; tk.erreur = null;
  tk.enCours = false; // la réponse en cours sera ignorée (compteur de demandes)
  $('#tk-liste').replaceChildren();
  $('#tk-etat').textContent = 'Chargement…';
  pollTickets();
}

function initTickets() {
  for (const cle of ['portee', 'statut']) {
    document.querySelectorAll(`[data-tk-${cle}]`)
      .forEach((b) => b.addEventListener('click', () => selectTicketsFiltre(cle, b.getAttribute(`data-tk-${cle}`))));
    marquerTicketsFiltre(cle);
  }
  $('#tk-recherche').addEventListener('input', () => renderTickets());
}

// --- Onglet Matériel : serveur hôte, conteneurs, tendances et prévisions de saturation ---------
// Mesures en direct (node-exporter, cAdvisor) à chaque actualisation de 15 s, onglet ouvert
// seulement. Tendances : régression linéaire (moindres carrés) sur une fenêtre de 24 h, 7 j ou
// 30 j, faite ici sur les moyennes de chaque pas ; recalculées toutes les 5 min, onglet ouvert ou
// non (le libellé de l'onglet et l'état général en dépendent). Le stockage Docker vient du
// collecteur textfile de node-exporter (apps/node-exporter/stockage-docker.sh, toutes les 5 min).
const TENDANCES = {
  '24h': { seconds: 86400, step: 600, label: '24 h' },
  '7d': { seconds: 604800, step: 3600, label: '7 jours' },
  '30d': { seconds: 2592000, step: 14400, label: '30 jours' },
};
const TENDANCE_MS = 5 * 60000;
const HORIZON_J = 5 * 365;        // au-delà : « plus de 5 ans »
const SATURATION_CRITIQUE_J = 7;  // mêmes seuils que les alertes DisqueSaturationPrevue
const SATURATION_ALERTE_J = 30;
const FS = 'fstype=~"ext[234]|xfs|btrfs|vfat"';
const RESEAU = 'device!~"lo|veth.*|docker.*|br-.*"';
const mat = {
  fenetre: TENDANCES[localStorage.getItem('sre-tendance')] ? localStorage.getItem('sre-tendance') : '7d',
  choix: localStorage.getItem('sre-tendance-choix') || 'disque:/',
  hote: [], conteneurs: {}, calculeA: 0, fenetreCalculee: null, enCours: null, erreur: null, stockageAge: null,
  direct: null, // dernières mesures des conteneurs (CPU, réseau…), pour redessiner le tableau
};

function taille(v, signe) {
  if (v === null || v === undefined || !Number.isFinite(v)) return '—';
  const a = Math.abs(v);
  const [d, u] = [[1024 ** 4, 'To'], [1024 ** 3, 'Go'], [1024 ** 2, 'Mo'], [1024, 'Ko']].find(([x]) => a >= x) || [1, 'o'];
  const x = v / d;
  return `${signe && v > 0 ? '+' : ''}${num(x, Math.abs(x) < 10 && d > 1 ? 1 : 0)} ${u}`;
}
// Graduation en octets : même unité sur tout l'axe, assez de décimales pour distinguer les graduations
function axeOctets(v, max, pas) {
  const [d, u] = [[1024 ** 4, 'To'], [1024 ** 3, 'Go'], [1024 ** 2, 'Mo'], [1024, 'Ko']].find(([x]) => Math.abs(max) >= x) || [1, 'o'];
  const dec = Math.min(2, Math.max(0, Math.ceil(-Math.log10(pas / d))));
  return `${num(v / d, dec)} ${u}`;
}
const debit = (v) => (v === null || v === undefined ? '—' : `${taille(v)}/s`);
const UNITES = {
  octets: { fmt: taille, axe: (v) => taille(v) },
  pct: { fmt: (v, s) => `${s && v > 0 ? '+' : ''}${num(v, Math.abs(v) < 10 ? 1 : 0)} %`, axe: (v) => `${num(v, 0)} %` },
  nombre: { fmt: (v, s) => `${s && v > 0 ? '+' : ''}${num(v, 0)}`, axe: axisNum },
};

function joursTexte(j) {
  if (j === null || j === undefined || !Number.isFinite(j)) return '—';
  if (j > HORIZON_J) return 'plus de 5 ans';
  if (j < 1) return `${num(Math.max(j * 24, 0), 0)} h`;
  if (j < 60) return `${num(j, j < 10 ? 1 : 0)} j`;
  if (j < 730) return `${num(j / 30.44, 0)} mois`;
  return `${num(j / 365.25, 1)} ans`;
}
const dateCourte = (t) => new Date(t * 1000).toLocaleDateString('fr-FR', { day: '2-digit', month: 'short', year: 'numeric' });
const depuisTexte = (s) => (s === null || s === undefined ? '—' : duration(s / 60));

// Droite des moindres carrés sur [[t, v]] : pente (unité par seconde), ordonnée, R², couverture
function regression(points) {
  const p = points.filter(([, v]) => v !== null && Number.isFinite(v));
  if (p.length < 3) return null;
  const n = p.length;
  const mt = p.reduce((s, [t]) => s + t, 0) / n;
  const mv = p.reduce((s, [, v]) => s + v, 0) / n;
  let sxx = 0; let sxy = 0; let syy = 0;
  for (const [t, v] of p) { sxx += (t - mt) ** 2; sxy += (t - mt) * (v - mv); syy += (v - mv) ** 2; }
  if (!sxx) return null;
  const pente = sxy / sxx;
  return { pente, a: mv - pente * mt, r2: syy ? (sxy * sxy) / (sxx * syy) : 1, debut: p[0][0], fin: p[n - 1][0], n };
}

// Tendance d'une ressource. r : { cle, groupe, nom, detail, unite, actuel, capacite, libre, lisse, points }
//   capacite : la ressource sature quand elle l'atteint ; sinon libre = place qu'elle peut encore
//   prendre (disque libre pour un volume, mémoire disponible pour un conteneur) ;
//   lisse : mesure bruitée (CPU, mémoire), la projection part de la droite plutôt que de la dernière valeur.
function analyser(r, fenetre) {
  const reg = regression(r.points);
  const t = maintenant();
  const parJour = reg ? reg.pente * 86400 : null;
  const base = reg && r.lisse ? reg.a + reg.pente * t : r.actuel;
  const reste = r.capacite != null ? (base == null ? null : r.capacite - base) : r.libre;
  const echelle = r.capacite != null ? r.capacite : (r.actuel || 0) + (r.libre || 0);
  const couverture = reg ? Math.min(1, (reg.fin - reg.debut) / fenetre.seconds) : 0;
  let etat = 'inconnu';
  if (reg && r.actuel != null) {
    // Stable : moins de 0,5 % de la capacité (ou de la place disponible) en 30 jours
    if (Math.abs(parJour) * 30 < 0.005 * echelle) etat = 'stable';
    else etat = parJour > 0 ? 'hausse' : 'baisse';
  }
  const jours = etat === 'hausse' && reste != null ? Math.max(0, reste) / parJour : null;
  const fiabilite = !reg ? null : couverture < 0.5 ? 'courte' : reg.r2 >= 0.8 ? 'forte' : reg.r2 >= 0.5 ? 'moyenne' : 'faible';
  let niveau = etat === 'inconnu' ? 'nodata' : 'good';
  if (jours !== null && jours < SATURATION_ALERTE_J) niveau = jours < SATURATION_CRITIQUE_J ? 'critical' : 'warning';
  // Prévision peu sûre : pas d'état critique sur sa seule foi. Trop peu d'historique (moins de 6
  // points ou de 10 % de la fenêtre, après un redémarrage par exemple), ou mesure bruitée (CPU,
  // mémoire) très irrégulière : la prévision reste affichée, en gris, sans compter comme un risque
  const peuSure = fiabilite === 'courte' && (reg.n < 6 || couverture < 0.1) || fiabilite === 'faible' && r.lisse;
  if (jours !== null && peuSure) niveau = 'nodata';
  else if (niveau === 'critical' && (fiabilite === 'faible' || fiabilite === 'courte')) niveau = 'warning';
  return { ...r, reg, parJour, pctJour: parJour !== null && r.actuel ? (parJour / r.actuel) * 100 : null,
    pctCapJour: parJour !== null && echelle ? (parJour / echelle) * 100 : null,
    jours, etat, fiabilite, couverture, niveau, base, echelle };
}

async function promPlage(query, secondes, pas) {
  const end = Math.floor(maintenant());
  const data = await getJSON('/api/prom/query_range?' + new URLSearchParams({ query, start: end - secondes, end, step: pas }));
  return data.data.result.map((res) => ({
    metric: res.metric,
    points: res.values.map(([t, v]) => [Number(t), v === 'NaN' ? null : Number(v)]),
  }));
}

const parNom = (res, cle) => Object.fromEntries(res.map((s) => [s.metric[cle], s.value[1] === 'NaN' ? null : Number(s.value[1])]));
const pointsDe = (res, cle, val) => (res.find((s) => s.metric[cle] === val) || { points: [] }).points;
// Les trois séries de plus forte moyenne sur la période
const moyenne = (pts) => { const v = pts.filter(([, x]) => x !== null).map(([, x]) => x); return v.length ? v.reduce((s, x) => s + x, 0) / v.length : 0; };
const top3 = (series) => [...series].sort((a, b) => moyenne(b.points) - moyenne(a.points)).slice(0, 3);

async function chargerTendances() {
  const f = TENDANCES[mat.fenetre];
  const cle = mat.fenetre;
  const P = `${f.step}s`;
  const R = (m) => `avg_over_time(${m}[${P}])`;
  const plage = (q) => promPlage(q, f.seconds, f.step);
  const [instant, histo] = await Promise.all([
    Promise.all([
      prom(`node_filesystem_size_bytes{${FS}}`),
      prom(`node_filesystem_avail_bytes{${FS}}`),
      prom('node_filesystem_files{mountpoint="/"} - node_filesystem_files_free{mountpoint="/"}'),
      prom('node_filesystem_files{mountpoint="/"}'),
      prom('node_memory_MemTotal_bytes - node_memory_MemAvailable_bytes'),
      prom('node_memory_MemTotal_bytes'),
      prom('node_memory_SwapTotal_bytes - node_memory_SwapFree_bytes'),
      prom('node_memory_SwapTotal_bytes'),
      prom('(1 - avg(rate(node_cpu_seconds_total{mode="idle"}[5m]))) * 100'),
      prom('sum by (type) (pilat_stockage_bytes{type=~"volume|logs|couche"})'),
      prom('pilat_stockage_bytes{type="dossier"}'),
      prom('sum by (conteneur) (pilat_stockage_bytes{conteneur!=""})'),
      prom('sum by (name) (container_memory_working_set_bytes{name!=""})'),
      prom('node_memory_MemAvailable_bytes'),
      prom('time() - pilat_stockage_collecte_timestamp_seconds'),
    ]),
    Promise.all([
      plage(`${R(`node_filesystem_size_bytes{${FS}}`)} - ${R(`node_filesystem_avail_bytes{${FS}}`)}`),
      plage(`${R('node_filesystem_files{mountpoint="/"}')} - ${R('node_filesystem_files_free{mountpoint="/"}')}`),
      plage(`${R('node_memory_MemTotal_bytes')} - ${R('node_memory_MemAvailable_bytes')}`),
      plage(`${R('node_memory_SwapTotal_bytes')} - ${R('node_memory_SwapFree_bytes')}`),
      plage(`(1 - avg(rate(node_cpu_seconds_total{mode="idle"}[${P}]))) * 100`),
      plage(`sum by (type) (${R('pilat_stockage_bytes{type=~"volume|logs|couche"}')})`),
      plage(R('pilat_stockage_bytes{type="dossier"}')),
      plage(`sum by (conteneur) (${R('pilat_stockage_bytes{conteneur!=""}')})`),
      plage(`sum by (name) (${R('container_memory_working_set_bytes{name!=""}')})`),
    ]),
  ]);
  if (cle !== mat.fenetre) return; // la fenêtre a changé pendant le calcul : le suivant l'emporte
  const [taillesFs, libresFs, inodes, inodesMax, mem, memMax, swap, swapMax, cpu, dockerParType, dossiers,
    disqueCt, memCt, memDispo, ageStockage] = instant;
  const [hFs, hInodes, hMem, hSwap, hCpu, hDockerType, hDossiers, hDisqueCt, hMemCt] = histo;
  const tailleFs = parNom(taillesFs, 'mountpoint');
  const libreFs = parNom(libresFs, 'mountpoint');
  const libreRacine = libreFs['/'] ?? null;
  const memLibre = scalar(memDispo);
  mat.stockageAge = scalar(ageStockage);

  const lignes = [];
  // Systèmes de fichiers : / d'abord
  for (const mp of Object.keys(tailleFs).sort((a, b) => (a !== '/') - (b !== '/') || a.localeCompare(b))) {
    lignes.push({ cle: `disque:${mp}`, groupe: 'Serveur hôte', nom: `Disque ${mp}`, detail: (taillesFs.find((s) => s.metric.mountpoint === mp) || { metric: {} }).metric.device,
      unite: 'octets', actuel: tailleFs[mp] - libreFs[mp], capacite: tailleFs[mp], points: pointsDe(hFs, 'mountpoint', mp) });
  }
  lignes.push({ cle: 'inodes:/', groupe: 'Serveur hôte', nom: 'Inodes de /', detail: 'fichiers et dossiers', unite: 'nombre',
    actuel: scalar(inodes), capacite: scalar(inodesMax), points: hInodes[0] ? hInodes[0].points : [] });
  lignes.push({ cle: 'mem', groupe: 'Serveur hôte', nom: 'Mémoire', detail: 'utilisée, hors cache', unite: 'octets', lisse: true,
    actuel: scalar(mem), capacite: scalar(memMax), points: hMem[0] ? hMem[0].points : [] });
  if (scalar(swapMax)) {
    lignes.push({ cle: 'swap', groupe: 'Serveur hôte', nom: 'Swap', detail: 'mémoire déportée sur disque', unite: 'octets', lisse: true,
      actuel: scalar(swap), capacite: scalar(swapMax), points: hSwap[0] ? hSwap[0].points : [] });
  }
  lignes.push({ cle: 'cpu', groupe: 'Serveur hôte', nom: 'CPU', detail: 'moyenne de chaque pas', unite: 'pct', lisse: true,
    actuel: scalar(cpu), capacite: 100, points: hCpu[0] ? hCpu[0].points : [] });
  // Stockage Docker : il prend sur le disque /, sans capacité propre
  const typeDocker = parNom(dockerParType, 'type');
  const DOCKER = { volume: ['Volumes Docker', 'données des conteneurs'], logs: ['Journaux des conteneurs', 'fichiers json-file'], couche: ['Couches inscriptibles', 'fichiers écrits hors volume'] };
  for (const [type, [nom, detail]] of Object.entries(DOCKER)) {
    if (typeDocker[type] === undefined) continue;
    lignes.push({ cle: `docker:${type}`, groupe: 'Stockage Docker', nom, detail, unite: 'octets', actuel: typeDocker[type],
      capacite: null, libre: libreRacine, points: pointsDe(hDockerType, 'type', type) });
  }
  const dossier = parNom(dossiers, 'nom');
  for (const [d, detail] of [['/var/lib/containerd', 'images et couches'], ['/var/lib/docker', 'volumes, journaux, cache']]) {
    if (dossier[d] === undefined) continue;
    lignes.push({ cle: `dossier:${d}`, groupe: 'Stockage Docker', nom: d, detail, unite: 'octets', actuel: dossier[d],
      capacite: null, libre: libreRacine, points: pointsDe(hDossiers, 'nom', d) });
  }
  mat.hote = lignes.map((r) => analyser(r, f));

  // Conteneurs : mémoire (sature la mémoire disponible de la VM) et disque (remplit /)
  const disque = parNom(disqueCt, 'conteneur');
  const memoire = parNom(memCt, 'name');
  const conteneurs = {};
  for (const c of new Set([...Object.keys(memoire), ...Object.keys(disque)])) {
    conteneurs[c] = {
      mem: analyser({ cle: `ct-mem:${c}`, groupe: 'Conteneur', nom: `Mémoire de ${NOMS[c] || c}`, detail: c, unite: 'octets', lisse: true,
        actuel: memoire[c] ?? null, capacite: null, libre: memLibre, points: pointsDe(hMemCt, 'name', c) }, f),
      disque: analyser({ cle: `ct-disque:${c}`, groupe: 'Conteneur', nom: `Disque de ${NOMS[c] || c}`, detail: `${c} · volumes, journaux, couche`, unite: 'octets',
        actuel: disque[c] ?? null, capacite: null, libre: libreRacine, points: pointsDe(hDisqueCt, 'conteneur', c) }, f),
    };
  }
  mat.conteneurs = conteneurs;
  mat.calculeA = Date.now();
  mat.fenetreCalculee = cle;
  mat.erreur = null;
}

// Toutes les tendances, hôte et conteneurs, les plus urgentes d'abord
function toutesTendances() {
  const ct = Object.values(mat.conteneurs).flatMap((c) => [c.mem, c.disque]);
  return [...mat.hote, ...ct];
}
const parUrgence = (a, b) => (a.jours ?? Infinity) - (b.jours ?? Infinity);

// Résumé pour l'état général et le libellé de l'onglet
function resumeMateriel() {
  const risques = toutesTendances().filter((r) => r.niveau === 'critical' || r.niveau === 'warning').sort(parUrgence);
  return { risques, critiques: risques.filter((r) => r.niveau === 'critical') };
}

async function majTendances(force) {
  const perime = force || mat.fenetreCalculee !== mat.fenetre || Date.now() - mat.calculeA > TENDANCE_MS;
  if (!perime) return;
  if (!mat.enCours) {
    mat.enCours = chargerTendances()
      .catch((e) => { mat.erreur = e.message; console.warn('Tendances', e); })
      .finally(() => { mat.enCours = null; });
  }
  await mat.enCours;
  if (mat.fenetreCalculee !== mat.fenetre && !mat.erreur) return majTendances(true);
  renderTendances();
}

function renderTendances() {
  const f = TENDANCES[mat.fenetre];
  const { risques, critiques } = resumeMateriel();
  const compteur = $('#tab-materiel-count');
  compteur.hidden = !risques.length;
  compteur.textContent = risques.length;
  compteur.className = `tab-count ${critiques.length ? 'critical' : 'warning'}`;
  compteur.title = risques.length ? `${risques.length} ressource(s) saturée(s) dans moins de ${SATURATION_ALERTE_J} jours au rythme actuel` : '';

  const etat = $('#tr-etat');
  etat.textContent = mat.erreur ? `Tendances indisponibles : ${mat.erreur}`
    : mat.calculeA ? `Calculé à ${new Date(mat.calculeA).toLocaleTimeString('fr-FR')} sur ${f.label}, une moyenne toutes les ${duration(f.step / 60)}`
      + (mat.stockageAge === null ? ' · stockage Docker non mesuré (timer pilat-stockage-docker)'
        : mat.stockageAge > 900 ? ` · stockage Docker mesuré il y a ${duration(mat.stockageAge / 60)} : en retard` : '')
      : 'Calcul…';
  etat.className = mat.erreur || mat.stockageAge === null || mat.stockageAge > 900 ? 'muted tk-retard' : 'muted';
  if (!mat.calculeA) return;

  // Tuiles
  const toutes = toutesTendances();
  const premiere = toutes.filter((r) => r.jours !== null && r.niveau !== 'nodata').sort(parUrgence)[0]; // prévisions sûres seulement
  setTile('tile-tr-premiere', premiere ? joursTexte(premiere.jours) : 'aucune',
    premiere ? premiere.niveau : 'good',
    premiere ? `${premiere.nom}${premiere.jours <= HORIZON_J ? `, vers le ${dateCourte(maintenant() + premiere.jours * 86400)}` : ''}`
      : 'Rien n\'augmente : aucune saturation en vue');
  const ligneTuile = (id, r) => {
    if (!r) { setTile(id, '—', 'nodata', 'Pas de données'); return; }
    const u = UNITES[r.unite];
    setTile(id, r.parJour === null ? '—' : u.fmt(r.parJour, true), r.niveau,
      r.etat === 'inconnu' ? 'Pas assez de mesures' : r.etat === 'stable' ? 'Stable' : r.etat === 'baisse' ? 'En baisse'
        : `${r.pctJour === null ? '' : `${num(r.pctJour, Math.abs(r.pctJour) < 1 ? 2 : 1)} % par jour · `}plein dans ${joursTexte(r.jours)}`);
  };
  ligneTuile('tile-tr-disque', mat.hote.find((r) => r.cle === 'disque:/'));
  ligneTuile('tile-tr-mem', mat.hote.find((r) => r.cle === 'mem'));
  const hausses = toutes.filter((r) => r.etat === 'hausse');
  setTile('tile-tr-hausse', num(hausses.length, 0), risques.length ? (critiques.length ? 'critical' : 'warning') : null,
    risques.length ? `${risques.length} saturée(s) dans moins de ${SATURATION_ALERTE_J} j` : `ressources en hausse sur ${toutes.length} suivies`);

  // Tableau des ressources de l'hôte et du stockage Docker
  const card = $('#tr-table');
  cardHead(card, 'Ressources suivies', `Tendance sur ${f.label} · « % / jour » : croissance rapportée à la valeur actuelle · saturation : quand la capacité serait atteinte (le disque / pour le stockage Docker) si le rythme se maintient`);
  const table = htmlEl('table', 'data-table tr-table', null, card);
  const tr = htmlEl('tr', null, null, htmlEl('thead', null, null, table));
  [['Ressource'], ['Actuel'], ['Capacité', 'col-cap'], ['Croissance / jour'], ['% / jour', 'col-pct'], ['Saturation prévue'], ['Fiabilité', 'col-fiab'], [`Sur ${f.label}`, 'col-spark']]
    .forEach(([h, cls]) => htmlEl('th', cls || null, h, tr));
  const body = htmlEl('tbody', null, null, table);
  let groupe = null;
  for (const r of mat.hote) {
    if (r.groupe !== groupe) {
      groupe = r.groupe;
      htmlEl('th', null, groupe, htmlEl('tr', 'tr-groupe', null, body)).colSpan = 8;
    }
    ligneTendance(body, r);
  }
  renderDetail();
}

const FIABILITE = {
  forte: 'forte', moyenne: 'moyenne', faible: 'faible : mesures irrégulières', courte: 'historique court',
};

function ligneTendance(body, r) {
  const u = UNITES[r.unite];
  const row = htmlEl('tr', `tr-ligne${r.cle === mat.choix ? ' choisie' : ''}`, null, body);
  row.tabIndex = 0;
  row.setAttribute('aria-selected', String(r.cle === mat.choix));
  const choisir = () => { mat.choix = r.cle; localStorage.setItem('sre-tendance-choix', r.cle); renderTendances(); };
  row.addEventListener('click', choisir);
  row.addEventListener('keydown', (ev) => { if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); choisir(); } });
  const nom = htmlEl('td', null, null, row);
  htmlEl('div', 'alert-name', r.nom, nom);
  if (r.detail) htmlEl('div', 'tk-meta', r.detail, nom);
  const actuel = htmlEl('td', null, r.actuel === null ? '—' : u.fmt(r.actuel), row);
  if (r.capacite && r.unite !== 'pct') htmlEl('div', 'tk-meta', `${num((r.actuel / r.capacite) * 100, 0)} %`, actuel);
  htmlEl('td', 'col-cap', r.capacite != null ? u.fmt(r.capacite) : r.libre != null ? `${taille(r.libre)} libres` : '—', row);
  htmlEl('td', `tr-pente ${r.etat}`, r.parJour === null ? '—' : r.etat === 'stable' ? `stable (${u.fmt(r.parJour, true)})` : u.fmt(r.parJour, true), row);
  htmlEl('td', 'col-pct', r.pctJour === null ? '—' : `${r.pctJour > 0 ? '+' : ''}${num(r.pctJour, Math.abs(r.pctJour) < 1 ? 2 : 1)} %`, row);
  const sat = htmlEl('td', null, null, row);
  if (r.jours !== null) {
    badge(sat, r.niveau, joursTexte(r.jours));
    if (r.jours <= HORIZON_J) htmlEl('div', 'tk-meta', dateCourte(maintenant() + r.jours * 86400), sat);
    if (r.niveau === 'nodata') htmlEl('div', 'tk-meta', 'prévision peu sûre', sat);
  } else sat.textContent = r.etat === 'inconnu' ? 'pas assez de mesures' : r.etat === 'baisse' ? 'en baisse' : 'aucune';
  const fiab = htmlEl('td', `col-fiab${r.fiabilite === 'faible' || r.fiabilite === 'courte' ? ' muted' : ''}`, r.fiabilite ? FIABILITE[r.fiabilite] : '—', row);
  if (r.reg) fiab.title = `R² = ${num(r.reg.r2, 2)} · ${r.reg.n} points · ${num(r.couverture * 100, 0)} % de la fenêtre couverte`;
  sparkline(htmlEl('td', 'col-spark', null, row), r);
}

// Mini-courbe : mesures et droite de tendance
function sparkline(parent, r) {
  const W = 120; const H = 28;
  const p = r.points.filter(([, v]) => v !== null);
  if (p.length < 2) { parent.textContent = '—'; return; }
  const t0 = p[0][0]; const t1 = p[p.length - 1][0];
  let lo = Math.min(...p.map(([, v]) => v)); let hi = Math.max(...p.map(([, v]) => v));
  if (hi - lo < Math.abs(hi) * 1e-6 || hi === lo) { lo -= 1; hi += 1; }
  const x = (t) => 2 + ((t - t0) / (t1 - t0 || 1)) * (W - 4);
  const y = (v) => 2 + (1 - (v - lo) / (hi - lo)) * (H - 4);
  const svg = svgEl('svg', { viewBox: `0 0 ${W} ${H}`, width: W, height: H, class: 'spark', 'aria-hidden': 'true' }, parent);
  svgEl('path', { d: p.map(([t, v], i) => `${i ? 'L' : 'M'}${x(t).toFixed(1)},${y(v).toFixed(1)}`).join(''), fill: 'none', stroke: cssVar('--series-1'), 'stroke-width': 1.5 }, svg);
  if (r.reg) {
    const f = (t) => Math.max(lo, Math.min(hi, r.reg.a + r.reg.pente * t));
    svgEl('line', { x1: x(t0), y1: y(f(t0)), x2: x(t1), y2: y(f(t1)), stroke: cssVar('--series-2'), 'stroke-width': 1.5, 'stroke-dasharray': '3 2' }, svg);
  }
}

// Projection de la ressource choisie : mesures de la fenêtre, droite prolongée jusqu'à la saturation
function renderDetail() {
  const card = $('#chart-tr-detail');
  const toutes = toutesTendances();
  const r = toutes.find((x) => x.cle === mat.choix) || mat.hote[0];
  if (!r) { cardHead(card, 'Projection'); htmlEl('div', 'empty', 'Aucune ressource', card); drawn.delete(card.id); return; }
  const f = TENDANCES[mat.fenetre];
  const u = UNITES[r.unite];
  const draw = () => {
    const sub = !r.reg ? 'Pas assez de mesures pour une tendance'
      : `Régression linéaire sur ${f.label} : ${u.fmt(r.parJour, true)} par jour`
        + (r.pctCapJour !== null && r.capacite != null ? ` (${r.pctCapJour > 0 ? '+' : ''}${num(r.pctCapJour, 2)} % de la capacité)` : '')
        + (r.jours !== null ? ` · ${r.capacite != null ? 'pleine' : r.unite === 'octets' && r.cle.startsWith('ct-mem') ? 'mémoire de la VM épuisée' : 'disque / plein'} dans ${joursTexte(r.jours)}` : r.etat === 'stable' ? ' · stable' : r.etat === 'baisse' ? ' · en baisse' : '')
        + ` · fiabilité ${FIABILITE[r.fiabilite]} (R² ${num(r.reg.r2, 2)})`;
    cardHead(card, `${r.nom} : tendance et projection`, sub);
    const p = r.points.filter(([, v]) => v !== null);
    if (p.length < 2) { htmlEl('div', 'empty', 'Pas de mesures sur la fenêtre', card); return; }
    const legend = htmlEl('div', 'legend', null, card);
    [['--series-1', 'mesures (moyenne de chaque pas)'], ['--series-2', 'tendance et projection']].forEach(([c, t]) => {
      const it = htmlEl('span', 'legend-item', null, legend);
      htmlEl('span', 'legend-key', null, it).style.background = cssVar(c);
      htmlEl('span', null, t, it);
    });
    const box = htmlEl('div', 'chart', null, card);
    const W = Math.max(box.clientWidth, 240);
    const H = 240;
    const m = { l: 58, r: 16, t: 14, b: 24 };
    const svg = svgEl('svg', { viewBox: `0 0 ${W} ${H}`, height: H, role: 'img', 'aria-label': `${r.nom} : tendance et projection` }, box);
    const now = maintenant();
    const t0 = now - f.seconds;
    // Horizon : jusqu'à la saturation si elle tombe dans 3 fenêtres, sinon 1 fenêtre devant
    const tSat = r.jours !== null ? now + r.jours * 86400 : null;
    const t1 = tSat !== null && tSat < now + 3 * f.seconds ? Math.max(now + f.seconds * 0.25, tSat + (tSat - t0) * 0.08) : now + f.seconds;
    const droite = (t) => (r.reg ? r.reg.a + r.reg.pente * t : null);
    const decale = r.reg && !r.lisse && r.actuel != null ? r.actuel - droite(now) : 0; // projection partant de la valeur actuelle
    const proj = (t) => droite(t) + decale;
    const vals = p.map(([, v]) => v);
    if (r.reg) vals.push(proj(t1));
    let hi = Math.max(...vals); let lo = Math.min(...vals);
    const cap = r.capacite != null ? r.capacite : r.libre != null && r.actuel != null ? r.actuel + r.libre : null;
    const voirCap = cap !== null && (tSat !== null && tSat <= t1 || cap <= hi * 1.6);
    if (voirCap) hi = Math.max(hi, cap);
    let bas = voirCap || lo < 0 ? Math.min(0, lo) : Math.max(0, lo - (hi - lo) * 0.6);
    if (hi - bas < 1e-9) { hi += 1; bas = Math.max(0, bas - 1); }
    const top = hi + (hi - bas) * 0.06;
    const x = (t) => m.l + ((t - t0) / (t1 - t0)) * (W - m.l - m.r);
    const y = (v) => m.t + (1 - (v - bas) / (top - bas)) * (H - m.t - m.b);
    for (let i = 0; i <= 4; i++) {
      const v = bas + ((top - bas) * i) / 4;
      svgEl('line', { x1: m.l, x2: W - m.r, y1: y(v), y2: y(v), class: i === 0 ? 'baseline' : 'gridline' }, svg);
      svgEl('text', { x: m.l - 6, y: y(v) + 4, 'text-anchor': 'end' }, svg).textContent = r.unite === 'octets' ? axeOctets(v, top, (top - bas) / 4) : u.axe(v);
    }
    const jours = (t1 - t0) > 3 * 86400;
    for (let i = 0; i <= 5; i++) {
      const t = t0 + ((t1 - t0) * i) / 5;
      svgEl('text', { x: x(t), y: H - 6, 'text-anchor': i === 0 ? 'start' : i === 5 ? 'end' : 'middle' }, svg).textContent = jours
        ? new Date(t * 1000).toLocaleDateString('fr-FR', { day: '2-digit', month: 'short' }) : timeLabel(t, true);
    }
    // Futur grisé, repère « maintenant »
    svgEl('rect', { x: x(now), y: m.t, width: x(t1) - x(now), height: H - m.t - m.b, class: 'futur' }, svg);
    svgEl('line', { x1: x(now), x2: x(now), y1: m.t, y2: H - m.b, class: 'crosshair' }, svg);
    svgEl('text', { x: x(now) + 4, y: m.t + 10, class: 'threshold-label' }, svg).textContent = 'maintenant';
    if (voirCap) {
      svgEl('line', { x1: m.l, x2: W - m.r, y1: y(cap), y2: y(cap), class: 'threshold' }, svg);
      svgEl('text', { x: m.l + 6, y: y(cap) - 5, class: 'threshold-label' }, svg).textContent = r.capacite != null
        ? `capacité ${u.fmt(cap)}` : r.cle.startsWith('ct-mem') ? `mémoire disponible de la VM atteinte (${u.fmt(cap)})` : `disque / plein (${u.fmt(cap)})`;
    }
    const clamp = (v) => Math.max(bas, Math.min(top, v));
    svgEl('path', { d: p.map(([t, v], i) => `${i ? 'L' : 'M'}${x(t).toFixed(1)},${y(clamp(v)).toFixed(1)}`).join(''),
      fill: 'none', stroke: cssVar('--series-1'), 'stroke-width': 2, 'stroke-linejoin': 'round' }, svg);
    if (r.reg) {
      const tp = p[0][0];
      svgEl('line', { x1: x(tp), y1: y(clamp(droite(tp))), x2: x(now), y2: y(clamp(droite(now))), stroke: cssVar('--series-2'), 'stroke-width': 1.5, 'stroke-dasharray': '2 3' }, svg);
      const fin = tSat !== null && tSat <= t1 ? tSat : t1;
      svgEl('line', { x1: x(now), y1: y(clamp(proj(now))), x2: x(fin), y2: y(clamp(proj(fin))), stroke: cssVar('--series-2'), 'stroke-width': 2, 'stroke-dasharray': '6 4' }, svg);
      if (tSat !== null && tSat <= t1) {
        svgEl('circle', { cx: x(tSat), cy: y(clamp(cap ?? proj(tSat))), r: 5, fill: cssVar('--critical'), stroke: cssVar('--surface'), 'stroke-width': 2 }, svg);
        const anchor = x(tSat) > W - 160 ? 'end' : 'start';
        svgEl('text', { x: x(tSat) + (anchor === 'end' ? -8 : 8), y: y(clamp(cap ?? proj(tSat))) + 16, 'text-anchor': anchor, class: 'end-label' }, svg)
          .textContent = `saturation : ${dateCourte(tSat)}`;
      } else if (r.jours !== null) {
        svgEl('text', { x: W - m.r - 4, y: y(clamp(proj(t1))) - 8, 'text-anchor': 'end', class: 'end-label' }, svg).textContent = `saturation dans ${joursTexte(r.jours)} →`;
      }
    }
    // Infobulle : mesure la plus proche dans le passé, valeur projetée dans le futur
    const cross = svgEl('line', { y1: m.t, y2: H - m.b, class: 'crosshair', visibility: 'hidden' }, svg);
    const hit = svgEl('rect', { x: m.l, y: 0, width: W - m.l - m.r, height: H, fill: 'transparent' }, svg);
    hit.addEventListener('pointermove', (ev) => {
      const rect = svg.getBoundingClientRect();
      const px = ((ev.clientX - rect.left) / rect.width) * W;
      let t = t0 + ((px - m.l) / (W - m.l - m.r)) * (t1 - t0);
      const rows = [];
      if (t <= now) {
        const best = p.reduce((b, q) => (Math.abs(q[0] - t) < Math.abs(b[0] - t) ? q : b), p[0]);
        t = best[0];
        rows.push({ color: cssVar('--series-1'), value: u.fmt(best[1]), name: 'mesure' });
        if (r.reg) rows.push({ color: cssVar('--series-2'), value: u.fmt(droite(t)), name: 'tendance' });
      } else if (r.reg) rows.push({ color: cssVar('--series-2'), value: u.fmt(proj(t)), name: 'projection' });
      cross.setAttribute('x1', x(t)); cross.setAttribute('x2', x(t)); cross.setAttribute('visibility', 'visible');
      showTooltip(ev.clientX, ev.clientY, new Date(t * 1000).toLocaleString('fr-FR', { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' }), rows);
    });
    hit.addEventListener('pointerleave', () => { cross.setAttribute('visibility', 'hidden'); hideTooltip(); });
  };
  drawn.set(card.id, draw);
  draw();
}

// Une seule actualisation de l'onglet à la fois (ouverture de l'onglet pendant l'actualisation de 15 s)
let materielEnCours = null;
function loadMateriel() {
  if (!materielEnCours) materielEnCours = loadMaterielDirect().finally(() => { materielEnCours = null; });
  return materielEnCours;
}

// Mesures en direct de l'hôte et des conteneurs (actualisation de 15 s, onglet ouvert)
async function loadMaterielDirect() {
  const tendances = majTendances().catch((e) => console.warn('Tendances', e));
  if ($('#panel-materiel').hidden) { await tendances; return resumeMateriel(); }
  const r = RANGES[rangeKey];
  const W = r.window;
  const v = await Promise.all([
    prom('(1 - avg(rate(node_cpu_seconds_total{mode="idle"}[2m]))) * 100'),
    prom('count(node_cpu_seconds_total{mode="idle"})'),
    prom('node_load1'), prom('node_load15'),
    prom('node_memory_MemTotal_bytes - node_memory_MemAvailable_bytes'), prom('node_memory_MemTotal_bytes'),
    prom('node_memory_SwapTotal_bytes - node_memory_SwapFree_bytes'), prom('node_memory_SwapTotal_bytes'),
    prom('node_filesystem_size_bytes{mountpoint="/"} - node_filesystem_avail_bytes{mountpoint="/"}'), prom('node_filesystem_size_bytes{mountpoint="/"}'),
    prom('max(rate(node_disk_io_time_seconds_total[2m])) * 100'),
    prom(`sum(rate(node_network_receive_bytes_total{${RESEAU}}[2m]))`), prom(`sum(rate(node_network_transmit_bytes_total{${RESEAU}}[2m]))`),
    prom('time() - node_boot_time_seconds'),
    prom('sum(rate(node_vmstat_pswpin[5m]) + rate(node_vmstat_pswpout[5m]))'),
  ]).then((rs) => rs.map(scalar));
  const [cpu, ncpu, load1, load15, mem, memMax, swap, swapMax, disque, disqueMax, io, rx, tx, uptime, swapActivite] = v;
  const niv = (x, a, c) => (x === null ? 'nodata' : x >= c ? 'critical' : x >= a ? 'warning' : 'good');
  const tuile = (id, valeur, ratio, niveau, sub) => {
    setTile(id, valeur, niveau, sub);
    const meter = document.querySelector(`#${id} .meter`);
    if (meter) setMeter(meter, ratio || 0, niveau === 'critical' || niveau === 'warning' ? niveau : '');
  };
  tuile('tile-hw-cpu', cpu === null ? '—' : `${num(cpu, 0)} %`, cpu / 100, niv(cpu, 80, 90), ncpu ? `${num(ncpu, 0)} vCPU · sur 2 min` : '—');
  const chargeRatio = ncpu && load15 !== null ? load15 / ncpu : null;
  tuile('tile-hw-charge', load15 === null ? '—' : num(load15, 2), chargeRatio, niv(chargeRatio, 0.8, 1.5),
    load15 === null ? '—' : `${num((chargeRatio || 0) * 100, 0)} % des ${num(ncpu, 0)} vCPU · 1 min : ${num(load1, 2)}`);
  tuile('tile-hw-mem', mem === null ? '—' : `${num((mem / memMax) * 100, 0)} %`, mem / memMax, niv(mem / memMax * 100, 80, 90),
    `${taille(mem)} sur ${taille(memMax)}, hors cache`);
  tuile('tile-hw-swap', swapMax ? `${num((swap / swapMax) * 100, 0)} %` : '—', swapMax ? swap / swapMax : 0,
    swapMax ? (swapActivite > 100 ? 'warning' : niv(swap / swapMax * 100, 50, 80)) : 'nodata',
    swapMax ? `${taille(swap)} sur ${taille(swapMax)}${swapActivite > 100 ? ' · la VM swappe' : ''}` : 'Pas de swap');
  tuile('tile-hw-disque', disque === null ? '—' : `${num((disque / disqueMax) * 100, 0)} %`, disque / disqueMax, niv(disque / disqueMax * 100, 80, 85),
    `${taille(disque)} sur ${taille(disqueMax)} · ${taille(disqueMax - disque)} libres`);
  tuile('tile-hw-io', io === null ? '—' : `${num(io, 0)} %`, io / 100, niv(io, 70, 90), 'temps où le disque travaille');
  setTile('tile-hw-reseau', rx === null ? '—' : debit(rx + tx), null, `reçu ${debit(rx)} · émis ${debit(tx)}`);
  setTile('tile-hw-uptime', uptime === null ? '—' : depuisTexte(uptime), null,
    uptime === null ? '—' : `depuis le ${new Date((maintenant() - uptime) * 1000).toLocaleString('fr-FR', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' })}`);

  // Graphiques de la période
  const [cpuModes, memS, cacheS, ioS, netS, pression, ctMem, ctCpu] = await Promise.all([
    promRange(`sum by (mode) (rate(node_cpu_seconds_total{mode=~"user|system|iowait"}[${W}])) / scalar(count(node_cpu_seconds_total{mode="idle"})) * 100`),
    promRange('node_memory_MemTotal_bytes - node_memory_MemAvailable_bytes'),
    promRange('node_memory_Cached_bytes + node_memory_Buffers_bytes'),
    Promise.all([promRange(`sum(rate(node_disk_read_bytes_total[${W}]))`), promRange(`sum(rate(node_disk_written_bytes_total[${W}]))`)]),
    Promise.all([promRange(`sum(rate(node_network_receive_bytes_total{${RESEAU}}[${W}]))`), promRange(`sum(rate(node_network_transmit_bytes_total{${RESEAU}}[${W}]))`)]),
    Promise.all(['cpu_waiting', 'memory_waiting', 'io_waiting'].map((k) => promRange(`rate(node_pressure_${k}_seconds_total[${W}]) * 100`))),
    promRange(`sum by (name) (container_memory_working_set_bytes{name!=""})`),
    promRange(`sum by (name) (rate(container_cpu_usage_seconds_total{name!=""}[${W}])) * 100`),
  ]);
  const mode = (k) => pointsDe(cpuModes, 'mode', k);
  lineChart($('#chart-hw-cpu'), {
    title: 'CPU de la VM', sub: 'En % de la capacité des vCPU · attente E/S : CPU inoccupé faute de disque',
    series: [
      { name: 'utilisateur', color: '--series-1', points: mode('user') },
      { name: 'système', color: '--series-2', points: mode('system') },
      { name: 'attente E/S', color: '--series-3', points: mode('iowait') },
    ],
    fmt: (x) => `${num(x, 1)} %`, yMax: 10,
  });
  lineChart($('#chart-hw-mem'), {
    title: 'Mémoire de la VM', sub: 'Utilisée par les programmes, et cache disque (libéré à la demande)',
    series: [
      { name: 'utilisée', color: '--series-1', points: memS[0] ? memS[0].points : [] },
      { name: 'cache et tampons', color: '--series-2', points: cacheS[0] ? cacheS[0].points : [] },
    ],
    fmt: taille, axisFmt: taille,
    threshold: memMax ? { value: memMax, label: `capacité ${taille(memMax)}` } : undefined,
  });
  lineChart($('#chart-hw-io'), {
    title: 'Débit du disque', sub: 'Lecture et écriture, tous disques',
    series: [
      { name: 'lecture', color: '--series-1', points: ioS[0][0] ? ioS[0][0].points : [] },
      { name: 'écriture', color: '--series-2', points: ioS[1][0] ? ioS[1][0].points : [] },
    ],
    fmt: debit, axisFmt: taille,
  });
  lineChart($('#chart-hw-reseau'), {
    title: 'Réseau de la VM', sub: 'Interfaces physiques, hors réseau interne de Docker',
    series: [
      { name: 'reçu', color: '--series-1', points: netS[0][0] ? netS[0][0].points : [] },
      { name: 'émis', color: '--series-2', points: netS[1][0] ? netS[1][0].points : [] },
    ],
    fmt: debit, axisFmt: taille,
  });
  lineChart($('#chart-hw-pression'), {
    title: 'Saturation (pression)', sub: 'Part du temps où des tâches attendent le CPU, la mémoire ou le disque (PSI du noyau) · durablement au-dessus de 10 %, la ressource manque',
    series: [
      { name: 'CPU', color: '--series-1', points: pression[0][0] ? pression[0][0].points : [] },
      { name: 'mémoire', color: '--series-2', points: pression[1][0] ? pression[1][0].points : [] },
      { name: 'disque', color: '--series-3', points: pression[2][0] ? pression[2][0].points : [] },
    ],
    fmt: (x) => `${num(x, 1)} %`, yMax: 5, height: 170,
    threshold: { value: 10, label: 'manque de ressource' },
  });
  lineChart($('#chart-ct-mem'), {
    title: 'Mémoire des conteneurs', sub: 'Les trois plus gros consommateurs, hors cache',
    series: top3(ctMem).map((s, i) => ({ name: NOMS[s.metric.name] || s.metric.name, color: `--series-${i + 1}`, points: s.points })),
    fmt: taille, axisFmt: taille,
  });
  lineChart($('#chart-ct-cpu'), {
    title: 'CPU des conteneurs', sub: 'Les trois plus gros consommateurs, en % d\'un vCPU',
    series: top3(ctCpu).map((s, i) => ({ name: NOMS[s.metric.name] || s.metric.name, color: `--series-${i + 1}`, points: s.points })),
    fmt: (x) => `${num(x, x < 10 ? 1 : 0)} %`,
  });

  // Conteneurs : mesures de la période et tendances
  const [ctCpuMoy, ctNet, ctIo, ctDebut, ctOom] = await Promise.all([
    prom(`sum by (name) (rate(container_cpu_usage_seconds_total{name!=""}[${r.seconds}s])) * 100`),
    prom(`sum by (name) (rate(container_network_receive_bytes_total{name!=""}[${r.seconds}s]) + rate(container_network_transmit_bytes_total{name!=""}[${r.seconds}s]))`),
    prom(`sum by (name) (rate(container_fs_reads_bytes_total{name!=""}[${r.seconds}s]) + rate(container_fs_writes_bytes_total{name!=""}[${r.seconds}s]))`),
    prom('max by (name) (container_start_time_seconds{name!=""})'),
    prom(`sum by (name) (increase(container_oom_events_total{name!=""}[${r.seconds}s]))`),
  ]);
  mat.direct = { cpu: parNom(ctCpuMoy, 'name'), net: parNom(ctNet, 'name'), io: parNom(ctIo, 'name'), debut: parNom(ctDebut, 'name'), oom: parNom(ctOom, 'name') };
  await tendances;
  renderConteneursMateriel();
  return resumeMateriel();
}

function renderConteneursMateriel() {
  const card = $('#ct-table');
  const d = mat.direct;
  if (!d) return;
  const f = TENDANCES[mat.fenetre];
  const periode = rangeKey === '7d' ? '7 jours' : rangeKey;
  card.replaceChildren();
  const noms = [...new Set([...Object.keys(d.cpu), ...Object.keys(mat.conteneurs)])];
  const ct = (c) => mat.conteneurs[c] || {};
  // Prévisions sûres seulement : une prévision peu sûre (peu d'historique) ne remonte pas en tête
  const sur = (r) => (r && r.niveau !== 'nodata' ? r.jours ?? Infinity : Infinity);
  const urgence = (c) => Math.min(sur(ct(c).mem), sur(ct(c).disque));
  noms.sort((a, b) => (urgence(a) - urgence(b)) || ((ct(b).mem?.actuel || 0) - (ct(a).mem?.actuel || 0)));
  const table = htmlEl('table', 'data-table tr-table ct-table', null, card);
  const tr = htmlEl('tr', null, null, htmlEl('thead', null, null, table));
  [['Conteneur'], [`CPU (${periode})`, 'col-cpu'], ['Mémoire'], [`Mémoire / jour (${f.label})`], ['Disque'], [`Disque / jour (${f.label})`],
    ['Saturation prévue'], [`Réseau (${periode})`, 'col-net'], [`E/S disque (${periode})`, 'col-io'], ['Démarré depuis', 'col-age']]
    .forEach(([h, cls]) => htmlEl('th', cls || null, h, tr));
  const body = htmlEl('tbody', null, null, table);
  const t = maintenant();
  for (const c of noms) {
    const { mem, disque } = ct(c);
    const row = htmlEl('tr', null, null, body);
    const nom = htmlEl('td', null, null, row);
    htmlEl('div', 'alert-name', NOMS[c] || c, nom);
    htmlEl('div', 'tk-meta', c, nom);
    if (d.oom[c] > 0) htmlEl('span', 'alert-tag warning', `${num(d.oom[c], 0)} OOM sur la période`, nom.firstChild);
    htmlEl('td', 'col-cpu', d.cpu[c] === undefined ? '—' : `${num(d.cpu[c], d.cpu[c] < 10 ? 1 : 0)} %`, row);
    for (const r of [mem, disque]) {
      htmlEl('td', null, r && r.actuel !== null ? taille(r.actuel) : '—', row);
      const pente = htmlEl('td', `tr-pente ${r ? r.etat : ''}`, null, row);
      if (!r || r.parJour === null) { pente.textContent = '—'; continue; }
      const a = htmlEl('button', 'lien-tendance', r.etat === 'stable' ? 'stable' : taille(r.parJour, true), pente);
      a.type = 'button';
      a.title = `${r.nom} : voir la projection (R² ${num(r.reg.r2, 2)})`;
      a.addEventListener('click', () => {
        mat.choix = r.cle; localStorage.setItem('sre-tendance-choix', r.cle); renderTendances();
        $('#chart-tr-detail').scrollIntoView({ behavior: 'smooth', block: 'center' });
      });
    }
    const sat = htmlEl('td', null, null, row);
    const pire = [mem, disque].filter((r) => r && r.jours !== null).sort(parUrgence)[0];
    if (pire) {
      badge(sat, pire.niveau, joursTexte(pire.jours));
      htmlEl('div', 'tk-meta', (pire === mem ? 'mémoire de la VM' : 'disque /') + (pire.niveau === 'nodata' ? ' · peu sûr' : ''), sat);
    } else sat.textContent = 'aucune';
    htmlEl('td', 'col-net', debit(d.net[c] ?? null), row);
    htmlEl('td', 'col-io', debit(d.io[c] ?? null), row);
    htmlEl('td', 'col-age', d.debut[c] ? depuisTexte(t - d.debut[c]) : '—', row);
  }
}

function marquerTendance() {
  document.querySelectorAll('[data-tendance]').forEach((b) => b.setAttribute('aria-checked', String(b.dataset.tendance === mat.fenetre)));
}

function initMateriel() {
  document.querySelectorAll('[data-tendance]').forEach((b) => b.addEventListener('click', async () => {
    if (mat.fenetre === b.dataset.tendance) return;
    mat.fenetre = b.dataset.tendance;
    localStorage.setItem('sre-tendance', mat.fenetre);
    marquerTendance();
    $('#tr-etat').textContent = 'Calcul…';
    await majTendances(true);
    renderConteneursMateriel();
  }));
  marquerTendance();
}

// --- Onglets ------------------------------------------------------------------------------
const ONGLETS = ['vue', 'alertes', 'materiel', 'tickets'];

function selectTab(nom, focus) {
  if (!ONGLETS.includes(nom)) nom = 'vue';
  for (const o of ONGLETS) {
    const btn = document.getElementById(`tab-${o}`);
    btn.setAttribute('aria-selected', String(o === nom));
    btn.tabIndex = o === nom ? 0 : -1;
    document.getElementById(`panel-${o}`).hidden = o !== nom;
  }
  if (focus) document.getElementById(`tab-${nom}`).focus();
  history.replaceState(null, '', nom === 'vue' ? location.pathname : `#${nom}`);
  $('.filters').hidden = nom === 'tickets'; // la période ne concerne pas les tickets
  // Les graphiques dessinés pendant que leur onglet était masqué n'avaient pas de largeur
  requestAnimationFrame(redrawAll);
  if (nom === 'alertes') pollAlertes();
  if (nom === 'tickets') pollTickets();
  if (nom === 'materiel') loadMateriel().catch((e) => showError($('#chart-hw-cpu'), 'CPU de la VM', e));
}

function initTabs() {
  for (const o of ONGLETS) {
    const btn = document.getElementById(`tab-${o}`);
    btn.addEventListener('click', () => selectTab(o));
    btn.addEventListener('keydown', (ev) => {
      const i = ONGLETS.indexOf(o);
      if (ev.key === 'ArrowRight') selectTab(ONGLETS[(i + 1) % ONGLETS.length], true);
      else if (ev.key === 'ArrowLeft') selectTab(ONGLETS[(i + ONGLETS.length - 1) % ONGLETS.length], true);
    });
  }
  window.addEventListener('hashchange', () => selectTab(location.hash.slice(1)));
  selectTab(location.hash.slice(1));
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

// --- Fraîcheur : âge de la dernière évaluation des règles SLO et des sondes ----------------
// Mesurés par Prometheus (time() - timestamp()), indépendants de l'horloge du poste. Donne
// aussi l'heure de Prometheus, référence des requêtes et des graphiques.
async function loadFraicheur() {
  const [horloge, regles, sondes] = await Promise.all([
    prom('vector(time())'),
    prom('time() - timestamp(slo_tr:infra_mesure:minutes)'),
    prom('max(time() - timestamp(probe_success{job=~"blackbox-http|blackbox-tcp"}))'),
  ]);
  if (horloge.length) ecartHorloge = Number(horloge[0].value[1]) - Date.now() / 1000;
  const age = scalar(regles);
  const ageSondes = scalar(sondes);
  const etat = age === null || age > PERDU_S ? 'perdu' : age > RETARD_S ? 'retard' : 'ok';
  const el = $('#fraicheur');
  el.className = `fraicheur ${etat === 'ok' ? '' : etat}`;
  el.replaceChildren();
  const texte = etat === 'perdu'
    ? (age === null ? 'SLO temps réel : aucune mesure depuis plus de 5 min' : `SLO temps réel : dernière mesure il y a ${duration(age / 60)}`)
    : `SLO calculé il y a ${num(age, 0)} s${ageSondes === null ? '' : ` · sondes de moins de ${num(Math.ceil(ageSondes), 0)} s`}`;
  badge(el, etat === 'ok' ? 'good' : etat === 'retard' ? 'warning' : 'critical', texte);
  el.title = 'Âge de la dernière évaluation des règles slo-temps-reel.yml (toutes les 15 s) et de la plus ancienne des dernières sondes Blackbox, mesuré par Prometheus';
  return { etat, age };
}

function setGlobalStatus({ alerts, categories, infra, chaos, fraicheur, materiel }) {
  let level = 'good';
  let label = `Infrastructure opérationnelle : les 20 conteneurs répondent en moins de ${seuilTexte()}`;
  const critical = alerts.filter((a) => a.labels.severity === 'critical').length;
  const down = Math.max(categories.down, infra.injoignables);
  if (down > 0 || critical > 0) {
    level = 'critical';
    label = down > 0 ? `Infrastructure en défaut : ${defautTexte(down, Math.min(down, infra.lents || 0))}` : `Incident : ${critical} alerte(s) critique(s)`;
  } else if (infra.restant !== null && infra.restant <= 0) {
    level = 'warning';
    label = 'Budget de l\'infrastructure épuisé';
  } else if (infra.burn1h > 1 && infra.burn5m > 1) {
    // Même logique que l'alerte SLOInfraBudgetBrule : les deux fenêtres doivent brûler
    level = 'warning';
    label = 'Budget de l\'infrastructure consommé trop vite';
  } else if (categories.sousObjectif > 0) {
    level = 'warning';
    label = `${categories.sousObjectif} catégorie(s) sous l'objectif de 30 jours`;
  } else if (materiel && materiel.critiques.length) {
    // Prévision de saturation à moins de 7 jours (onglet Matériel)
    const r = materiel.critiques[0];
    level = 'warning';
    label = `${r.nom} : saturation prévue dans ${joursTexte(r.jours)}`;
  } else if (alerts.length > 0) {
    level = 'warning';
    label = `${alerts.length} alerte(s) à surveiller`;
  }
  if (chaos && level === 'good') { level = 'serious'; label = 'Test de panne en cours'; }
  // Chiffres périmés : ne pas afficher « opérationnel » sur la foi d'anciennes mesures
  if (fraicheur.etat !== 'ok' && level !== 'critical') {
    level = fraicheur.etat === 'perdu' ? 'serious' : 'warning';
    label = fraicheur.etat === 'perdu' ? 'Mesure du SLO interrompue : chiffres non fiables'
      : `Mesure du SLO en retard (${num(fraicheur.age, 0)} s)`;
  }
  const pill = $('#global-status');
  pill.className = `status-pill ${level}`;
  const icon = pill.querySelector('.status-icon');
  icon.className = `status-icon ${level}`;
  icon.textContent = STATUS[level].icon;
  pill.querySelector('.status-text').textContent = label;
}

// --- Actualisation -------------------------------------------------------------------
// Toutes les 15 s : SLO, catégories, infrastructure, historique des alertes. Les alertes en
// cours ont leur propre rythme (pollAlertes, 2 s) et mettent à jour l'état général dès qu'elles
// changent, sans attendre la prochaine actualisation.
let refreshing = false;
let dernierEtat = null; // derniers résultats de l'actualisation à 15 s, pour l'état général

function majStatutGlobal() {
  if (dernierEtat) setGlobalStatus({ alerts: alertesActives(), ...dernierEtat });
}

async function refresh() {
  if (refreshing) return;
  refreshing = true;
  document.body.classList.add('loading'); // les graphiques gardent leur rendu, en transparence
  const safe = (p, card, title) => p.catch((e) => { if (card) showError(card, title, e); return null; });
  // D'abord l'heure de Prometheus et la fraîcheur : toutes les requêtes suivantes s'y réfèrent
  const fraicheur = await loadFraicheur().catch((e) => {
    console.warn('Fraîcheur', e);
    $('#fraicheur').className = 'fraicheur perdu';
    $('#fraicheur').textContent = 'Prometheus injoignable';
    return { etat: 'perdu', age: null };
  });
  const [categories, infra, chaos, , , materiel] = await Promise.all([
    safe(loadCategories(), $('#categories'), 'SLO par catégorie'),
    safe(loadInfraSlo(), $('#chart-budget'), 'Budget d\'erreur restant'),
    safe(loadChaos(), null),
    safe(loadInfra(), $('#chart-vm'), 'CPU et mémoire de la VM'),
    safe(loadAlertesHistorique(), $('#chart-alerts'), 'Alertes déclenchées dans le temps'),
    safe(loadMateriel(), $('#chart-hw-cpu'), 'CPU de la VM'),
  ]);
  dernierEtat = {
    categories: categories || { down: 0, sousObjectif: 0 },
    infra: infra || { restant: null, burn1h: null, burn5m: null, injoignables: 0, lents: 0 },
    chaos: !!chaos,
    fraicheur,
    materiel,
  };
  majStatutGlobal();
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
initLogs();
initTickets();
initMateriel();
initTabs();
selectRange(rangeKey);
pollAlertes();
pollTickets(); // aussi hors de l'onglet : son libellé porte le nombre de tickets ouverts
setInterval(refresh, REFRESH_MS);
setInterval(pollAlertes, ALERTES_MS);
setInterval(pollTickets, TICKETS_MS);
// Onglet du navigateur de nouveau visible : alertes et tickets tout de suite (en arrière-plan, pas d'interrogation)
document.addEventListener('visibilitychange', () => { if (!document.hidden) { pollAlertes(); pollTickets(); } });
