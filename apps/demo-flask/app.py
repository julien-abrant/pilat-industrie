"""demo-flask : API de démonstration instrumentée OpenTelemetry.

Traces, métriques et logs partent en OTLP vers otel-collector (auto-instrumentation
via `opentelemetry-instrument`). Un générateur de trafic interne alimente les
tableaux de bord : 80 % de /, 20 % de /slow, et une part réglable de /error
(TRAFFIC_ERROR_RATE, 0,05 % par défaut : voir le SLO dans docs/slo.md).
"""
import logging
import os
import random
import threading
import time

import requests
from flask import Flask, jsonify, request

app = Flask(__name__)

# Mode panne (chaos) : pendant une durée donnée, une part des requêtes échoue en 503.
# Sert à casser volontairement l'application pour vérifier le SLO (docs/slo.md).
chaos = {"jusqua": 0.0, "taux": 0.0}
chaos_lock = threading.Lock()

log = logging.getLogger("demo-flask")
root = logging.getLogger()
root.setLevel(logging.INFO)
console = logging.StreamHandler()
console.setFormatter(logging.Formatter("%(asctime)s %(levelname)s %(name)s %(message)s"))
root.addHandler(console)


@app.get("/")
def index():
    log.info("accueil servi")
    return jsonify(service="demo-flask", status="ok", routes=["/", "/slow", "/error", "/health", "/chaos"])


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


@app.route("/chaos", methods=["GET", "POST"])
def chaos_mode():
    """GET : état du mode panne. POST ?minutes=5&taux=1 : le déclenche ; minutes=0 l'arrête."""
    if request.method == "POST":
        minutes = float(request.args.get("minutes", "5"))
        taux = min(max(float(request.args.get("taux", "1")), 0.0), 1.0)
        with chaos_lock:
            chaos["jusqua"] = time.time() + minutes * 60 if minutes > 0 else 0.0
            chaos["taux"] = taux if minutes > 0 else 0.0
        if minutes > 0:
            log.error("mode panne activé : %.0f %% d'échecs pendant %.1f min", taux * 100, minutes)
        else:
            log.warning("mode panne arrêté")
    restant = max(chaos["jusqua"] - time.time(), 0)
    return jsonify(actif=restant > 0, taux=chaos["taux"] if restant > 0 else 0.0, secondes_restantes=round(restant))


@app.before_request
def appliquer_chaos():
    if request.path == "/chaos" or time.time() >= chaos["jusqua"]:
        return None
    if random.random() < chaos["taux"]:
        log.error("panne simulée sur %s", request.path)
        return jsonify(error="panne simulée (mode chaos)"), 503
    return None


def traffic():
    """Appelle l'API en boucle pour produire des traces, métriques et logs."""
    time.sleep(10)
    interval = float(os.getenv("TRAFFIC_INTERVAL", "2"))
    # Part des appels envoyés sur /error : le « bruit de fond » d'erreurs qui consomme
    # lentement le budget d'erreur du SLO (0,05 % par défaut, sous l'objectif de 99,9 %).
    error_rate = float(os.getenv("TRAFFIC_ERROR_RATE", "0.0005"))
    while True:
        r = random.random()
        path = "/error" if r < error_rate else "/slow" if r < 0.20 else "/"
        try:
            requests.get(f"http://127.0.0.1:5000{path}", timeout=5)
        except requests.RequestException:
            pass
        time.sleep(interval)


if __name__ == "__main__":
    if os.getenv("TRAFFIC", "1") == "1":
        threading.Thread(target=traffic, daemon=True).start()
    app.run(host="0.0.0.0", port=5000, threaded=True)
