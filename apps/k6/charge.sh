#!/usr/bin/env bash
# charge : lance un scénario de test de charge k6 (apps/k6/scenarios).
# Installé en /usr/local/bin/charge par provision/deploy-apps.sh.
#
#   charge <scénario> [cible] [options k6...]
#
#   scénarios : fumee, charge, stress, pic, endurance, panne (api : mode panne de demo-flask)
#   cibles    : site (défaut), api, glpi, grafana
#
#   charge fumee                      1 utilisateur, 30 s, sur le site
#   charge stress api                 paliers jusqu'à 200 utilisateurs sur demo-flask
#   charge charge glpi --vus 5 --duration 2m    durée et nombre d'utilisateurs imposés
#   DIRECT=1 charge charge site       sans passer par Toxiproxy
#
# Les métriques partent dans Prometheus (tableau de bord Grafana « Tests de charge »),
# le résumé JSON dans /var/lib/pilat/k6/<scénario>-<cible>-<date>.json.
set -euo pipefail

DIR=/opt/pilat/apps/k6
RESULTS=/var/lib/pilat/k6

usage() {
  sed -n '2,17p' "$0" | sed 's/^# \{0,1\}//'
  exit "${1:-0}"
}

[ $# -ge 1 ] || usage 1
case "$1" in -h|--help) usage ;; esac

scenario=$1; shift
if [ ! -f "$DIR/scenarios/$scenario.js" ]; then
  echo "Scénario inconnu : $scenario" >&2
  echo "Disponibles : $(cd "$DIR/scenarios" && ls *.js | sed 's/\.js$//' | xargs)" >&2
  exit 1
fi

cible=site
if [ $# -ge 1 ] && [ "${1#-}" = "$1" ]; then cible=$1; shift; fi

testid="$scenario-$cible-$(date +%Y%m%d-%H%M%S)"
mkdir -p "$RESULTS"

tty=()
[ -t 0 ] && [ -t 1 ] && tty=(-t)

echo "Test $testid (résultats : $RESULTS/$testid.json)"
exec docker run --rm -i "${tty[@]}" --network pilat-apps \
  --user "$(id -u):$(id -g)" \
  -v "$DIR":/k6:ro \
  -v "$RESULTS":/resultats \
  -e CIBLE="$cible" -e DIRECT="${DIRECT:-0}" \
  -e K6_PROMETHEUS_RW_SERVER_URL=http://prometheus:9090/api/v1/write \
  -e K6_PROMETHEUS_RW_TREND_STATS="p(50),p(95),p(99),max" \
  pilat/k6:current run \
    -o experimental-prometheus-rw \
    --tag testid="$testid" \
    --summary-export "/resultats/$testid.json" \
    "$@" "/k6/scenarios/$scenario.js"
