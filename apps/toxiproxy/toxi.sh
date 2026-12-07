#!/usr/bin/env bash
# toxi : pilote Toxiproxy (toxiproxy-cli exécuté dans le conteneur toxiproxy).
# Installé en /usr/local/bin/toxi par provision/deploy-apps.sh.
#
#   toxi list                          proxys, état et nombre de toxiques
#   toxi inspect demo-flask            toxiques actifs sur un proxy
#   toxi toxic add -t latency -a latency=500 -a jitter=100 demo-flask
#   toxi toxic remove -n latency_downstream demo-flask
#   toxi toggle site-pilat             coupe / rétablit un proxy
#   toxi reset                         supprime tous les toxiques, réactive tous les proxys
#
# Toutes les commandes de toxiproxy-cli sont acceptées : toxi --help
set -euo pipefail

API=http://127.0.0.1:8474

case "${1:-}" in
  reset)
    curl -fsS -X POST "$API/reset" >/dev/null
    echo "Toxiques supprimés, tous les proxys sont actifs."
    exec docker exec toxiproxy /toxiproxy-cli list
    ;;
  "")
    exec docker exec toxiproxy /toxiproxy-cli --help
    ;;
  *)
    exec docker exec toxiproxy /toxiproxy-cli "$@"
    ;;
esac
