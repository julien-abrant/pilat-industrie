# Alertmanager : reçoit les alertes de Prometheus et les envoie par mail dans Mailpit — apps/alertmanager

module "alertmanager" {
  source      = "./modules/service"
  name        = "alertmanager"
  app         = "alertmanager"
  category    = "Supervision"
  description = "Routage des alertes vers Mailpit"
  web_port    = 9093

  image        = local.images.alertmanager
  network_name = docker_network.apps.name
  ports        = [{ internal = 9093, external = 9093 }]
  command = [
    "--config.file=/etc/alertmanager/pilat/alertmanager.yml",
    "--storage.path=/alertmanager",
  ]

  config_mount = { source = "${var.apps_root}/alertmanager", target = "/etc/alertmanager/pilat" }
  data_volumes = { data = "/alertmanager" }

  depends_on = [module.mailpit]
}
