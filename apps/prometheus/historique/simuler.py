"""Historique simulé de SRV-PILAT : 90 jours de métriques réalistes pour Prometheus.

Deux étapes, lancées par historique-simule.sh (voir docs/sre-dashboard.md) :

  python3 simuler.py capturer --prometheus URL --sortie etat.json
      Lit dans Prometheus les séries réelles (labels exacts, valeurs actuelles des
      compteurs) pour que l'historique simulé se raccorde aux données en direct.

  python3 simuler.py generer --etat etat.json --sortie DOSSIER [--jours 90]
      Écrit un fichier OpenMetrics par jour, à importer avec
      promtool tsdb create-blocks-from openmetrics.

Séries simulées : celles du tableau de bord SRE (trafic, erreurs et latence de
demo-flask, sondes Blackbox HTTP et TCP, up des cibles, CPU, mémoire et disque de la VM,
CPU des conteneurs), la série ALERTS, et les séries enregistrées des SLO
(rules/slo-infra.yml), recalculées minute par minute à partir des sondes simulées : sans
elles, les courbes de budget et de burn rate ne commenceraient qu'à l'import.
Le scénario d'incidents est la liste INCIDENTS ci-dessous. Bibliothèque standard seule,
résultat reproductible (graine fixe).
"""
import argparse
import json
import math
import os
import random
import re
import sys
import urllib.parse
import urllib.request
import uuid
from array import array
from datetime import datetime, timedelta, timezone
from zoneinfo import ZoneInfo

PARIS = ZoneInfo("Europe/Paris")
PAS = 60                      # une valeur par minute
OBJECTIF = 0.999
BUDGET_TOTAL = (1 - OBJECTIF) * 43200
LE = [0, 5, 10, 25, 50, 75, 100, 250, 500, 750, 1000, 2500, 5000, 7500, 10000]

# --- SLO : doivent suivre rules/slo-infra.yml -----------------------------------------
# Catégorie de chaque conteneur (table label_replace des règles, category de terraform/app-*.tf)
CATEGORIES = {
    "Applications": ["pilat-web", "portail", "demo-flask"],
    "Supervision": ["prometheus", "alertmanager", "grafana", "mailpit", "sre-dashboard", "uptime-kuma"],
    "Collecte": ["alloy", "blackbox-exporter", "cadvisor", "nginx-exporter", "node-exporter", "otel-collector"],
    "Stockage": ["loki", "tempo"],
    "Outils IT": ["glpi", "glpi-db"],
    "Tests": ["toxiproxy"],
}
# Collecteurs sans sonde : leur disponibilité est le up de leur job (job -> conteneur)
COLLECTE_JOBS = {"node": "node-exporter", "cadvisor": "cadvisor", "nginx": "nginx-exporter",
                 "otel-collector": "otel-collector", "alloy": "alloy", "blackbox-exporter": "blackbox-exporter"}
SONDES_JOBS = 'job=~"blackbox-http|blackbox-tcp"'
# Au-delà de cette durée, une sonde réussie compte comme un échec (slo_tr:latence_seuil:secondes)
LATENCE_SEUIL = 1.0


def conteneur_de(instance):
    """Nom du conteneur dans une instance (même expression régulière que les règles)."""
    m = re.match(r"(?:https?://)?([^:/]+)", instance)
    return m.group(1) if m else instance

# --- Scénario ------------------------------------------------------------------------
# jour = jours avant la fin, heure = heure de Paris, duree en minutes.
# Effets possibles : erreurs (part de 503), latence (multiplicateur), lent (/slow seul),
# sondes (cibles en échec), cpu (part occupée), charge (multiplicateur de trafic),
# conteneurs ({nom: cœurs}), site_lent (secondes), redemarre (nouveau processus demo-flask).
INCIDENTS = [
    dict(jour=86, heure="10:20", duree=14, titre="Déploiement v1.4 raté, retour arrière",
         erreurs=1.0, sondes=["http://demo-flask:5000/health"], redemarre=True),
    dict(jour=79, heure="02:40", duree=45, titre="Sauvegarde nocturne de la base GLPI : CPU saturé",
         cpu=0.92, latence=3.0, conteneurs={"glpi-db": 3.2}),
    dict(jour=71, heure="14:05", duree=27, titre="Mise à jour de GLPI : GLPI injoignable",
         sondes=["http://glpi/"]),
    dict(jour=63, heure="09:40", duree=25, titre="Fuite mémoire de demo-flask, redémarrage",
         erreurs=0.08, latence=2.0, fuite_memoire=True),
    dict(jour=54, heure="16:30", duree=30, titre="Test de charge k6 (scénario stress)",
         charge=6.0, latence=4.0, erreurs=0.003, cpu=0.70, conteneurs={"demo-flask": 0.9}),
    dict(jour=47, heure="01:15", duree=540, titre="Logs en boucle : disque presque plein",
         disque=0.875, conteneurs={"loki": 0.45, "alloy": 0.35}),
    dict(jour=33, heure="11:15", duree=5, titre="Hôte Docker figé (disque Hyper-V saturé) : tout est injoignable",
         erreurs=1.0, sondes="toutes"),
    dict(jour=24, heure="15:50", duree=300, titre="Régression de latence après déploiement v1.7",
         lent=2.2, latence=1.6, erreurs=0.008, redemarre=True),
    dict(jour=12, heure="08:55", duree=16, titre="Base de sessions saturée : 503 sur un quart des requêtes",
         erreurs=0.25),
    dict(jour=5, heure="13:30", duree=9, titre="Site Pilat lent (cache nginx vidé)", site_lent=1.6),
    dict(jour=2, heure="22:10", duree=4, titre="Redémarrage de Loki pour mise à jour",
         sondes=["http://loki:3100/ready"]),
]
DEPLOIEMENTS = [75, 40, 17]   # mises en production de routine (nouveau processus demo-flask)


# --- Capture des séries réelles -----------------------------------------------------------
def requete(base, chemin, **params):
    url = f"{base}{chemin}?{urllib.parse.urlencode(params, doseq=True)}"
    with urllib.request.urlopen(url, timeout=30) as r:
        return json.load(r)["data"]


def capturer(args):
    p = args.prometheus
    q = lambda expr: requete(p, "/api/v1/query", query=expr)["result"]
    serie = lambda m: requete(p, "/api/v1/series", **{"match[]": m, "start": int(datetime.now().timestamp()) - 900})
    etat = {"fin": int(datetime.now(timezone.utc).timestamp()) // PAS * PAS}

    http = serie('http_server_duration_milliseconds_count{exported_job="demo-flask"}')
    base = dict(http[0]) if http else {"exported_job": "demo-flask", "instance": "otel-collector:8889", "job": "otel-collector"}
    for k in ("__name__", "exported_instance", "http_target", "http_status_code", "http_host", "net_host_name", "http_method"):
        base.pop(k, None)
    etat["http_labels"] = base

    sondes = q(f"avg_over_time(probe_duration_seconds{{{SONDES_JOBS}}}[1h])")
    etat["sondes"] = {r["metric"]["instance"]: float(r["value"][1]) for r in sondes}
    etat["sondes_job"] = {r["metric"]["instance"]: r["metric"]["job"] for r in sondes}
    etat["up"] = [{k: v for k, v in r["metric"].items() if k != "__name__"} for r in q("up")]
    etat["cpu"] = [{"labels": {k: v for k, v in r["metric"].items() if k != "__name__"}, "valeur": float(r["value"][1])}
                   for r in q("node_cpu_seconds_total")]
    etat["boot"] = float(q("node_boot_time_seconds")[0]["value"][1])
    etat["mem_total"] = float(q("node_memory_MemTotal_bytes")[0]["value"][1])
    etat["mem_utilise"] = 1 - float(q("node_memory_MemAvailable_bytes / node_memory_MemTotal_bytes")[0]["value"][1])
    fs = q('node_filesystem_size_bytes{mountpoint="/"}')[0]
    etat["fs_labels"] = {k: v for k, v in fs["metric"].items() if k != "__name__"}
    etat["fs_taille"] = float(fs["value"][1])
    etat["fs_utilise"] = 1 - float(q('node_filesystem_avail_bytes{mountpoint="/"} / node_filesystem_size_bytes{mountpoint="/"}')[0]["value"][1])

    debuts = {r["metric"]["name"]: float(r["value"][1]) for r in q('container_start_time_seconds{name!=""}')}
    taux = {json.dumps(r["metric"], sort_keys=True): float(r["value"][1])
            for r in q('rate(container_cpu_usage_seconds_total{name!=""}[30m])')}
    etat["conteneurs"] = []
    for r in q('container_cpu_usage_seconds_total{name!=""}'):
        labels = {k: v for k, v in r["metric"].items() if k != "__name__"}
        etat["conteneurs"].append({
            "labels": labels, "valeur": float(r["value"][1]),
            "debut": debuts.get(labels["name"], etat["fin"] - 3600),
            "taux": taux.get(json.dumps(labels, sort_keys=True), 0.002),
        })
    with open(args.sortie, "w", encoding="utf-8") as f:
        json.dump(etat, f, ensure_ascii=False, indent=1)
    print(f"capturé : {len(etat['cpu'])} séries CPU, {len(etat['conteneurs'])} conteneurs, "
          f"{len(etat['sondes'])} sondes, {len(etat['up'])} cibles")


# --- Outils de simulation -----------------------------------------------------------------
def phi(x):
    return 0.5 * (1 + math.erf(x / math.sqrt(2)))


def cdf_lognormale(mediane, sigma):
    return lambda x: 0.0 if x <= 0 else phi((math.log(x) - math.log(mediane)) / sigma)


def cdf_uniforme(a, b):
    return lambda x: min(1.0, max(0.0, (x - a) / (b - a)))


def bruit_lisse(rng, n, ecart, inertie=0.97):
    """Bruit rouge : varie lentement, comme une vraie mesure."""
    out, v = array("d", bytes(8 * n)), 0.0
    for i in range(n):
        v = inertie * v + rng.gauss(0, ecart) * math.sqrt(1 - inertie ** 2)
        out[i] = v
    return out


def profil_trafic(dt):
    """Activité relative selon l'heure de Paris : journées de bureau, nuits calmes."""
    h = dt.hour + dt.minute / 60
    if dt.weekday() >= 5:
        return 0.30 + 0.12 * math.exp(-((h - 15) / 4) ** 2)
    jour = 0.25 + 0.75 * (1 / (1 + math.exp(-(h - 8.3) * 2.2))) * (1 / (1 + math.exp((h - 18.8) * 1.8)))
    return jour * (1 - 0.18 * math.exp(-((h - 12.7) / 0.7) ** 2))   # creux du déjeuner


def labels_str(d):
    def esc(v):
        return str(v).replace("\\", "\\\\").replace('"', '\\"').replace("\n", "\\n")
    return ",".join(f'{k}="{esc(v)}"' for k, v in sorted(d.items()))


# --- Génération ---------------------------------------------------------------------------
def generer(args):
    with open(args.etat, encoding="utf-8") as f:
        etat = json.load(f)
    rng = random.Random(20261207)
    fin = etat["fin"]
    n = args.jours * 1440
    debut = fin - n * PAS
    ts = [debut + (i + 1) * PAS for i in range(n)]       # la dernière minute tombe sur fin
    heure = [datetime.fromtimestamp(t, PARIS) for t in ts]
    jour_fin = datetime.fromtimestamp(fin, PARIS)

    # Fenêtres des incidents, en indices de minute
    def index_de(inc):
        hh, mm = map(int, inc["heure"].split(":"))
        d = (jour_fin - timedelta(days=inc["jour"])).replace(hour=hh, minute=mm, second=0, microsecond=0)
        i = int((d.timestamp() - ts[0]) // PAS)
        return i, min(n, i + inc["duree"])
    fenetres = [(f, inc) for inc in INCIDENTS for f in [index_de(inc)] if 0 <= f[0] < n]   # hors période : ignoré

    # Effets minute par minute
    erreurs = array("d", bytes(8 * n)); latence = array("d", [1.0] * n); lent = array("d", [1.0] * n)
    charge = array("d", [1.0] * n); cpu_force = array("d", bytes(8 * n)); site_lent = array("d", bytes(8 * n))
    disque_cible = array("d", bytes(8 * n)); sondes_ko = [set() for _ in range(n)]
    tout_ko = bytearray(n)   # hôte figé : même les collecteurs ne répondent plus
    conteneurs_extra = [dict() for _ in range(n)]
    redemarrages = []
    for (i0, i1), inc in fenetres:
        for i in range(i0, i1):
            erreurs[i] = max(erreurs[i], inc.get("erreurs", 0))
            latence[i] = max(latence[i], inc.get("latence", 1))
            lent[i] = max(lent[i], inc.get("lent", 1))
            charge[i] = max(charge[i], inc.get("charge", 1))
            cpu_force[i] = max(cpu_force[i], inc.get("cpu", 0))
            site_lent[i] = max(site_lent[i], inc.get("site_lent", 0))
            s = inc.get("sondes")
            if s:
                sondes_ko[i].update(etat["sondes"] if s == "toutes" else s)
                tout_ko[i] |= s == "toutes"
            for nom, coeurs in inc.get("conteneurs", {}).items():
                conteneurs_extra[i][nom] = coeurs
        if "disque" in inc:   # remplissage progressif puis nettoyage brutal
            for i in range(i0, i1):
                disque_cible[i] = inc["disque"] * min(1.0, (i - i0 + 1) / (0.85 * (i1 - i0)))
        if inc.get("redemarre"):
            redemarrages += [i0, i1]
        if inc.get("fuite_memoire"):
            redemarrages.append(i1)
    for j in DEPLOIEMENTS:
        redemarrages.append(int((jour_fin - timedelta(days=j)).replace(hour=11, minute=0).timestamp() - ts[0]) // PAS)
    redemarrages = sorted(set(r for r in redemarrages if 0 < r < n))

    # Fuite mémoire : la mémoire utilisée grimpe pendant 2 jours avant l'incident
    fuite = array("d", bytes(8 * n))
    for (i0, i1), inc in fenetres:
        if inc.get("fuite_memoire"):
            duree = 2 * 1440
            for i in range(max(0, i1 - duree), i1):
                fuite[i] = 0.58 * ((i - (i1 - duree)) / duree) ** 1.6

    # --- Trafic de demo-flask ---------------------------------------------------------
    croissance = [0.86 + 0.14 * i / n for i in range(n)]
    bruit_t = bruit_lisse(rng, n, 0.07)
    profil_fin = profil_trafic(heure[-1])
    activite = [max(0.05, profil_trafic(heure[i]) / profil_fin * croissance[i] * (1 + bruit_t[i]) * charge[i]) for i in range(n)]

    def poisson(lam):
        if lam < 30:
            l, k, p = math.exp(-lam), 0, 1.0
            while True:
                p *= rng.random()
                if p < l:
                    return k
                k += 1
        return max(0, round(rng.gauss(lam, math.sqrt(lam))))

    # requêtes par minute et par route (taux actuel du générateur : 0,44 req/s, 80 % /, 20 % /slow)
    routes = {
        "/": [poisson(0.355 * 60 * a) for a in activite],
        "/slow": [poisson(0.089 * 60 * a) for a in activite],
        "/health": [5] * n,                                    # Blackbox toutes les 15 s + Uptime Kuma
        "/error": [poisson(0.444 * 60 * a * 0.0005) for a in activite],
    }
    # Distributions de latence (ms)
    def cdf(route, i):
        m = latence[i]
        if route == "/slow":
            return cdf_uniforme(500 * lent[i] * m ** 0.3, 2000 * lent[i] * m ** 0.3), 1250 * lent[i] * m ** 0.3
        med = {"/": 2.4, "/health": 0.9, "/error": 2.0}[route] * m
        s = 0.55
        return cdf_lognormale(med, s), med * math.exp(s * s / 2)
    cdf_503 = (cdf_lognormale(0.8, 0.4), 0.8 * math.exp(0.08))

    # Processus demo-flask successifs (un identifiant par démarrage)
    bornes = [0] + redemarrages + [n]
    processus = [(bornes[k], bornes[k + 1], str(uuid.UUID(int=rng.getrandbits(128), version=4)))
                 for k in range(len(bornes) - 1)]

    hl = etat["http_labels"]
    series_http = []   # (labels, tableau cumulé par minute ou None avant la 1re requête)
    for i0, i1, ident in processus:
        cumul = {}   # (route, code) -> [count, sum, [buckets]]
        lignes = {}  # (route, code) -> liste de (i, count, sum, buckets)
        for i in range(i0, i1):
            for route, flux in routes.items():
                nb = flux[i]
                if nb == 0 and route != "/health":
                    continue
                ko = sum(1 for _ in range(nb) if rng.random() < erreurs[i]) if erreurs[i] else 0
                code_ok = "500" if route == "/error" else "200"
                for code, nbc, (f, moy) in ((code_ok, nb - ko, cdf(route, i)), ("503", ko, cdf_503)):
                    if nbc == 0 and (route, code) not in cumul:
                        continue
                    c = cumul.setdefault((route, code), [0.0, 0.0, [0.0] * len(LE)])
                    c[0] += nbc
                    c[1] += nbc * moy
                    for k, le in enumerate(LE):
                        c[2][k] += nbc * f(le)
            for cle, c in cumul.items():
                lignes.setdefault(cle, []).append((i, c[0], c[1], [round(b) for b in c[2]]))
        for (route, code), pts in lignes.items():
            hote = "demo-flask:5000" if route == "/health" else "127.0.0.1:5000"
            lab = dict(hl, exported_instance=ident, http_target=route, http_status_code=code,
                       http_host=hote, net_host_name=hote, http_method="GET")
            series_http.append((lab, pts))

    # Sonde de demo-flask : elle subit aussi les 503 de demo-flask (une sonde par minute simulée)
    SONDE_FLASK = "http://demo-flask:5000/health"
    sonde_flask = [0.0 if SONDE_FLASK in sondes_ko[i] or (erreurs[i] and rng.random() < erreurs[i]) else 1.0
                   for i in range(n)]

    def fenetre(tab, w):
        """Somme glissante sur w minutes."""
        out, s = array("d", bytes(8 * n)), 0.0
        for i in range(n):
            s += tab[i]
            if i >= w:
                s -= tab[i - w]
            out[i] = s
        return out


    # --- VM : CPU, mémoire, disque -----------------------------------------------------
    bruit_c = bruit_lisse(rng, n, 0.006, 0.9)
    occupe = [cpu_force[i] or min(0.97, max(0.01, 0.022 + 0.018 * activite[i] + bruit_c[i])) for i in range(n)]
    nb_cpu = len({s["labels"]["cpu"] for s in etat["cpu"]}) or 4
    part_mode = {"user": 0.62, "system": 0.29, "softirq": 0.04, "iowait": 0.05}
    bruit_m = bruit_lisse(rng, n, 0.012, 0.995)
    mem = [min(0.97, etat["mem_utilise"] + 0.03 * (activite[i] - 1) + bruit_m[i] + fuite[i]) for i in range(n)]
    fs_debut = max(0.05, etat["fs_utilise"] - 0.045)
    fs = [max(fs_debut + (etat["fs_utilise"] - fs_debut) * i / n, disque_cible[i]) for i in range(n)]

    def compteur(increments, valeur_fin, depuis_ts):
        """Compteur cumulé : repart de zéro au démarrage réel (depuis_ts) et finit sur la valeur actuelle."""
        k = max(0, min(n, int((depuis_ts - ts[0]) // PAS) + 1))
        apres = sum(increments[k:]) or 1.0
        echelle = valeur_fin / apres if k < n else 1.0
        out, v = array("d", bytes(8 * n)), 3.0e5 * increments[0] if k > 0 else 0.0
        for i in range(n):
            if i == k:
                v = 0.0
            v += increments[i] * (echelle if i >= k else 1.0)
            out[i] = v
        return out

    series_cpu = []
    for s in etat["cpu"]:
        mode, c = s["labels"]["mode"], int(s["labels"].get("cpu", 0))
        decale = 1 + 0.08 * math.sin(c * 1.7)
        if mode == "idle":
            inc = [PAS * (1 - min(0.99, occupe[i] * decale)) for i in range(n)]
        else:
            p = part_mode.get(mode, 0.0)
            inc = [PAS * occupe[i] * decale * p for i in range(n)]
        series_cpu.append((s["labels"], compteur(inc, s["valeur"], etat["boot"])))

    series_conteneurs = []
    lie_trafic = {"demo-flask", "otel-collector", "tempo", "pilat-web", "nginx-exporter"}
    for s in etat["conteneurs"]:
        nom = s["labels"]["name"]
        base = max(0.0005, s["taux"])
        bruit = bruit_lisse(rng, n, 0.15, 0.98)
        inc = []
        for i in range(n):
            r = base * (activite[i] if nom in lie_trafic else 1.0) * max(0.2, 1 + bruit[i])
            r = max(r, conteneurs_extra[i].get(nom, 0))
            inc.append(PAS * r)
        series_conteneurs.append((s["labels"], compteur(inc, s["valeur"], s["debut"])))

    # --- Sondes Blackbox ---------------------------------------------------------------
    series_sondes = []
    for inst, duree in etat["sondes"].items():
        # la sonde de demo-flask subit aussi ses 503 (tirée plus haut)
        succes = sonde_flask if inst == SONDE_FLASK else [0.0 if inst in sondes_ko[i] else 1.0 for i in range(n)]
        bruit = bruit_lisse(rng, n, 0.22, 0.8)
        d = []
        for i in range(n):
            v = duree * math.exp(bruit[i]) * (latence[i] ** 0.5 if cpu_force[i] else 1.0)
            if inst == "http://pilat-web/" and site_lent[i]:
                v = site_lent[i] * (1 + 0.1 * rng.random())
            if not succes[i]:
                v = 0.0004 + 0.0004 * rng.random()          # connexion refusée : échec immédiat
            d.append(v)
        lab = {"instance": inst, "job": etat.get("sondes_job", {}).get(inst, "blackbox-http")}
        series_sondes.append(("probe_success", lab, succes))
        series_sondes.append(("probe_duration_seconds", lab, d))

    # --- up des cibles : 0 quand leur conteneur ne répond pas -------------------------
    # Collecteurs et jobs de sondes (l'instance y est l'URL sondée : c'est blackbox-exporter
    # qui répond) ne tombent que si tout l'hôte est figé.
    hotes_ko = [{conteneur_de(s) for s in ko} if ko else () for ko in sondes_ko]
    series_up = []
    for lab in etat.get("up", []):
        job, h = lab.get("job", ""), conteneur_de(lab.get("instance", ""))
        independant = job in COLLECTE_JOBS or job.startswith("blackbox-")
        series_up.append((lab, [0.0 if tout_ko[i] or (not independant and h in hotes_ko[i]) else 1.0
                                for i in range(n)]))

    # --- Séries enregistrées des SLO (rules/slo-infra.yml), minute par minute -----------
    # Disponibilité d'un conteneur : sa sonde (HTTP ou TCP) réussie en moins de LATENCE_SEUIL,
    # sinon le up de son job.
    durees = {lab["instance"]: vals for nom, lab, vals in series_sondes if nom == "probe_duration_seconds"}
    dispo, lent = {}, {}
    for nom, lab, vals in series_sondes:
        if nom == "probe_success":
            c = conteneur_de(lab["instance"])
            d = durees[lab["instance"]]
            a_temps = [s if t <= LATENCE_SEUIL else 0.0 for s, t in zip(vals, d)]
            dispo[c] = a_temps if c not in dispo else [max(a, b) for a, b in zip(dispo[c], a_temps)]
            lent[c] = [1.0 if s and t > LATENCE_SEUIL else 0.0 for s, t in zip(vals, d)]
    par_up = {}
    for lab, vals in series_up:
        c = COLLECTE_JOBS.get(lab.get("job"))
        if c:
            par_up[c] = vals if c not in par_up else [max(a, b) for a, b in zip(par_up[c], vals)]
    for c, vals in par_up.items():
        dispo.setdefault(c, vals)
    categorie_de = {c: cat for cat, cs in CATEGORIES.items() for c in cs}

    def moyenne_glissante(tab, w):
        s = fenetre(tab, w)
        return array("d", (s[i] / min(i + 1, w) for i in range(n)))

    def slo_ensemble(prefixe, labels, conteneurs):
        """Séries d'un ensemble de conteneurs (infra ou catégorie) : en défaut dès qu'un tombe."""
        cols = [dispo[c] for c in conteneurs]
        r1m = array("d", map(min, *cols)) if len(cols) > 1 else array("d", cols[0])
        sli5, sli1h, sli30 = (moyenne_glissante(r1m, w) for w in (5, 60, 43200))
        conso = fenetre(array("d", (1 - v for v in r1m)), 43200)
        restant = array("d", (BUDGET_TOTAL - c for c in conso))
        ko = array("d", (sum(1 for col in cols if col[i] == 0) for i in range(n)))
        lents = array("d", (sum(lent[c][i] for c in conteneurs if c in lent) for i in range(n)))
        burn = lambda sli: array("d", ((1 - s) / (1 - OBJECTIF) for s in sli))
        out = [
            (f"slo:{prefixe}_disponible:ratio_rate1m", r1m),
            (f"slo:{prefixe}_conteneurs:suivis", array("d", [len(cols)]) * n),
            (f"slo:{prefixe}_conteneurs:injoignables", ko),
            (f"slo:{prefixe}_sli:ratio_rate5m", sli5),
            (f"slo:{prefixe}_sli:ratio_rate1h", sli1h),
            (f"slo:{prefixe}_burn_rate:5m", burn(sli5)),
            (f"slo:{prefixe}_burn_rate:1h", burn(sli1h)),
            (f"slo:{prefixe}_sli:ratio_rate30d", sli30),
            (f"slo:{prefixe}_budget_consomme:minutes", conso),
            (f"slo:{prefixe}_budget_restant:minutes", restant),
            (f"slo:{prefixe}_budget_restant:ratio", array("d", (r / BUDGET_TOTAL for r in restant))),
        ]
        # Calcul temps réel (rules/slo-temps-reel.yml) : mêmes valeurs, à la minute. Les sommes
        # sur 30 jours lisent slo_tr:*_defaut et *_mesure : un échantillon par minute vaut 1 min.
        mesure30 = array("d", (min(i + 1, 43200) for i in range(n)))
        out += [
            (f"slo_tr:{prefixe}_defaut:minutes", array("d", (1 - v for v in r1m))),
            (f"slo_tr:{prefixe}_mesure:minutes", array("d", [1.0]) * n),
            (f"slo_tr:{prefixe}_conteneurs:suivis", array("d", [len(cols)]) * n),
            (f"slo_tr:{prefixe}_conteneurs:injoignables", ko),
            (f"slo_tr:{prefixe}_conteneurs:lents", lents),
            (f"slo_tr:{prefixe}_sli:ratio_5m", sli5),
            (f"slo_tr:{prefixe}_sli:ratio_1h", sli1h),
            (f"slo_tr:{prefixe}_sli:ratio_30d", array("d", (1 - c / m for c, m in zip(conso, mesure30)))),
            (f"slo_tr:{prefixe}_burn_rate:5m", burn(sli5)),
            (f"slo_tr:{prefixe}_burn_rate:1h", burn(sli1h)),
            (f"slo_tr:{prefixe}_budget_consomme:minutes", conso),
            (f"slo_tr:{prefixe}_mesure_30j:minutes", mesure30),
            (f"slo_tr:{prefixe}_budget_restant:minutes", restant),
            (f"slo_tr:{prefixe}_budget_restant:ratio", array("d", (r / BUDGET_TOTAL for r in restant))),
        ]
        return [(nom, labels, vals) for nom, vals in out]

    series_slo = [("slo:infra:objectif", {}, array("d", [OBJECTIF]) * n),
                  ("slo:infra_budget_total:minutes", {}, array("d", [BUDGET_TOTAL]) * n),
                  ("slo_tr:objectif", {}, array("d", [OBJECTIF]) * n),
                  ("slo_tr:budget_total:minutes", {}, array("d", [BUDGET_TOTAL]) * n),
                  ("slo_tr:latence_seuil:secondes", {}, array("d", [LATENCE_SEUIL]) * n)]
    for c in sorted(dispo):
        lab = {"conteneur": c, "categorie": categorie_de.get(c, "Autres")}
        series_slo.append(("slo:conteneur:up", lab, dispo[c]))
        series_slo.append(("slo:conteneur_disponible:ratio_rate1m", lab, dispo[c]))
    series_slo += slo_ensemble("infra", {}, sorted(dispo))
    for cat in sorted({categorie_de.get(c, "Autres") for c in dispo}):
        series_slo += slo_ensemble("categorie", {"categorie": cat},
                                   [c for c in sorted(dispo) if categorie_de.get(c, "Autres") == cat])
    slo = {(nom, lab.get("categorie")): vals for nom, lab, vals in series_slo}

    # --- Alertes (série ALERTS), mêmes conditions et durées « for » que les règles -----------
    alertes = []
    def regle(nom, cond, pour, labels):
        etat_a, depuis = [None] * n, None
        for i in range(n):
            if cond(i):
                depuis = i if depuis is None else depuis
                etat_a[i] = "firing" if i - depuis >= pour else "pending"
            else:
                depuis = None
        for st in ("pending", "firing"):
            pts = [1.0 if e == st else None for e in etat_a]
            if any(p is not None for p in pts):
                alertes.append((dict(labels, alertname=nom, alertstate=st), pts))
    for inst in etat["sondes"]:
        regle("SondeHTTPEnEchec", lambda i, x=inst: x in sondes_ko[i], 2,
              {"instance": inst, "job": etat.get("sondes_job", {}).get(inst, "blackbox-http"), "severity": "critical"})
    for lab, vals in series_up:
        regle("CibleInjoignable", lambda i, v=vals: v[i] == 0, 2, dict(lab, severity="critical"))
    b1h, b5 = slo[("slo:infra_burn_rate:1h", None)], slo[("slo:infra_burn_rate:5m", None)]
    regle("SLOInfraBudgetBrule", lambda i: b1h[i] > 14.4 and b5[i] > 14.4, 1,
          {"severity": "critical", "slo": "infra-disponibilite"})
    r_infra = slo[("slo:infra_budget_restant:minutes", None)]
    regle("SLOInfraBudgetEpuise", lambda i: r_infra[i] <= 0, 5, {"severity": "warning", "slo": "infra-disponibilite"})
    budgets_cat = {lab["categorie"]: vals for nom, lab, vals in series_slo
                   if nom == "slo:categorie_budget_restant:minutes"}
    for cat, r in budgets_cat.items():
        regle("SLOCategorieBudgetEpuise", lambda i, r=r: r[i] <= 0, 5,
              {"categorie": cat, "severity": "warning", "slo": "categorie-disponibilite"})
    regle("SiteLent", lambda i: site_lent[i] > 1, 5, {"instance": "http://pilat-web/", "job": "blackbox-http", "severity": "warning"})
    cpu5 = fenetre(array("d", occupe), 5)
    regle("CPUElevee", lambda i: cpu5[i] / min(i + 1, 5) > 0.85, 10, {"severity": "warning"})
    noeud = {"instance": etat["fs_labels"].get("instance", "srv-pilat"), "job": etat["fs_labels"].get("job", "node")}
    regle("MemoireFaible", lambda i: mem[i] > 0.90, 5, dict(noeud, severity="warning"))
    regle("DisquePresquePlein", lambda i: fs[i] > 0.85, 10, dict(etat["fs_labels"], severity="warning"))
    regle("FlaskTauxErreurEleve", lambda i: erreurs[i] > 0.2, 5, {"severity": "warning"})

    # --- Écriture : un fichier OpenMetrics par jour (UTC) ---------------------------------
    os.makedirs(args.sortie, exist_ok=True)
    jours = {}
    for i, t in enumerate(ts):
        jours.setdefault(t // 86400, [i, i])[1] = i
    LE_TXT = [str(float(le)) for le in LE] + ["+Inf"]
    for nj, (j0, j1) in enumerate(sorted(jours.values())):
        chemin = os.path.join(args.sortie, f"jour-{nj:03d}.om")
        with open(chemin, "w", encoding="utf-8") as f:
            w = f.write
            for lab, pts in series_http:
                sel = [p for p in pts if j0 <= p[0] <= j1]
                if not sel:
                    continue
                base_l = labels_str(lab)
                for k, le in enumerate(LE_TXT):
                    pre = f"http_server_duration_milliseconds_bucket{{{base_l},le=\"{le}\"}} "
                    for i, cnt, sm, bk in sel:
                        w(f"{pre}{bk[k] if k < len(LE) else int(cnt)} {ts[i]}\n")
                pre_c = f"http_server_duration_milliseconds_count{{{base_l}}} "
                pre_s = f"http_server_duration_milliseconds_sum{{{base_l}}} "
                for i, cnt, sm, bk in sel:
                    w(f"{pre_c}{int(cnt)} {ts[i]}\n")
                for i, cnt, sm, bk in sel:
                    w(f"{pre_s}{sm:.3f} {ts[i]}\n")
            for lab, vals in series_cpu:
                pre = f"node_cpu_seconds_total{{{labels_str(lab)}}} "
                for i in range(j0, j1 + 1):
                    w(f"{pre}{vals[i]:.2f} {ts[i]}\n")
            for lab, vals in series_conteneurs:
                pre = f"container_cpu_usage_seconds_total{{{labels_str(lab)}}} "
                for i in range(j0, j1 + 1):
                    w(f"{pre}{vals[i]:.4f} {ts[i]}\n")
            pre_t = f"node_memory_MemTotal_bytes{{{labels_str(noeud)}}} "
            pre_a = f"node_memory_MemAvailable_bytes{{{labels_str(noeud)}}} "
            for i in range(j0, j1 + 1):
                w(f"{pre_t}{etat['mem_total']:.0f} {ts[i]}\n")
            for i in range(j0, j1 + 1):
                w(f"{pre_a}{etat['mem_total'] * (1 - mem[i]):.0f} {ts[i]}\n")
            pre_s = f"node_filesystem_size_bytes{{{labels_str(etat['fs_labels'])}}} "
            pre_a = f"node_filesystem_avail_bytes{{{labels_str(etat['fs_labels'])}}} "
            for i in range(j0, j1 + 1):
                w(f"{pre_s}{etat['fs_taille']:.0f} {ts[i]}\n")
            for i in range(j0, j1 + 1):
                w(f"{pre_a}{etat['fs_taille'] * (1 - fs[i]):.0f} {ts[i]}\n")
            for nom, lab, vals in series_sondes:
                pre = f"{nom}{{{labels_str(lab)}}} "
                for i in range(j0, j1 + 1):
                    w(f"{pre}{vals[i]:.6g} {ts[i]}\n")
            for lab, vals in series_up:
                pre = f"up{{{labels_str(lab)}}} "
                for i in range(j0, j1 + 1):
                    w(f"{pre}{vals[i]:g} {ts[i]}\n")
            for nom, lab, vals in series_slo:
                pre = f"{nom}{{{labels_str(lab)}}} " if lab else f"{nom} "
                for i in range(j0, j1 + 1):
                    w(f"{pre}{vals[i]:.10g} {ts[i]}\n")
            for lab, pts in alertes:
                pre = f"ALERTS{{{labels_str(lab)}}} "
                for i in range(j0, j1 + 1):
                    if pts[i] is not None:
                        w(f"{pre}1 {ts[i]}\n")
            w("# EOF\n")

    # Résumé du scénario
    print(f"{len(jours)} fichiers dans {args.sortie} ; {len(processus)} processus demo-flask")
    print(f"fin : budget global {r_infra[-1]:.1f} min sur {BUDGET_TOTAL:.1f} ({len(dispo)} conteneurs) ; "
          + ", ".join(f"{cat} {r[-1]:.1f}" for cat, r in sorted(budgets_cat.items())))
    for (i0, i1), inc in fenetres:
        print(f"  {heure[i0]:%d/%m %H:%M}  {inc['duree']:>4} min  {inc['titre']}")
    print("alertes :", sorted({a[0]['alertname'] for a in alertes if a[0]['alertstate'] == 'firing'}))


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sp = ap.add_subparsers(dest="cmd", required=True)
    c = sp.add_parser("capturer")
    c.add_argument("--prometheus", default="http://localhost:9090")
    c.add_argument("--sortie", required=True)
    g = sp.add_parser("generer")
    g.add_argument("--etat", required=True)
    g.add_argument("--sortie", required=True)
    g.add_argument("--jours", type=int, default=90)
    args = ap.parse_args()
    {"capturer": capturer, "generer": generer}[args.cmd](args)


if __name__ == "__main__":
    sys.exit(main())
