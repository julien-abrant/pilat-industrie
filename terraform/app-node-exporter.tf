# Node exporter : métriques de la VM (CPU, mémoire, disque, réseau)
# Sur le réseau de la VM (host) pour voir ses vraies interfaces ; Prometheus le joint via host.docker.internal.

module "node_exporter" {
  source      = "./modules/service"
  name        = "node-exporter"
  app         = "node-exporter"
  category    = "Collecte"
  description = "Métriques de la VM (CPU, mémoire, disque)"
  web_port    = 9100
  web_path    = "/metrics"

  image        = local.images.node_exporter
  network_mode = "host"
  pid_mode     = "host"
  command      = ["--path.rootfs=/host", "--web.listen-address=:9100"]
  binds        = [{ host_path = "/", container_path = "/host" }]
}
