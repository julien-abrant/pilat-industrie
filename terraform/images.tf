# Versions des images : un seul endroit pour les mettre à jour.
# Après modification :  tf plan  puis  tf apply

locals {
  images = {
    # Applications
    site_pilat    = "nginx:1.27-alpine"
    portail       = "python:3.12-alpine"
    sre_dashboard = "python:3.12-alpine" # tableau de bord SRE maison (apps/sre-dashboard)
    demo_flask    = "pilat/demo-flask:latest" # construite dans la VM depuis apps/demo-flask

    # Supervision
    prometheus   = "prom/prometheus:v3.16.0"
    alertmanager = "prom/alertmanager:v0.35.1"
    grafana      = "grafana/grafana:13.2.7"
    mailpit      = "axllent/mailpit:v1.34.1"
    uptime_kuma  = "louislam/uptime-kuma:2.5.13"

    # Collecte
    node_exporter     = "prom/node-exporter:v1.13.1"
    cadvisor          = "gcr.io/cadvisor/cadvisor:v0.55.1"
    blackbox_exporter = "prom/blackbox-exporter:v0.30.0"
    nginx_exporter    = "nginx/nginx-prometheus-exporter:1.5.4"
    alloy             = "grafana/alloy:v1.22.0"
    otel_collector    = "otel/opentelemetry-collector-contrib:0.166.0"

    # Stockage
    loki  = "grafana/loki:3.7.11"
    tempo = "grafana/tempo:2.10.10"

    # Outils IT
    glpi    = "glpi/glpi:11.0.14"
    glpi_db = "mariadb:11.8.10"

    # Tests de charge et de pannes
    toxiproxy = "ghcr.io/shopify/toxiproxy:2.13.0"
    k6        = "grafana/k6:1.8.3" # pas de conteneur permanent : commande charge
  }
}
