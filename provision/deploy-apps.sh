#!/usr/bin/env bash
# Déploie les applications de SRV-PILAT avec Terraform.
# Les sources arrivent dans /tmp/pilat (apps/ + terraform/) via le provisioner "file".
set -euo pipefail

SRC=/tmp/pilat
DEST=/opt/pilat
STATE_DIR=/var/lib/pilat/terraform

# Fichiers édités sous Windows : on retire d'éventuels CRLF avant copie
find "$SRC" -type f -exec sed -i 's/\r$//' {} +

# Copie en place (rsync garde les dossiers montés dans les conteneurs ;
# .terraform et le lock sont conservés pour éviter un init complet à chaque fois)
mkdir -p "$DEST" "$STATE_DIR" /var/lib/pilat/k6
rsync -a --checksum --delete \
  --exclude '.terraform/' --exclude '.terraform.lock.hcl' \
  "$SRC"/ "$DEST"/

# Terraform appartient à l'utilisateur vagrant (membre du groupe docker) :
# il peut le piloter en SSH sans sudo, avec le même état que le provisionnement.
chown -R vagrant:vagrant "$DEST" /var/lib/pilat

# Commande kuma-sync : applique apps/uptime-kuma/monitors.yaml sur Uptime Kuma
install -m 0755 "$DEST/apps/uptime-kuma/kuma-sync.sh" /usr/local/bin/kuma-sync

# Commandes des tests de charge : toxi (pannes Toxiproxy) et charge (scénarios k6)
install -m 0755 "$DEST/apps/toxiproxy/toxi.sh" /usr/local/bin/toxi
install -m 0755 "$DEST/apps/k6/charge.sh" /usr/local/bin/charge

# Stockage Docker (volumes, journaux, images) mesuré toutes les 5 min pour node-exporter
# (collecteur textfile) : onglet Matériel du tableau de bord SRE et ses prévisions
install -m 0755 "$DEST/apps/node-exporter/stockage-docker.sh" /usr/local/bin/stockage-docker
install -d -m 0755 /var/lib/pilat/textfile
cat > /etc/systemd/system/pilat-stockage-docker.service <<'EOF'
[Unit]
Description=Mesure du stockage Docker pour node-exporter (onglet Matériel du tableau SRE)
After=docker.service
Requires=docker.service

[Service]
Type=oneshot
Nice=10
IOSchedulingClass=idle
ExecStart=/usr/local/bin/stockage-docker /var/lib/pilat/textfile
EOF
cat > /etc/systemd/system/pilat-stockage-docker.timer <<'EOF'
[Unit]
Description=Mesure du stockage Docker toutes les 5 min

[Timer]
OnBootSec=1min
OnUnitActiveSec=5min
AccuracySec=10s

[Install]
WantedBy=timers.target
EOF
systemctl daemon-reload
systemctl enable --now pilat-stockage-docker.timer
systemctl start pilat-stockage-docker.service || echo "Mesure du stockage Docker en échec : journalctl -u pilat-stockage-docker" >&2

cd "$DEST/terraform"
tf() { runuser -u vagrant -- terraform "$@"; }
# init a besoin du registre Terraform : on retente en cas de coupure réseau passagère
for attempt in 1 2 3; do
  tf init -input=false && break
  [ "$attempt" -eq 3 ] && exit 1
  echo "terraform init a échoué (tentative $attempt/3), nouvel essai dans 10 s"; sleep 10
done
tf fmt -recursive >/dev/null || true
tf apply -input=false -auto-approve
tf output urls

# Contrôle du site
for i in $(seq 1 30); do
  if curl -fsS http://127.0.0.1/healthz >/dev/null; then
    echo "Site Pilat Industries en ligne : http://$(hostname -I | awk '{print $1}')/"
    exit 0
  fi
  sleep 1
done
echo "Le site ne répond pas" >&2
docker logs --tail 50 pilat-web || true
exit 1
