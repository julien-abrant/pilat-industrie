"""Tableau de bord SRE de SRV-PILAT : SLO global et par catégorie, conteneurs, logs, VM, alertes.

Sert l'interface (static/) et relaie en lecture seule les API dont elle a besoin,
pour que le navigateur n'ait qu'une seule origine à joindre :

  /api/prom/query        -> Prometheus  /api/v1/query        (requête instantanée)
  /api/prom/query_range  -> Prometheus  /api/v1/query_range  (série temporelle)
  /api/prom/rules        -> Prometheus  /api/v1/rules        (règles d'alerte, alertes en attente)
  /api/am/alerts         -> Alertmanager /api/v2/alerts      (alertes : actives, silencées, inhibées)
  /api/am/silences       -> Alertmanager /api/v2/silences    (silences)
  /api/chaos             -> demo-flask  /chaos               (état du mode panne)
  /api/toxiproxy         -> Toxiproxy   /proxies             (toxiques actifs)
  /api/logs              -> Loki        /loki/api/v1/query_range (logs d'un conteneur)

Seules des requêtes GET sont relayées : l'interface ne peut rien modifier. Pour les logs,
le serveur construit lui-même la requête LogQL à partir d'un nom de conteneur vérifié.
Bibliothèque standard seule.
"""
import json
import mimetypes
import os
import re
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.error import HTTPError, URLError
from urllib.parse import parse_qs, urlencode, urlsplit
from urllib.request import urlopen

STATIC = Path(__file__).with_name("static")
PORT = int(os.getenv("PORT", "8090"))

PROMETHEUS = os.getenv("PROMETHEUS_URL", "http://prometheus:9090")
ALERTMANAGER = os.getenv("ALERTMANAGER_URL", "http://alertmanager:9093")
DEMO_FLASK = os.getenv("DEMO_FLASK_URL", "http://demo-flask:5000")
TOXIPROXY = os.getenv("TOXIPROXY_URL", "http://toxiproxy:8474")
LOKI = os.getenv("LOKI_URL", "http://loki:3100")

CONTENEUR = re.compile(r"^[a-z0-9][a-z0-9_.-]{0,62}$")  # nom de conteneur Docker
LOGS_MAX = 1000          # lignes renvoyées au plus
LOGS_PERIODE_MAX = 7 * 86400  # secondes

# Chemin public -> (cible, garder la chaîne de requête du navigateur)
ROUTES = {
    "/api/prom/query": (f"{PROMETHEUS}/api/v1/query", True),
    "/api/prom/query_range": (f"{PROMETHEUS}/api/v1/query_range", True),
    "/api/prom/rules": (f"{PROMETHEUS}/api/v1/rules", True),
    "/api/am/alerts": (f"{ALERTMANAGER}/api/v2/alerts?active=true&silenced=true&inhibited=true", False),
    "/api/am/silences": (f"{ALERTMANAGER}/api/v2/silences", False),
    "/api/chaos": (f"{DEMO_FLASK}/chaos", False),
    "/api/toxiproxy": (f"{TOXIPROXY}/proxies", False),
}
# Routes de l'onglet Alertes, interrogées toutes les 2 s : une source lente doit échouer vite
RAPIDES = {"/api/prom/rules", "/api/am/alerts", "/api/am/silences"}


class Handler(BaseHTTPRequestHandler):
    server_version = "sre-dashboard"

    def log_message(self, fmt, *args):  # journal compact : méthode, chemin, statut
        if not self.path.startswith("/healthz"):
            super().log_message(fmt, *args)

    def send_body(self, status, body, content_type, cache="no-store"):
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", cache)
        self.send_header("X-Content-Type-Options", "nosniff")
        self.end_headers()
        self.wfile.write(body)

    def send_json(self, status, data):
        self.send_body(status, json.dumps(data).encode(), "application/json; charset=utf-8")

    def proxy(self, target, query, timeout=15):
        url = f"{target}?{query}" if query else target
        try:
            with urlopen(url, timeout=timeout) as resp:
                self.send_body(resp.status, resp.read(), resp.headers.get("Content-Type", "application/json"))
        except HTTPError as e:
            self.send_body(e.code, e.read(), e.headers.get("Content-Type", "application/json"))
        except (URLError, TimeoutError, OSError) as e:
            # La source est injoignable : l'interface affiche « indisponible » pour ce bloc
            self.send_json(502, {"status": "error", "error": f"source injoignable : {e}"})

    def logs(self, query):
        """Dernières lignes de logs d'un conteneur, les plus récentes en premier.

        Paramètres : conteneur (obligatoire), secondes (période, 1 h par défaut),
        limite (200 par défaut), filtre (texte recherché, sensible à la casse).
        """
        q = parse_qs(query)
        nom = q.get("conteneur", [""])[0]
        if not CONTENEUR.match(nom):
            return self.send_json(400, {"status": "error", "error": "nom de conteneur invalide"})
        try:
            secondes = min(max(int(q.get("secondes", ["3600"])[0]), 60), LOGS_PERIODE_MAX)
            limite = min(max(int(q.get("limite", ["200"])[0]), 1), LOGS_MAX)
        except ValueError:
            return self.send_json(400, {"status": "error", "error": "paramètre numérique invalide"})
        filtre = re.sub(r"[\x00-\x1f]", "", q.get("filtre", [""])[0])[:200]
        logql = f'{{container="{nom}"}}'
        if filtre:
            # Texte littéral : guillemets et antislash échappés pour LogQL
            logql += ' |= "' + filtre.replace("\\", "\\\\").replace('"', '\\"') + '"'
        fin = time.time_ns()
        params = urlencode({"query": logql, "start": fin - secondes * 10**9, "end": fin,
                            "limit": limite, "direction": "backward"})
        try:
            with urlopen(f"{LOKI}/loki/api/v1/query_range?{params}", timeout=15) as resp:
                data = json.load(resp)
        except HTTPError as e:
            return self.send_json(e.code, {"status": "error", "error": e.read().decode(errors="replace")[:300]})
        except (URLError, TimeoutError, OSError, ValueError) as e:
            return self.send_json(502, {"status": "error", "error": f"Loki injoignable : {e}"})
        lignes = []
        for flux in data.get("data", {}).get("result", []):
            labels = flux.get("stream", {})
            for ts, ligne in flux.get("values", []):
                lignes.append({"ts": int(ts) / 1e9, "flux": labels.get("stream", ""),
                               "niveau": labels.get("detected_level", ""), "ligne": ligne})
        lignes.sort(key=lambda x: x["ts"], reverse=True)
        self.send_json(200, {"status": "success", "conteneur": nom, "requete": logql,
                             "lignes": lignes[:limite]})

    def do_GET(self):
        parts = urlsplit(self.path)
        path = parts.path

        if path == "/healthz":
            return self.send_json(200, {"status": "ok"})

        if path == "/api/logs":
            return self.logs(parts.query)

        if path in ROUTES:
            target, keep_query = ROUTES[path]
            return self.proxy(target, parts.query if keep_query else "", 3 if path in RAPIDES else 15)

        # Ancienne adresse de la page temps réel, devenue la page d'accueil
        if path == "/temps-reel" or path.startswith("/temps-reel/"):
            self.send_response(301)
            self.send_header("Location", "/")
            self.send_header("Content-Length", "0")
            self.end_headers()
            return

        # Fichiers statiques (index.html par défaut), sans sortir du dossier static/
        name = "index.html" if path in ("", "/") else path.lstrip("/")
        file = (STATIC / name).resolve()
        if STATIC.resolve() not in file.parents or not file.is_file():
            return self.send_json(404, {"error": "introuvable"})
        ctype = mimetypes.guess_type(file.name)[0] or "application/octet-stream"
        if ctype.startswith("text/") or ctype.endswith("javascript"):
            ctype += "; charset=utf-8"
        self.send_body(200, file.read_bytes(), ctype, cache="no-cache")


if __name__ == "__main__":
    print(f"Tableau de bord SRE sur le port {PORT}", flush=True)
    ThreadingHTTPServer(("0.0.0.0", PORT), Handler).serve_forever()
