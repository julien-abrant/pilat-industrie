# Alloy (successeur de Promtail) : lit les logs de tous les conteneurs et les envoie à Loki — apps/alloy

module "alloy" {
  source      = "./modules/service"
  name        = "alloy"
  app         = "alloy"
  category    = "Collecte"
  description = "Collecte des logs Docker vers Loki"
  web_port    = 12345

  image        = local.images.alloy
  network_name = docker_network.apps.name
  ports        = [{ internal = 12345, external = 12345 }]
  user         = "0" # accès au socket Docker
  command = [
    "run",
    "--server.http.listen-addr=0.0.0.0:12345",
    "--storage.path=/var/lib/alloy/data",
    "/etc/alloy/pilat/config.alloy",
  ]

  config_mount = { source = "${var.apps_root}/alloy", target = "/etc/alloy/pilat" }
  binds        = [{ host_path = "/var/run/docker.sock", container_path = "/var/run/docker.sock" }]
  data_volumes = { data = "/var/lib/alloy/data" }

  depends_on = [module.loki]
}
