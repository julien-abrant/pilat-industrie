# Réseau commun : chaque conteneur y est joignable par son nom (ex. http://loki:3100)
resource "docker_network" "apps" {
  name = "pilat-apps"
}
