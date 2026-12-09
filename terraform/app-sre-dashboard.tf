# Tableau de bord SRE : SLO global et par catégorie, conteneurs et leurs logs, VM, alertes, matériel, tickets GLPI — apps/sre-dashboard
# Interface maison : un petit serveur Python sert la page et relaie en lecture seule
# Prometheus, Alertmanager, Loki (logs), demo-flask (/chaos), Toxiproxy (/proxies) et GLPI (tickets).

module "sre_dashboard" {
  source      = "./modules/service"
  name        = "sre-dashboard"
  app         = "sre-dashboard"
  category    = "Supervision"
  description = "Tableau de bord SRE : SLO global et par catégorie, logs, alertes, tickets GLPI"
  web_port    = 8090

  image        = local.images.sre_dashboard
  network_name = docker_network.apps.name
  ports        = [{ internal = 8090, external = 8090 }]
  command      = ["python", "/app/server.py"]

  config_mount = { source = "${var.apps_root}/sre-dashboard", target = "/app" }

  # Onglet Tickets GLPI : le serveur ouvre la session de l'API GLPI avec le compte administrateur
  # (API activée par apps/glpi/set-admin.sh) ; « mes tickets » sont donc ceux de ce compte
  env = {
    GLPI_URL      = "http://glpi"
    GLPI_USER     = var.admin_username
    GLPI_PASSWORD = var.admin_password
  }

  healthcheck = {
    test = ["CMD", "wget", "-qO-", "http://127.0.0.1:8090/healthz"]
  }

  depends_on = [module.prometheus, module.alertmanager, module.loki]
}
