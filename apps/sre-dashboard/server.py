"""Tableau de bord SRE de SRV-PILAT : SLO global et par catégorie, conteneurs, logs, VM, alertes, matériel, tickets GLPI.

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
  /api/glpi/tickets      -> GLPI        /apirest.php/search/Ticket (tickets, API REST historique)

Seules des requêtes GET sont relayées : l'interface ne peut rien modifier. Pour les logs,
le serveur construit lui-même la requête LogQL à partir d'un nom de conteneur vérifié.
Pour GLPI, le serveur ouvre lui-même la session (compte GLPI_USER, ou jeton GLPI_USER_TOKEN) :
le navigateur ne voit ni identifiant ni jeton, et ne choisit que deux filtres fixés.
Bibliothèque standard seule.
"""
import base64
import json
import mimetypes
import os
import re
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.error import HTTPError, URLError
from urllib.parse import parse_qs, urlencode, urlsplit
from urllib.request import Request, urlopen

STATIC = Path(__file__).with_name("static")
PORT = int(os.getenv("PORT", "8090"))

PROMETHEUS = os.getenv("PROMETHEUS_URL", "http://prometheus:9090")
ALERTMANAGER = os.getenv("ALERTMANAGER_URL", "http://alertmanager:9093")
DEMO_FLASK = os.getenv("DEMO_FLASK_URL", "http://demo-flask:5000")
TOXIPROXY = os.getenv("TOXIPROXY_URL", "http://toxiproxy:8474")
LOKI = os.getenv("LOKI_URL", "http://loki:3100")
GLPI = os.getenv("GLPI_URL", "http://glpi").rstrip("/")
GLPI_USER = os.getenv("GLPI_USER", "")
GLPI_PASSWORD = os.getenv("GLPI_PASSWORD", "")
GLPI_USER_TOKEN = os.getenv("GLPI_USER_TOKEN", "")  # jeton d'API personnel, à la place du compte
GLPI_APP_TOKEN = os.getenv("GLPI_APP_TOKEN", "")    # si le client d'API de GLPI en exige un
GLPI_PUBLIC_URL = os.getenv("GLPI_PUBLIC_URL", "").rstrip("/")  # liens vers les tickets ; vide : même hôte, port 8080

CONTENEUR = re.compile(r"^[a-z0-9][a-z0-9_.-]{0,62}$")  # nom de conteneur Docker
LOGS_MAX = 1000          # lignes renvoyées au plus
LOGS_PERIODE_MAX = 7 * 86400  # secondes

# Options de recherche des tickets GLPI (les mêmes de GLPI 10 à 11) -> champ renvoyé à la page
GLPI_CHAMPS = {
    "2": "id", "1": "titre", "12": "statut", "3": "priorite", "10": "urgence", "14": "type",
    "7": "categorie", "15": "ouvert", "19": "modifie", "18": "echeance", "17": "resolu",
    "4": "demandeurs", "5": "techniciens", "8": "groupes",
}
GLPI_LISTES = {"demandeurs", "techniciens", "groupes"}
GLPI_ENTIERS = {"id", "statut", "priorite", "urgence", "type"}
GLPI_MAX = {"ouverts": 500, "tous": 200}  # tickets renvoyés au plus, les plus récemment modifiés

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


class GlpiErreur(Exception):
    def __init__(self, status, message):
        super().__init__(message)
        self.status = status


class Glpi:
    """Session de l'API REST historique de GLPI (apirest.php), ouverte une fois puis réutilisée."""

    def __init__(self):
        self.session = None
        self.verrou = threading.Lock()

    @staticmethod
    def configure():
        return bool(GLPI_USER_TOKEN or (GLPI_USER and GLPI_PASSWORD))

    @staticmethod
    def appel(chemin, entetes, timeout=10):
        if GLPI_APP_TOKEN:
            entetes["App-Token"] = GLPI_APP_TOKEN
        req = Request(f"{GLPI}/apirest.php/{chemin}", headers={"Accept": "application/json", **entetes})
        try:
            with urlopen(req, timeout=timeout) as resp:
                return json.load(resp)
        except HTTPError as e:
            corps = e.read().decode(errors="replace")
            try:  # GLPI répond ["ERROR_…", "message"]
                code, message = json.loads(corps)[:2]
            except (ValueError, TypeError):
                code, message = "", corps[:300]
            raise GlpiErreur(e.code, f"{code} {message}".strip()) from None
        except (URLError, TimeoutError, OSError, ValueError) as e:
            raise GlpiErreur(502, f"GLPI injoignable : {e}") from None

    def ouvrir(self):
        if GLPI_USER_TOKEN:
            auth = f"user_token {GLPI_USER_TOKEN}"
        else:
            auth = "Basic " + base64.b64encode(f"{GLPI_USER}:{GLPI_PASSWORD}".encode()).decode()
        self.session = self.appel("initSession", {"Authorization": auth}).get("session_token")
        if not self.session:
            raise GlpiErreur(502, "GLPI n'a pas renvoyé de session")

    def get(self, chemin):
        with self.verrou:
            if not self.session:
                self.ouvrir()
            session = self.session
        try:
            return self.appel(chemin, {"Session-Token": session})
        except GlpiErreur as e:
            if e.status != 401:
                raise
            with self.verrou:  # session expirée, ou GLPI redémarré : une nouvelle, une seule fois
                if self.session == session:
                    self.ouvrir()
                session = self.session
            return self.appel(chemin, {"Session-Token": session})


glpi = Glpi()


def glpi_valeur(cle, v):
    """Valeur d'une colonne de recherche GLPI : None, entier, texte, ou liste pour les acteurs."""
    if cle in GLPI_LISTES:
        if v in (None, ""):
            return []
        return [str(x) for x in (v if isinstance(v, list) else [v]) if x not in (None, "")]
    if isinstance(v, list):  # plusieurs valeurs inattendues : la première
        v = v[0] if v else None
    if cle in GLPI_ENTIERS:
        try:
            return int(v)
        except (TypeError, ValueError):
            return None
    return None if v in ("", None) else str(v)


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

    def tickets(self, query):
        """Tickets GLPI, les plus récemment modifiés en premier. Paramètres : portee (moi :
        demandeur ou technicien, tous), statut (ouverts : ni résolus ni clos, tous)."""
        if not Glpi.configure():
            return self.send_json(503, {"status": "error",
                                        "error": "GLPI non configuré : GLPI_USER et GLPI_PASSWORD, ou GLPI_USER_TOKEN"})
        q = parse_qs(query)
        portee = q.get("portee", ["moi"])[0]
        statut = q.get("statut", ["ouverts"])[0]
        if portee not in ("moi", "tous") or statut not in GLPI_MAX:
            return self.send_json(400, {"status": "error", "error": "filtre invalide"})
        params = [("criteria[0][field]", "12"), ("criteria[0][searchtype]", "equals"),
                  ("criteria[0][value]", "notold" if statut == "ouverts" else "all")]
        if portee == "moi":  # ET (demandeur = moi OU technicien = moi)
            params += [("criteria[1][link]", "AND"),
                       ("criteria[1][criteria][0][field]", "4"),
                       ("criteria[1][criteria][0][searchtype]", "equals"),
                       ("criteria[1][criteria][0][value]", "myself"),
                       ("criteria[1][criteria][1][link]", "OR"),
                       ("criteria[1][criteria][1][field]", "5"),
                       ("criteria[1][criteria][1][searchtype]", "equals"),
                       ("criteria[1][criteria][1][value]", "myself")]
        params += [("forcedisplay[]", c) for c in GLPI_CHAMPS]
        params += [("sort", "19"), ("order", "DESC"), ("range", f"0-{GLPI_MAX[statut] - 1}")]
        try:
            data = glpi.get("search/Ticket?" + urlencode(params))
        except GlpiErreur as e:
            return self.send_json(e.status if e.status >= 500 else 502, {"status": "error", "error": str(e)})
        tickets = [{cle: glpi_valeur(cle, ligne.get(num)) for num, cle in GLPI_CHAMPS.items()}
                   for ligne in data.get("data") or []]
        self.send_json(200, {"status": "success", "portee": portee, "statut": statut,
                             "utilisateur": None if GLPI_USER_TOKEN else GLPI_USER,
                             "total": data.get("totalcount", len(tickets)), "tickets": tickets,
                             "lien": GLPI_PUBLIC_URL or None})

    def do_GET(self):
        parts = urlsplit(self.path)
        path = parts.path

        if path == "/healthz":
            return self.send_json(200, {"status": "ok"})

        if path == "/api/logs":
            return self.logs(parts.query)

        if path == "/api/glpi/tickets":
            return self.tickets(parts.query)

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
