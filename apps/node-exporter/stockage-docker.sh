#!/usr/bin/env bash
# Stockage Docker de SRV-PILAT pour node-exporter (collecteur textfile) : onglet Matériel
# du tableau de bord SRE (apps/sre-dashboard) et ses prévisions de saturation.
#
# cAdvisor ne donne pas la place occupée par chaque conteneur avec le stockage containerd
# de Docker 29 : ce script la mesure, en root, toutes les 5 min (timer systemd
# pilat-stockage-docker, installé par provision/deploy-apps.sh) et écrit :
#
#   pilat_stockage_bytes{type="volume",  nom=<volume>,  conteneur=<qui le monte>}
#   pilat_stockage_bytes{type="logs",    nom=<conteneur>, conteneur=<conteneur>}   journaux json-file
#   pilat_stockage_bytes{type="couche",  nom=<conteneur>, conteneur=<conteneur>}   couche inscriptible
#   pilat_stockage_bytes{type="dossier", nom=/var/lib/docker | /var/lib/containerd} totaux (images compris)
#   pilat_stockage_collecte_timestamp_seconds, pilat_stockage_collecte_duration_seconds
#
# Usage : stockage-docker [DOSSIER]   (par défaut /var/lib/pilat/textfile, lu par node-exporter)
set -euo pipefail

DIR=${1:-/var/lib/pilat/textfile}
mkdir -p "$DIR"
debut=$(date +%s.%N)
tmp=$(mktemp "$DIR/.stockage-docker.XXXXXX")
trap 'rm -f "$tmp"' EXIT

# Valeur de label : antislash et guillemets échappés
lab() { local v=${1//\\/\\\\}; printf '%s' "${v//\"/\\\"}"; }
ligne() { printf 'pilat_stockage_bytes{type="%s",nom="%s",conteneur="%s"} %s\n' "$1" "$(lab "$2")" "$(lab "$3")" "$4"; }

{
  echo '# HELP pilat_stockage_bytes Espace disque occupé par Docker sur SRV-PILAT, mesuré par du.'
  echo '# TYPE pilat_stockage_bytes gauge'

  # Volumes nommés, avec le conteneur qui les monte (vide pour un volume orphelin)
  for v in $(docker volume ls -q); do
    chemin=$(docker volume inspect -f '{{.Mountpoint}}' "$v")
    taille=$(du -sb "$chemin" 2>/dev/null | cut -f1) || continue
    qui=$(docker ps -a --filter "volume=$v" --format '{{.Names}}' | head -n1)
    ligne volume "$v" "$qui" "${taille:-0}"
  done

  # Par conteneur : journaux (fichier courant et rotations) et couche inscriptible
  ids=$(docker ps -aq)
  if [ -n "$ids" ]; then
    # shellcheck disable=SC2086
    docker inspect --size -f '{{.Name}}	{{.SizeRw}}	{{.LogPath}}' $ids |
    while IFS=$'\t' read -r nom rw log; do
      nom=${nom#/}
      if [ -n "$rw" ] && [ "$rw" != "<no value>" ]; then ligne couche "$nom" "$nom" "$rw"; fi
      if [ -n "$log" ]; then
        taille=$(du -cb "$log"* 2>/dev/null | tail -n1 | cut -f1)
        ligne logs "$nom" "$nom" "${taille:-0}"
      fi
    done
  fi

  # Totaux : /var/lib/docker (volumes, journaux, cache de construction) et /var/lib/containerd (images)
  for d in /var/lib/docker /var/lib/containerd; do
    if [ -d "$d" ]; then ligne dossier "$d" "" "$(du -sb "$d" 2>/dev/null | cut -f1)"; fi
  done

  fin=$(date +%s.%N)
  echo '# HELP pilat_stockage_collecte_timestamp_seconds Heure de la dernière mesure du stockage Docker.'
  echo '# TYPE pilat_stockage_collecte_timestamp_seconds gauge'
  echo "pilat_stockage_collecte_timestamp_seconds $fin"
  echo '# HELP pilat_stockage_collecte_duration_seconds Durée de la dernière mesure du stockage Docker.'
  echo '# TYPE pilat_stockage_collecte_duration_seconds gauge'
  echo "pilat_stockage_collecte_duration_seconds $(awk -v a="$debut" -v b="$fin" 'BEGIN { printf "%.3f", b - a }')"
} > "$tmp"

# Remplacement atomique : node-exporter ne lit jamais un fichier à moitié écrit
chmod 0644 "$tmp"
mv -f "$tmp" "$DIR/stockage-docker.prom"
