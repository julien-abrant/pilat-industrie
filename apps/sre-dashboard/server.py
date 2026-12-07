"""Tableau de bord SRE de SRV-PILAT : SLO de l'infrastructure et des conteneurs, VM, alertes.

Sert l'interface (static/) et relaie en lecture seule les API dont elle a besoin,
pour que le navigateur n'ait qu'une seule origine à joindre :

  /api/prom/query        -> Prometheus  /api/v1/query        (requête instantanée)
  /api/prom/query_range  -> Prometheus  /api/v1/query_range  (série temporelle)
  /api/alerts            -> Alertmanager /api/v2/alerts      (alertes actives)
  /api/chaos             -> demo-flask  /chaos               (état du mode panne)
  /api/toxiproxy         -> Toxiproxy   /proxies             (toxiques actifs)

Seules des requêtes GET sont relayées : l'interface ne peut rien modifier.
Bibliothèque standard seule.
"""
import json
import mimetypes
import os
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.error import HTTPError, URLError
from urllib.parse import urlsplit
from urllib.request import urlopen

STATIC = Path(__file__).with_name("static")
PORT = int(os.getenv("PORT", "8090"))

PROMETHEUS = os.getenv("PROMETHEUS_URL", "http://prometheus:9090")
ALERTMANAGER = os.getenv("ALERTMANAGER_URL", "http://alertmanager:9093")
DEMO_FLASK = os.getenv("DEMO_FLASK_URL", "http://demo-flask:5000")
TOXIPROXY = os.getenv("TOXIPROXY_URL", "http://toxiproxy:8474")

# Chemin public -> (cible, garder la chaîne de requête du navigateur)
ROUTES = {
    "/api/prom/query": (f"{PROMETHEUS}/api/v1/query", True),
    "/api/prom/query_range": (f"{PROMETHEUS}/api/v1/query_range", True),
    "/api/alerts": (f"{ALERTMANAGER}/api/v2/alerts?active=true&silenced=false&inhibited=false", False),
    "/api/chaos": (f"{DEMO_FLASK}/chaos", False),
    "/api/toxiproxy": (f"{TOXIPROXY}/proxies", False),
}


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

    def proxy(self, target, query):
        url = f"{target}?{query}" if query else target
        try:
            with urlopen(url, timeout=15) as resp:
                self.send_body(resp.status, resp.read(), resp.headers.get("Content-Type", "application/json"))
        except HTTPError as e:
            self.send_body(e.code, e.read(), e.headers.get("Content-Type", "application/json"))
        except (URLError, TimeoutError, OSError) as e:
            # La source est injoignable : l'interface affiche « indisponible » pour ce bloc
            self.send_json(502, {"status": "error", "error": f"source injoignable : {e}"})

    def do_GET(self):
        parts = urlsplit(self.path)
        path = parts.path

        if path == "/healthz":
            return self.send_json(200, {"status": "ok"})

        if path in ROUTES:
            target, keep_query = ROUTES[path]
            return self.proxy(target, parts.query if keep_query else "")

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
