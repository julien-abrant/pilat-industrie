# Prometheus : collecte les métriques, évalue les alertes, reçoit celles de Tempo — apps/prometheus

module "prometheus" {
  source      = "./modules/service"
  name        = "prometheus"
  app         = "prometheus"
  category    = "Supervision"
  description = "Métriques et règles d'alerte"
  web_port    = 9090

  image        = local.images.prometheus
  network_name = docker_network.apps.name
  ports        = [{ internal = 9090, external = 9090 }]
  command = [
    "--config.file=/etc/prometheus/pilat/prometheus.yml",
    "--storage.tsdb.path=/prometheus",
    "--storage.tsdb.retention.time=100d", # fenêtre de 30 jours du SLO + 90 jours d'historique simulé (apps/prometheus/historique)
    "--web.enable-lifecycle",
    "--web.enable-remote-write-receiver", # métriques générées par Tempo et par k6 (commande charge)
  ]

  config_mount = { source = "${var.apps_root}/prometheus", target = "/etc/prometheus/pilat" }
  data_volumes = { data = "/prometheus" }

  # node-exporter est sur le réseau de la VM : joint via la passerelle Docker
  extra_hosts = { "host.docker.internal" = "host-gateway" }
}
