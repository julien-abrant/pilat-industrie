# Mailpit : serveur SMTP de test (1025) et webmail (8025) — aucun mail ne sort de la VM

module "mailpit" {
  source      = "./modules/service"
  name        = "mailpit"
  app         = "mailpit"
  category    = "Supervision"
  description = "Boîte mail de test (SMTP sur 1025)"
  web_port    = 8025

  image        = local.images.mailpit
  network_name = docker_network.apps.name
  ports = [
    { internal = 8025, external = 8025 },
    { internal = 1025, external = 1025 },
  ]

  env = {
    MP_MAX_MESSAGES             = "5000"
    MP_SMTP_AUTH_ACCEPT_ANY     = "1"
    MP_SMTP_AUTH_ALLOW_INSECURE = "1"
    MP_DATABASE                 = "/data/mailpit.db"
  }
  data_volumes = { data = "/data" }
}
