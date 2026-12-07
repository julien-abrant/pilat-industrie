#!/bin/sh
# Compte administrateur GLPI, lancé par Terraform (terraform/app-glpi.tf) une fois GLPI installé.
# - le super-admin "glpi" (id 2) prend l'identifiant ADMIN_USER et le mot de passe ADMIN_PASSWORD
# - les autres comptes par défaut (post-only, tech, normal : id 3 à 5) sont désactivés
# Variables attendues : ADMIN_USER, ADMIN_PASSWORD, DB_PASSWORD. Idempotent.
set -eu

sql() { docker exec -e MYSQL_PWD="$DB_PASSWORD" glpi-db mariadb -uglpi -N glpi -e "$1"; }

# GLPI s'installe seul au premier démarrage : on attend que ses comptes existent
waited=0
until [ "$(sql 'SELECT COUNT(*) FROM glpi_users WHERE id = 2' 2>/dev/null || true)" = "1" ]; do
  [ "$waited" -ge 600 ] && { echo "GLPI ne s'est pas installé en 10 min" >&2; exit 1; }
  sleep 5; waited=$((waited + 5))
done
sleep 5

# Hachage fait par PHP, comme GLPI (password_hash)
hash=$(docker exec -e P="$ADMIN_PASSWORD" glpi php -r 'echo password_hash(getenv("P"), PASSWORD_DEFAULT);')

sql "UPDATE glpi_users SET name = '$ADMIN_USER', password = '$hash', password_last_update = NOW(), is_active = 1 WHERE id = 2;
     UPDATE glpi_users SET is_active = 0 WHERE id IN (3, 4, 5);"
echo "GLPI : compte $ADMIN_USER prêt, comptes post-only / tech / normal désactivés"