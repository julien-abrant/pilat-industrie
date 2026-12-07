#!/usr/bin/env bash
# Installe Docker Engine, Buildx et Compose depuis le dépôt officiel Docker (Debian).
set -euo pipefail
export DEBIAN_FRONTEND=noninteractive

if command -v docker >/dev/null 2>&1; then
  echo "Docker déjà installé : $(docker --version)"
  exit 0
fi

# Prérequis + démons Hyper-V (remontée de l'IP à l'hôte)
apt-get update -y
apt-get install -y ca-certificates curl gnupg hyperv-daemons

# Retirer d'éventuels paquets Docker non officiels
for pkg in docker.io docker-doc docker-compose podman-docker containerd runc; do
  apt-get remove -y "$pkg" >/dev/null 2>&1 || true
done

# Clé et dépôt Docker
install -m 0755 -d /etc/apt/keyrings
curl -fsSL https://download.docker.com/linux/debian/gpg -o /etc/apt/keyrings/docker.asc
chmod a+r /etc/apt/keyrings/docker.asc
. /etc/os-release
echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/debian ${VERSION_CODENAME} stable" \
  > /etc/apt/sources.list.d/docker.list

apt-get update -y
apt-get install -y docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin

systemctl enable --now docker

# Docker sans sudo pour l'utilisateur vagrant
usermod -aG docker vagrant

docker --version
docker compose version
echo "Docker installé. IP de la VM : $(hostname -I | awk '{print $1}')"
