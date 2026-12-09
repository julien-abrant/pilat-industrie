/* Tableau de bord SRE de SRV-PILAT.
 *
 * Le SLO vient des règles apps/prometheus/rules/slo-temps-reel.yml (séries slo_tr:*),
 * recalculées toutes les 15 s, et non de slo-infra.yml (budget et SLI 30 j toutes les
 * 5 min, gardé pour les alertes et Grafana). Points de fiabilité :
 *   - la fraîcheur des données, affichée et prise en compte dans l'état général ;
 *   - les chiffres d'une section viennent d'une seule requête (même évaluation des règles),
 *     et l'heure de référence est celle de Prometheus, pas celle du poste.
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

function setGlobalStatus({ alerts, categories, infra, chaos, fraicheur }) {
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
let refreshing = false;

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
  const [alerts, categories, infra, chaos] = await Promise.all([
    safe(loadAlerts(), $('#alerts-list'), 'Alertes actives'),
    safe(loadCategories(), $('#categories'), 'SLO par catégorie'),
    safe(loadInfraSlo(), $('#chart-budget'), 'Budget d\'erreur restant'),
    safe(loadChaos(), null),
    safe(loadInfra(), $('#chart-vm'), 'CPU et mémoire de la VM'),
  ]);
  setGlobalStatus({
    alerts: alerts || [],
    categories: categories || { down: 0, sousObjectif: 0 },
    infra: infra || { restant: null, burn1h: null, burn5m: null, injoignables: 0, lents: 0 },
    chaos: !!chaos,
    fraicheur,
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
initLogs();
selectRange(rangeKey);
setInterval(refresh, REFRESH_MS);
