# API de démo instrumentée OpenTelemetry, image construite dans la VM — apps/demo-flask
# Traces, métriques et logs partent en OTLP vers otel-collector.

module "demo_flask" {
  source      = "./modules/service"
  name        = "demo-flask"
  app         = "demo-flask"
  category    = "Applications"
  description = "API de démo instrumentée OpenTelemetry"
  web_port    = 5000

  image         = local.images.demo_flask
  build_context = "${var.apps_root}/demo-flask"
  network_name  = docker_network.apps.name
  ports         = [{ internal = 5000, external = 5000 }]

  env = {
    TRAFFIC            = "1"      # générateur de trafic interne
    TRAFFIC_INTERVAL   = "2"      # secondes entre deux requêtes
    TRAFFIC_ERROR_RATE = "0.0005" # part des appels sur /error (0,05 %), sous le SLO de 99,9 %
  }

  depends_on = [module.otel_collector]
}
