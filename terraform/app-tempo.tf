# Tempo : stockage des traces ; génère les métriques RED et la carte des services pour Prometheus — apps/tempo

module "tempo" {
  source      = "./modules/service"
  name        = "tempo"
  app         = "tempo"
  category    = "Stockage"
  description = "Stockage des traces (API)"
  web_port    = 3200
  web_path    = "/status"

  image        = local.images.tempo
  network_name = docker_network.apps.name
  ports        = [{ internal = 3200, external = 3200 }]
  user         = "0" # écriture dans le volume /var/tempo
  command      = ["-config.file=/etc/tempo/pilat/tempo.yaml"]

  config_mount = { source = "${var.apps_root}/tempo", target = "/etc/tempo/pilat" }
  data_volumes = { data = "/var/tempo" }
}
