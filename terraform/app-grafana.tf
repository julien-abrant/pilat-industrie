# Grafana : sources Prometheus / Loki / Tempo / Alertmanager et tableaux de bord provisionnés — apps/grafana


module "grafana" {
  source      = "./modules/service"
  name        = "grafana"
  app         = "grafana"
  category    = "Supervision"
  description = "Tableaux de bord, logs et traces"
  web_port    = 3000

  image        = local.images.grafana
  network_name = docker_network.apps.name
  ports        = [{ internal = 3000, external = 3000 }]

  env = {
    GF_SECURITY_ADMIN_USER         = var.admin_username
    GF_SECURITY_ADMIN_PASSWORD     = var.admin_password
    GF_USERS_DEFAULT_LANGUAGE      = "fr-FR"
    GF_ANALYTICS_REPORTING_ENABLED = "false"
    GF_SMTP_ENABLED                = "true"
    GF_SMTP_HOST                   = "mailpit:1025"
    GF_SMTP_FROM_ADDRESS           = "grafana@pilat.local"
    GF_SMTP_SKIP_VERIFY            = "true"
  }

  # Deux montages (provisioning et dashboards) : l'empreinte porte sur tout apps/grafana
  config_dir = "${var.apps_root}/grafana"
  binds = [
    { host_path = "${var.apps_root}/grafana/provisioning", container_path = "/etc/grafana/provisioning" },
    { host_path = "${var.apps_root}/grafana/dashboards", container_path = "/etc/grafana/dashboards" },
  ]
  data_volumes = { data = "/var/lib/grafana" }

  depends_on = [module.prometheus, module.loki, module.tempo, module.alertmanager]
}

# GF_SECURITY_ADMIN_PASSWORD ne compte qu'au premier démarrage : on réapplique le mot de passe
# à chaque recréation du conteneur ou changement de la variable admin_password.
resource "terraform_data" "grafana_admin" {
  triggers_replace = [module.grafana.id, sha256(var.admin_password)]

  provisioner "local-exec" {
    command = <<-EOT
      for i in $(seq 1 24); do
        docker exec -e P grafana sh -c 'grafana cli admin reset-admin-password "$P"' >/dev/null 2>&1 \
          && echo "Grafana : mot de passe admin appliqué" && exit 0
        sleep 5
      done
      echo "Grafana : impossible d'appliquer le mot de passe admin" >&2; exit 1
    EOT
    environment = { P = var.admin_password }
  }
}
