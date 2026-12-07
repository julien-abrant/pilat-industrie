# cAdvisor : métriques de chaque conteneur (CPU, mémoire, réseau)

module "cadvisor" {
  source      = "./modules/service"
  name        = "cadvisor"
  app         = "cadvisor"
  category    = "Collecte"
  description = "Métriques des conteneurs"
  web_port    = 8081
  web_path    = "/containers/"

  image        = local.images.cadvisor
  network_name = docker_network.apps.name
  ports        = [{ internal = 8080, external = 8081 }]
  command      = ["--docker_only=true", "--housekeeping_interval=15s"]
  privileged   = true
  devices      = ["/dev/kmsg"]

  binds = [
    { host_path = "/", container_path = "/rootfs" },
    { host_path = "/var/run", container_path = "/var/run" },
    { host_path = "/sys", container_path = "/sys" },
    { host_path = "/var/lib/docker", container_path = "/var/lib/docker" },
    { host_path = "/dev/disk", container_path = "/dev/disk" },
  ]
}
