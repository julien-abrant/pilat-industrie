# demo-nginx-exporter : métriques nginx du site (stub_status de pilat-web sur le port 8080 interne)

module "nginx_exporter" {
  source      = "./modules/service"
  name        = "nginx-exporter"
  app         = "demo-nginx-exporter"
  category    = "Collecte"
  description = "Métriques nginx du site (demo-nginx-exporter)"
  web_port    = 9113
  web_path    = "/metrics"

  image        = local.images.nginx_exporter
  network_name = docker_network.apps.name
  ports        = [{ internal = 9113, external = 9113 }]
  command      = ["--nginx.scrape-uri=http://pilat-web:8080/stub_status"]
}
