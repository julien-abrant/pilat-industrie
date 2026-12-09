# GLPI : gestion de parc et helpdesk, avec sa base MariaDB
# GLPI s'installe seul au premier démarrage (variables GLPI_DB_*), puis set-admin.sh règle le compte admin.

resource "random_password" "glpi_db_root" {
  length  = 24
  special = false
}

resource "random_password" "glpi_db" {
  length  = 24
  special = false
}

module "glpi_db" {
  source      = "./modules/service"
  name        = "glpi-db"
  app         = "glpi"
  category    = "Outils IT"
  description = "Base MariaDB de GLPI"

  image        = local.images.glpi_db
  network_name = docker_network.apps.name

  env = {
    MARIADB_ROOT_PASSWORD = random_password.glpi_db_root.result
    MARIADB_DATABASE      = "glpi"
    MARIADB_USER          = "glpi"
    MARIADB_PASSWORD      = random_password.glpi_db.result
  }
  data_volumes = { data = "/var/lib/mysql" }

  healthcheck = {
    test         = ["CMD", "healthcheck.sh", "--connect", "--innodb_initialized"]
    interval     = "10s"
    start_period = "30s"
  }
  # GLPI s'installe au premier démarrage : la base doit être prête avant
  wait         = true
  wait_timeout = 180
}

module "glpi" {
  source      = "./modules/service"
  name        = "glpi"
  app         = "glpi"
  category    = "Outils IT"
  description = "Gestion de parc et helpdesk"
  web_port    = 8080

  image        = local.images.glpi
  network_name = docker_network.apps.name
  ports        = [{ internal = 80, external = 8080 }]

  env = {
    GLPI_DB_HOST     = "glpi-db"
    GLPI_DB_PORT     = "3306"
    GLPI_DB_NAME     = "glpi"
    GLPI_DB_USER     = "glpi"
    GLPI_DB_PASSWORD = random_password.glpi_db.result
  }
  data_volumes = { data = "/var/glpi" }

  depends_on = [module.glpi_db]
}

# Compte administrateur et API REST : apps/glpi/set-admin.sh, relancé si GLPI est recréé,
# si le compte change ou si le script change
resource "terraform_data" "glpi_admin" {
  triggers_replace = [module.glpi.id, var.admin_username, sha256(var.admin_password), filesha256("${var.apps_root}/glpi/set-admin.sh")]

  provisioner "local-exec" {
    command = "sh ${var.apps_root}/glpi/set-admin.sh"
    environment = {
      ADMIN_USER     = var.admin_username
      ADMIN_PASSWORD = var.admin_password
      DB_PASSWORD    = random_password.glpi_db.result
    }
  }
}
