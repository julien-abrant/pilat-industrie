#!/usr/bin/env bash
# Remplace TOUT l'historique de Prometheus par 90 jours de données simulées.
# Usage (dans la VM) : sudo bash /opt/pilat/apps/prometheus/historique/historique-simule.sh --oui [--jours 90]
# Explications : docs/sre-dashboard.md, section « Historique simulé ».
set -euo pipefail

ICI="$(cd "$(dirname "$0")" && pwd)"
JOURS=90
CONFIRME=0
while [ $# -gt 0 ]; do
  case "$1" in
    --oui) CONFIRME=1 ;;
    --jours) JOURS="$2"; shift ;;
    *) echo "option inconnue : $1" >&2; exit 2 ;;
  esac
  shift
done
if [ "$CONFIRME" != 1 ]; then
  echo "Ce script SUPPRIME DÉFINITIVEMENT toutes les métriques de Prometheus,"
  echo "puis les remplace par $JOURS jours simulés. Relancez avec --oui pour confirmer."
  exit 1
fi

TRAVAIL=/var/tmp/pilat-historique
VOLUME="$(docker volume inspect prometheus-data --format '{{.Mountpoint}}')"
IMAGE="$(docker inspect prometheus --format '{{.Config.Image}}')"
rm -rf "$TRAVAIL" && mkdir -p "$TRAVAIL/om" "$TRAVAIL/blocs"

echo "1/5 Capture des séries réelles (labels, valeurs des compteurs)"
python3 "$ICI/simuler.py" capturer --prometheus http://localhost:9090 --sortie "$TRAVAIL/etat.json"

echo "2/5 Génération de $JOURS jours"
python3 "$ICI/simuler.py" generer --etat "$TRAVAIL/etat.json" --sortie "$TRAVAIL/om" --jours "$JOURS"

echo "3/5 Conversion en blocs Prometheus (promtool)"
docker run --rm --user 0 --entrypoint sh -v "$TRAVAIL:/t" "$IMAGE" -c '
  for f in /t/om/*.om; do
    promtool tsdb create-blocks-from openmetrics --max-block-duration=24h "$f" /t/blocs >/dev/null || exit 1
    rm "$f"
  done'
echo "   $(ls "$TRAVAIL/blocs" | wc -l) blocs"

echo "4/5 Purge de l'historique et import"
docker stop prometheus >/dev/null
find "$VOLUME" -mindepth 1 -delete
mv "$TRAVAIL"/blocs/* "$VOLUME"/
chown -R 65534:65534 "$VOLUME"
docker start prometheus >/dev/null

echo "5/5 Redémarrage de demo-flask (ses compteurs repartent de zéro, comme après un déploiement)"
docker restart demo-flask >/dev/null
for _ in $(seq 1 30); do curl -sf localhost:9090/-/ready >/dev/null && break; sleep 2; done
rm -rf "$TRAVAIL"
echo "Terminé : Prometheus contient $JOURS jours d'historique simulé."
