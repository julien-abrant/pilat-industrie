# OpenTelemetry Collector : point d'entrée OTLP des apps — apps/otel-collector
# Traces -> Tempo, métriques -> exposées à Prometheus (:8889 interne), logs -> Loki.

module "otel_collector" {
  source      = "./modules/service"
  name        = "otel-collector"
  app         = "otel-collector"
  category    = "Collecte"
  description = "Entrée OTLP : 4317 gRPC, 4318 HTTP"

  image        = local.images.otel_collector
  network_name = docker_network.apps.name
  ports = [
    { internal = 4317, external = 4317 },
    { internal = 4318, external = 4318 },
  ]
  command = ["--config=/etc/otelcol-pilat/config.yaml"]

  config_mount = { source = "${var.apps_root}/otel-collector", target = "/etc/otelcol-pilat" }

  depends_on = [module.tempo, module.loki]
}
