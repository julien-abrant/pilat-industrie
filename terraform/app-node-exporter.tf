# Node exporter : métriques de la VM (CPU, mémoire, disque, réseau)
# Sur le réseau de la VM (host) pour voir ses vraies interfaces ; Prometheus le joint via host.docker.internal.
# Collecteur textfile : /var/lib/pilat/textfile, où le timer pilat-stockage-docker (provision/deploy-apps.sh)
# écrit la place occupée par les volumes, journaux et images Docker (apps/node-exporter/stockage-docker.sh).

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
  command      = ["--path.rootfs=/host", "--web.listen-address=:9100", "--collector.textfile.directory=/host/var/lib/pilat/textfile"]
  binds        = [{ host_path = "/", container_path = "/host" }]
}
