locals {
  # Toutes les apps déployées, pour construire les sorties
  services = {
    "site-pilat"        = module.site_pilat
    "portail"           = module.portail
    "demo-flask"        = module.demo_flask
    "prometheus"        = module.prometheus
    "alertmanager"      = module.alertmanager
    "grafana"           = module.grafana
    "mailpit"           = module.mailpit
    "uptime-kuma"       = module.uptime_kuma
    "node-exporter"     = module.node_exporter
    "cadvisor"          = module.cadvisor
    "blackbox-exporter" = module.blackbox_exporter
    "nginx-exporter"    = module.nginx_exporter
    "alloy"             = module.alloy
    "otel-collector"    = module.otel_collector
    "loki"              = module.loki
    "tempo"             = module.tempo
    "glpi"              = module.glpi
    "glpi-db"           = module.glpi_db
    "toxiproxy"         = module.toxiproxy
    "sre-dashboard"     = module.sre_dashboard
  }
}

output "urls" {
  description = "Interfaces web des apps (le portail donne la même liste en direct)"
  value = {
    for app, svc in local.services :
    app => "http://${var.public_host}:${svc.web.port}${svc.web.path}" if svc.web != null
  }
}

output "ports" {
  description = "Ports publiés sur la VM, par conteneur"
  value       = { for app, svc in local.services : svc.name => svc.ports if length(svc.ports) > 0 }
}

output "admin_username" {
  description = "Compte administrateur de Grafana, GLPI et Uptime Kuma (mot de passe : variable admin_password)"
  value       = var.admin_username
}

output "glpi_db_password" {
  description = "Mot de passe de l'utilisateur glpi de MariaDB"
  value       = random_password.glpi_db.result
  sensitive   = true
}
