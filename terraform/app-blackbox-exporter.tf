# Blackbox exporter : sondes HTTP des apps (cibles listées dans apps/prometheus/prometheus.yml)

module "blackbox_exporter" {
  source      = "./modules/service"
  name        = "blackbox-exporter"
  app         = "blackbox-exporter"
  category    = "Collecte"
  description = "Sondes HTTP des applications"
  web_port    = 9115

  image        = local.images.blackbox_exporter
  network_name = docker_network.apps.name
  ports        = [{ internal = 9115, external = 9115 }]
  command      = ["--config.file=/etc/blackbox/blackbox.yml"]

  config_mount = { source = "${var.apps_root}/blackbox-exporter", target = "/etc/blackbox" }
}
