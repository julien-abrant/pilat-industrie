# Portail : liste en direct les apps déployées par Terraform, leurs ports et un lien — apps/portail
# Lit l'API Docker via le socket (lecture de /containers/json uniquement côté application).

module "portail" {
  source      = "./modules/service"
  name        = "portail"
  app         = "portail"
  category    = "Applications"
  description = "Liste des outils de SRV-PILAT"
  web_port    = 8000

  image        = local.images.portail
  network_name = docker_network.apps.name
  ports        = [{ internal = 8000, external = 8000 }]
  command      = ["python", "/app/server.py"]
  user         = "0"

  config_mount = { source = "${var.apps_root}/portail", target = "/app" }
  binds        = [{ host_path = "/var/run/docker.sock", container_path = "/var/run/docker.sock" }]

  healthcheck = {
    test = ["CMD", "wget", "-qO-", "http://127.0.0.1:8000/healthz"]
  }
}
