#!/usr/bin/env python3
"""Synchronise Uptime Kuma avec monitors.yaml : notification mail, groupes et sondes.

Idempotent : crée ce qui manque, met à jour ce qui diffère, ne touche pas au reste.
Avec --prune, supprime les sondes créées par ce script qui ne sont plus dans le fichier.
Les sondes gérées portent le préfixe MARK dans leur description.

Identifiants : variables KUMA_USERNAME, KUMA_PASSWORD (et KUMA_2FA si la double
authentification est active). Avec --setup, crée ce compte administrateur si
Uptime Kuma n'en a encore aucun (premier démarrage). Uptime Kuma n'a pas d'API REST : on passe par Socket.IO,
comme son interface web.
"""
import argparse
import os
import sys
import threading
import time

import socketio
import yaml

MARK = "[kuma-sync]"

# Champs envoyés à la création d'une sonde ; complétés par "defaults" et par la sonde
BASE = {
    "type": "http",
    "method": "GET",
    "interval": 60,
    "retryInterval": 60,
    "resendInterval": 0,
    "maxretries": 0,
    "timeout": 48,
    "maxredirects": 10,
    "accepted_statuscodes": ["200-299"],
    "ignoreTls": False,
    "upsideDown": False,
    "expiryNotification": False,
    "active": True,
    "parent": None,
    "url": None,
    "hostname": None,
    "port": None,
    "keyword": None,
    "invertKeyword": False,
    "description": "",
    "conditions": [],
    "kafkaProducerBrokers": [],
    "kafkaProducerSaslOptions": {},
    "rabbitmqNodes": [],
}

# Champs comparés pour décider d'une mise à jour
COMPARED = ["type", "url", "hostname", "port", "keyword", "interval", "retryInterval",
            "maxretries", "timeout", "parent", "description"]


class Kuma:
    def __init__(self, url, wait=0):
        self.sio = socketio.Client(reconnection=False)
        self.monitors = {}
        self.notifications = []
        self._got_monitors = threading.Event()
        self._got_notifications = threading.Event()
        self._ready = threading.Event()
        self.need_setup = False

        # Kuma enregistre ses gestionnaires après quelques opérations asynchrones :
        # un appel envoyé trop tôt est perdu. "loginRequired" / "setup" arrivent une fois prêt.
        @self.sio.on("loginRequired")
        def _login_required(*_):
            self._ready.set()

        @self.sio.on("setup")
        def _setup(*_):  # aucun compte : Kuma attend la création de l'administrateur
            self.need_setup = True
            self._ready.set()

        @self.sio.on("monitorList")
        def _monitors(data):
            self.monitors = {int(k): v for k, v in data.items()}
            self._got_monitors.set()

        @self.sio.on("notificationList")
        def _notifications(data):
            self.notifications = data
            self._got_notifications.set()

        # Au premier démarrage, Kuma prépare sa base avant d'accepter les connexions
        deadline = time.monotonic() + wait
        while True:
            try:
                self.sio.connect(url, transports=["websocket"], wait_timeout=15)
                if self._ready.wait(20):
                    break
                self.sio.disconnect()
            except socketio.exceptions.ConnectionError:
                pass
            if time.monotonic() > deadline:
                raise RuntimeError(f"Uptime Kuma ne répond pas sur {url}")
            time.sleep(5)
        self.sio.sleep(1)

    def setup(self, username, password):
        """Crée le compte administrateur (seulement si Kuma n'en a aucun)."""
        self.call("setup", username, password)
        print(f"Compte administrateur créé : {username}")

    def call(self, event, *args):
        data = None if not args else (args[0] if len(args) == 1 else args)
        res = self.sio.call(event, data, timeout=30)
        if isinstance(res, dict) and not res.get("ok", True):
            raise RuntimeError(f"{event} : {res.get('msg')}")
        return res

    def login(self, username, password, token=""):
        res = self.sio.call("login", {"username": username, "password": password, "token": token}, timeout=30)
        if not res.get("ok"):
            if res.get("tokenRequired"):
                raise RuntimeError("double authentification active : définissez KUMA_2FA")
            raise RuntimeError(f"connexion refusée : {res.get('msg')}")
        # Après connexion, Kuma pousse la liste des sondes et des notifications
        self._got_monitors.wait(15)
        self._got_notifications.wait(15)

    def refresh_monitors(self):
        self._got_monitors.clear()
        self.call("getMonitorList")
        self._got_monitors.wait(15)

    def by_name(self, name):
        return next((m for m in self.monitors.values() if m["name"] == name), None)


def ensure_notification(kuma, conf):
    payload = {
        "name": conf["name"],
        "type": "smtp",
        "isDefault": True,
        "applyExisting": False,
        "smtpHost": conf["smtpHost"],
        "smtpPort": int(conf["smtpPort"]),
        "smtpSecure": False,
        "smtpIgnoreTLSError": True,
        "smtpUsername": "",
        "smtpPassword": "",
        "smtpFrom": conf["smtpFrom"],
        "smtpTo": conf["smtpTo"],
    }
    existing = next((n for n in kuma.notifications if n["name"] == conf["name"]), None)
    res = kuma.call("addNotification", payload, existing["id"] if existing else None)
    print(f"  notification  {'mise à jour' if existing else 'créée'} : {conf['name']}")
    return int(res["id"])


def ensure_monitor(kuma, wanted, notification_id, stats, paused=False):
    """Crée ou met à jour une sonde ; renvoie True si elle vient d'être créée.
    paused : création en pause (pour un groupe, démarré une fois ses sondes ajoutées)."""
    current = kuma.by_name(wanted["name"])
    if current is None:
        monitor = {**BASE, **wanted, "notificationIDList": {str(notification_id): True}}
        if paused:
            monitor["active"] = False
        kuma.call("add", monitor)
        stats["créées"] += 1
        print(f"  + {wanted['name']}")
        return True

    differs = [k for k in COMPARED if k in wanted and current.get(k) != wanted[k]]
    notif_ok = bool(current.get("notificationIDList", {}).get(str(notification_id)))
    if not differs and notif_ok:
        stats["inchangées"] += 1
        return False

    monitor = {**current, **wanted}
    monitor["notificationIDList"] = {**current.get("notificationIDList", {}), str(notification_id): True}
    kuma.call("editMonitor", monitor)
    stats["mises à jour"] += 1
    print(f"  ~ {wanted['name']} ({', '.join(differs) or 'notification'})")
    return False


def main():
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--file", default=os.path.join(os.path.dirname(__file__), "monitors.yaml"))
    parser.add_argument("--url", default=os.getenv("KUMA_URL", "http://uptime-kuma:3001"))
    parser.add_argument("--prune", action="store_true", help="supprime les sondes gérées absentes du fichier")
    parser.add_argument("--setup", action="store_true", help="crée le compte administrateur s'il n'existe pas")
    parser.add_argument("--wait", type=int, default=0, help="secondes d'attente maximale de Kuma au démarrage")
    args = parser.parse_args()

    user, password = os.getenv("KUMA_USERNAME"), os.getenv("KUMA_PASSWORD")
    if not user or not password:
        sys.exit("KUMA_USERNAME et KUMA_PASSWORD sont requis")

    with open(args.file, encoding="utf-8") as f:
        conf = yaml.safe_load(f)
    defaults = conf.get("defaults", {})

    kuma = Kuma(args.url, args.wait)
    try:
        if kuma.need_setup:
            if not args.setup:
                sys.exit("Uptime Kuma n'a pas encore de compte : créez-le dans l'interface ou relancez avec --setup")
            kuma.setup(user, password)
        kuma.login(user, password, os.getenv("KUMA_2FA", ""))
        print(f"Connecté à {args.url}")

        notification_id = ensure_notification(kuma, conf["notification"])
        stats = {"créées": 0, "mises à jour": 0, "inchangées": 0, "supprimées": 0}
        wanted_names = set()

        for group, monitors in conf["groups"].items():
            print(f"[{group}]")
            wanted_names.add(group)
            # Un groupe neuf est créé en pause : vérifié sans sonde, il passerait "En attente / Group empty"
            new_group = ensure_monitor(kuma, {"name": group, "type": "group", "description": f"{MARK} Groupe {group}",
                                              **{k: v for k, v in defaults.items() if k in ("interval", "retryInterval")}},
                                       notification_id, stats, paused=True)
            kuma.refresh_monitors()
            group_id = kuma.by_name(group)["id"]

            for m in monitors:
                wanted = {**defaults, **m, "parent": group_id}
                wanted["description"] = f"{MARK} {m.get('description', '')}".strip()
                if wanted.get("port") is not None:
                    wanted["port"] = int(wanted["port"])
                wanted_names.add(m["name"])
                ensure_monitor(kuma, wanted, notification_id, stats)

            if new_group:
                kuma.call("resumeMonitor", group_id)  # démarre le groupe, maintenant rempli

        if args.prune:
            kuma.refresh_monitors()
            managed = [m for m in kuma.monitors.values()
                       if (m.get("description") or "").startswith(MARK) and m["name"] not in wanted_names]
            for m in sorted(managed, key=lambda m: m["type"] == "group"):  # sondes avant groupes
                kuma.call("deleteMonitor", m["id"], False)
                stats["supprimées"] += 1
                print(f"  - {m['name']}")

        print("Terminé : " + ", ".join(f"{v} {k}" for k, v in stats.items()))
    finally:
        kuma.sio.disconnect()


if __name__ == "__main__":
    main()
