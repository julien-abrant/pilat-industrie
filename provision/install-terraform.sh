#!/usr/bin/env bash
# Installe Terraform depuis le dépôt officiel HashiCorp (Debian), plus rsync,
# et prépare le shell pour piloter Terraform en SSH.
set -euo pipefail
export DEBIAN_FRONTEND=noninteractive

if command -v terraform >/dev/null 2>&1 && command -v rsync >/dev/null 2>&1; then
  echo "Terraform déjà installé : $(terraform version | head -1)"
else
  apt-get update -y
  apt-get install -y ca-certificates curl gnupg rsync

  install -m 0755 -d /usr/share/keyrings
  curl -fsSL https://apt.releases.hashicorp.com/gpg | gpg --dearmor --yes -o /usr/share/keyrings/hashicorp-archive-keyring.gpg
  . /etc/os-release
  echo "deb [arch=$(dpkg --print-architecture) signed-by=/usr/share/keyrings/hashicorp-archive-keyring.gpg] https://apt.releases.hashicorp.com ${VERSION_CODENAME} main" \
    > /etc/apt/sources.list.d/hashicorp.list

  apt-get update -y
  apt-get install -y terraform
  terraform version | head -1
fi

# Environnement shell : variable, raccourcis et autocomplétion
cat > /etc/profile.d/pilat-terraform.sh <<'EOF'
# Pilotage Terraform de SRV-PILAT
export PILAT_TF=/opt/pilat/terraform
alias tf='terraform -chdir=/opt/pilat/terraform'
alias cdtf='cd /opt/pilat/terraform'
[ -n "${BASH_VERSION:-}" ] && complete -C /usr/bin/terraform terraform
EOF
chmod 0644 /etc/profile.d/pilat-terraform.sh

# Message d'accueil
cat > /etc/motd <<'EOF'

  SRV-PILAT — applications déployées par Terraform
  ------------------------------------------------
  Code Terraform : /opt/pilat/terraform   (cdtf pour y aller)
  Applications   : /opt/pilat/apps
  État           : /var/lib/pilat/terraform/terraform.tfstate

  tf plan | tf apply | tf output | tf state list | tf destroy -target=...

  Attention : un "vagrant provision" côté Windows réécrit /opt/pilat
  avec les fichiers du PC. Reportez-y vos modifications.

EOF
