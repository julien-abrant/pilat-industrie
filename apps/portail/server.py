"""Portail SRV-PILAT : liste les conteneurs déployés par Terraform, leurs ports et un lien.

Lit l'API Docker (GET /containers/json uniquement) via le socket monté, et ne garde
que les conteneurs portant le label pilat.managed-by=terraform. Bibliothèque standard seule.
"""
import http.client
import json
import socket
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import quote

DOCKER_SOCKET = "/var/run/docker.sock"
INDEX = Path(__file__).with_name("index.html")


class DockerConnection(http.client.HTTPConnection):
    """Connexion HTTP sur le socket Unix de Docker."""

    def __init__(self):
        super().__init__("docker", timeout=5)

    def connect(self):
        self.sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self.sock.settimeout(5)
        self.sock.connect(DOCKER_SOCKET)


def docker_get(path):
    conn = DockerConnection()
    try:
        conn.request("GET", path)
        resp = conn.getresponse()
        return json.loads(resp.read())
    finally:
        conn.close()


def list_services():
    filters = json.dumps({"label": ["pilat.managed-by=terraform"]})
    containers = docker_get(f"/containers/json?all=1&filters={quote(filters)}")
    services = []
    for c in containers:
        labels = c.get("Labels", {})
        ports = sorted(
            {(p["PublicPort"], p["PrivatePort"], p["Type"]) for p in c.get("Ports", []) if p.get("PublicPort")}
        )
        web_port = labels.get("pilat.web-port")
        status = c.get("Status", "")
        health = "healthy" if "(healthy)" in status else "unhealthy" if "(unhealthy)" in status else \
                 "starting" if "health: starting" in status else None
        services.append({
            "name": c["Names"][0].lstrip("/"),
            "app": labels.get("pilat.app", ""),
            "category": labels.get("pilat.category", "Autres"),
            "description": labels.get("pilat.description", ""),
            "image": labels.get("pilat.image") or c.get("Image", ""),
            "state": c.get("State", ""),
            "status": status,
            "health": health,
            "network_host": c.get("HostConfig", {}).get("NetworkMode") == "host",
            "ports": [{"public": pub, "private": priv, "type": t} for pub, priv, t in ports],
            "web_port": int(web_port) if web_port else None,
            "web_path": labels.get("pilat.web-path", "/"),
        })
    return sorted(services, key=lambda s: (s["category"], s["name"]))


class Handler(BaseHTTPRequestHandler):
    def _send(self, code, body, ctype):
        data = body.encode() if isinstance(body, str) else body
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        if self.path in ("/", "/index.html"):
            self._send(200, INDEX.read_bytes(), "text/html; charset=utf-8")
        elif self.path == "/api/services":
            try:
                self._send(200, json.dumps(list_services(), ensure_ascii=False), "application/json; charset=utf-8")
            except OSError as exc:
                self._send(502, json.dumps({"error": f"API Docker injoignable : {exc}"}), "application/json")
        elif self.path == "/healthz":
            self._send(200, "ok\n", "text/plain")
        else:
            self._send(404, "introuvable\n", "text/plain")

    def log_message(self, fmt, *args):
        if not self.path.startswith(("/healthz", "/api/")):
            super().log_message(fmt, *args)


if __name__ == "__main__":
    print("Portail SRV-PILAT sur :8000", flush=True)
    ThreadingHTTPServer(("0.0.0.0", 8000), Handler).serve_forever()
