#!/bin/sh
# Compte administrateur GLPI, lancé par Terraform (terraform/app-glpi.tf) une fois GLPI installé.
# - le super-admin "glpi" (id 2) prend l'identifiant ADMIN_USER et le mot de passe ADMIN_PASSWORD
# - les autres comptes par défaut (post-only, tech, normal : id 3 à 5) sont désactivés
# - l'API REST est activée, avec connexion par identifiant, pour le seul réseau Docker pilat-apps :
#   l'onglet Tickets GLPI du tableau de bord SRE (apps/sre-dashboard) s'en sert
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

# API REST (apirest.php) : activée par la console de GLPI, qui vide aussi son cache de configuration
docker exec glpi php bin/console config:set enable_api 1 >/dev/null
docker exec glpi php bin/console config:set enable_api_login_credentials 1 >/dev/null
# Client d'API : les conteneurs du réseau pilat-apps seulement (le client « localhost » d'origine reste)
subnet=$(docker network inspect pilat-apps -f '{{(index .IPAM.Config 0).Subnet}}')
net=${subnet%/*}; bits=${subnet#*/}
client="pilat-apps (tableau de bord SRE)"
sql "DELETE FROM glpi_apiclients WHERE name = '$client';
     INSERT INTO glpi_apiclients (entities_id, is_recursive, name, is_active, ipv4_range_start, ipv4_range_end, dolog_method, date_creation, date_mod)
     VALUES (0, 1, '$client', 1, INET_ATON('$net'), INET_ATON('$net') + POW(2, 32 - $bits) - 1, 0, NOW(), NOW());"
echo "GLPI : API REST activée pour le réseau $subnet"