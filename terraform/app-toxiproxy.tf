# Toxiproxy : proxy TCP qui injecte des pannes (latence, débit, coupures) — apps/toxiproxy
# Les proxys sont déclarés dans apps/toxiproxy/config/toxiproxy.json et créés au démarrage.
# Un test qui passe par un proxy (port 1xxxx) subit les « toxiques » qu'on y ajoute ;
# l'accès direct à l'app n'est pas touché. Pilotage : commande toxi dans la VM.

module "toxiproxy" {
  source      = "./modules/service"
  name        = "toxiproxy"
  app         = "toxiproxy"
  category    = "Tests"
  description = "Injection de pannes réseau (API, liste des proxys)"
  web_port    = 8474
  web_path    = "/proxies"

  image        = local.images.toxiproxy
  network_name = docker_network.apps.name
  ports = [
    { internal = 8474, external = 8474 },   # API (toxi, Prometheus)
    { internal = 18080, external = 18080 }, # proxy -> pilat-web:80
    { internal = 15000, external = 15000 }, # proxy -> demo-flask:5000
    { internal = 18090, external = 18090 }, # proxy -> glpi:80
    { internal = 13000, external = 13000 }, # proxy -> grafana:3000
  ]
  command = [
    "-host=0.0.0.0",
    "-config=/config/toxiproxy.json",
    "-proxy-metrics",   # trafic par proxy, pour Prometheus
    "-runtime-metrics", # mémoire, goroutines
  ]

  config_mount = { source = "${var.apps_root}/toxiproxy/config", target = "/config" }

  # Les cibles sont résolues à chaque connexion : pas d'ordre de démarrage imposé,
  # mais les apps doivent exister pour que les proxys servent quelque chose.
  depends_on = [module.site_pilat, module.demo_flask, module.glpi, module.grafana]
}
