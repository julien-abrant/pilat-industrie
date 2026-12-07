"""demo-flask : API de démonstration instrumentée OpenTelemetry.

Traces, métriques et logs partent en OTLP vers otel-collector (auto-instrumentation
via `opentelemetry-instrument`). Un générateur de trafic interne alimente les
tableaux de bord : 75 % de /, 20 % de /slow, 5 % de /error.
"""
import logging
import os
import random
import threading
import time

import requests
from flask import Flask, jsonify

app = Flask(__name__)

log = logging.getLogger("demo-flask")
root = logging.getLogger()
root.setLevel(logging.INFO)
console = logging.StreamHandler()
console.setFormatter(logging.Formatter("%(asctime)s %(levelname)s %(name)s %(message)s"))
root.addHandler(console)


@app.get("/")
def index():
    log.info("accueil servi")
    return jsonify(service="demo-flask", status="ok", routes=["/", "/slow", "/error", "/health"])


@app.get("/slow")
def slow():
    delay = random.uniform(0.5, 2.0)
    time.sleep(delay)
    log.warning("requête lente : %.2f s", delay)
    return jsonify(delay_s=round(delay, 2))


@app.get("/error")
def error():
    log.error("erreur simulée sur /error")
    raise RuntimeError("erreur simulée")


@app.get("/health")
def health():
    return jsonify(status="ok")


def traffic():
    """Appelle l'API en boucle pour produire des traces, métriques et logs."""
    time.sleep(10)
    interval = float(os.getenv("TRAFFIC_INTERVAL", "2"))
    while True:
        r = random.random()
        path = "/" if r < 0.75 else "/slow" if r < 0.95 else "/error"
        try:
            requests.get(f"http://127.0.0.1:5000{path}", timeout=5)
        except requests.RequestException:
            pass
        time.sleep(interval)


if __name__ == "__main__":
    if os.getenv("TRAFFIC", "1") == "1":
        threading.Thread(target=traffic, daemon=True).start()
    app.run(host="0.0.0.0", port=5000, threaded=True)
