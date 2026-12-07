# Loki : stockage des logs (reçus d'Alloy et de l'OTel Collector) — apps/loki

module "loki" {
  source      = "./modules/service"
  name        = "loki"
  app         = "loki"
  category    = "Stockage"
  description = "Stockage des logs (API)"
  web_port    = 3100
  web_path    = "/services"

  image        = local.images.loki
  network_name = docker_network.apps.name
  ports        = [{ internal = 3100, external = 3100 }]
  command      = ["-config.file=/etc/loki/pilat/loki.yaml"]

  config_mount = { source = "${var.apps_root}/loki", target = "/etc/loki/pilat" }
  data_volumes = { data = "/loki" }
}
