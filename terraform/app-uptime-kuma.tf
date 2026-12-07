# Uptime Kuma : supervision de disponibilité (sondes et notifications créées dans son interface)

module "uptime_kuma" {
  source      = "./modules/service"
  name        = "uptime-kuma"
  app         = "uptime-kuma"
  category    = "Supervision"
  description = "Supervision de disponibilité"
  web_port    = 3001

  image        = local.images.uptime_kuma
  network_name = docker_network.apps.name
  ports        = [{ internal = 3001, external = 3001 }]
  data_volumes = { data = "/app/data" }

  env = {
    UPTIME_KUMA_DB_TYPE = "sqlite" # évite l'écran de choix de la base au premier démarrage
  }

  # Pour sonder node-exporter, qui est sur le réseau de la VM
  extra_hosts = { "host.docker.internal" = "host-gateway" }
}

# Compte administrateur, notification mail et sondes (apps/uptime-kuma/monitors.yaml),
# appliqués par kuma-sync.sh (Uptime Kuma n'a pas de provider Terraform officiel).
# Relancé quand Kuma est recréé, quand le compte change ou quand les sondes changent ;
# la commande kuma-sync dans la VM fait la même chose à la demande.
resource "terraform_data" "uptime_kuma_sync" {
  triggers_replace = [
    module.uptime_kuma.id,
    var.admin_username,
    sha256(var.admin_password),
    filesha1("${var.apps_root}/uptime-kuma/monitors.yaml"),
    filesha1("${var.apps_root}/uptime-kuma/sync.py"),
  ]

  provisioner "local-exec" {
    command = "bash ${var.apps_root}/uptime-kuma/kuma-sync.sh --setup --wait 300"
    environment = {
      KUMA_USERNAME = var.admin_username
      KUMA_PASSWORD = var.admin_password
    }
  }
}
