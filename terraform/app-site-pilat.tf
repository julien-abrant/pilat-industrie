# Site vitrine Pilat Industries (nginx) — apps/site-pilat
# Le port 8080 (stub_status) n'est pas publié : seul nginx-exporter le lit, via le réseau des apps.

module "site_pilat" {
  source      = "./modules/service"
  name        = "pilat-web"
  app         = "site-pilat"
  category    = "Applications"
  description = "Site vitrine de Pilat Industries"
  web_port    = 80

  image        = local.images.site_pilat
  network_name = docker_network.apps.name
  ports        = [{ internal = 80, external = 80 }]

  config_mount = { source = "${var.apps_root}/site-pilat/conf.d", target = "/etc/nginx/conf.d" }
  binds        = [{ host_path = "${var.apps_root}/site-pilat/html", container_path = "/usr/share/nginx/html" }]

  healthcheck = {
    test = ["CMD", "wget", "-qO-", "http://127.0.0.1/healthz"]
  }
}
