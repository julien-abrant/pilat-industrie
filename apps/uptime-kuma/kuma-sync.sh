#!/usr/bin/env bash
# kuma-sync : applique apps/uptime-kuma/monitors.yaml sur Uptime Kuma.
# Installé en /usr/local/bin/kuma-sync par provision/deploy-apps.sh.
#
#   kuma-sync            crée / met à jour les sondes et la notification
#   kuma-sync --prune    supprime aussi les sondes [kuma-sync] absentes du fichier
#
# Identifiants : variables KUMA_USERNAME / KUMA_PASSWORD (et KUMA_2FA si la
# double authentification est active), sinon ils sont demandés au clavier.
set -euo pipefail

DIR=/opt/pilat/apps/uptime-kuma

if [ -z "${KUMA_USERNAME:-}" ]; then
  read -rp "Utilisateur Uptime Kuma : " KUMA_USERNAME
fi
if [ -z "${KUMA_PASSWORD:-}" ]; then
  read -rsp "Mot de passe : " KUMA_PASSWORD; echo
fi
export KUMA_USERNAME KUMA_PASSWORD KUMA_2FA="${KUMA_2FA:-}"

exec docker run --rm --network pilat-apps \
  -e KUMA_USERNAME -e KUMA_PASSWORD -e KUMA_2FA \
  -v kuma-sync-pip:/root/.cache/pip \
  -v "$DIR":/sync:ro \
  python:3.12-alpine sh -c "pip install -q --root-user-action=ignore --disable-pip-version-check \
    'python-socketio[client]' websocket-client pyyaml && python /sync/sync.py \"\$@\"" kuma-sync "$@"
