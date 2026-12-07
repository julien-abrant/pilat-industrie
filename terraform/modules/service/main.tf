# Module service : une application = une image + un conteneur (+ volumes de données).
#
# - config_mount : dossier de config monté en lecture seule ; si son contenu change,
#   son empreinte (label pilat.config-sha1) change et le conteneur est recréé.
# - build_context : l'image est construite dans la VM au lieu d'être téléchargée.
# - Les labels pilat.* décrivent l'app pour le portail (catégorie, description, lien).

locals {
  host_network = var.network_mode == "host"

  # Dossier dont l'empreinte déclenche la recréation du conteneur
  config_dir = var.config_mount != null ? var.config_mount.source : var.config_dir

  config_sha1 = local.config_dir == null ? "" : sha1(join("", [
    for f in sort(fileset(local.config_dir, "**")) : filesha1("${local.config_dir}/${f}")
  ]))

  build_sha1 = var.build_context == null ? "" : sha1(join("", [
    for f in sort(fileset(var.build_context, "**")) : filesha1("${var.build_context}/${f}")
  ]))

  binds = concat(
    var.config_mount == null ? [] : [{
      host_path      = var.config_mount.source
      container_path = var.config_mount.target
      read_only      = true
    }],
    var.binds,
  )

  labels = merge(
    {
      "pilat.app"         = var.app
      "pilat.managed-by"  = "terraform"
      "pilat.config-sha1" = local.config_sha1
      "pilat.category"    = var.category
      "pilat.description" = var.description
      "pilat.image"       = var.image
    },
    var.web_port == null ? {} : {
      "pilat.web-port" = tostring(var.web_port)
      "pilat.web-path" = var.web_path
    },
  )
}

resource "docker_image" "this" {
  name         = var.image
  keep_locally = true

  dynamic "build" {
    for_each = var.build_context == null ? [] : [var.build_context]
    content {
      context = build.value
      tag     = [var.image]
    }
  }

  triggers = var.build_context == null ? null : { build_sha1 = local.build_sha1 }
}

resource "docker_volume" "data" {
  for_each = var.data_volumes
  name     = "${var.name}-${each.key}"
}

resource "docker_container" "this" {
  name       = var.name
  image      = docker_image.this.image_id
  restart    = "unless-stopped"
  command    = var.command
  env        = [for k, v in var.env : "${k}=${v}"]
  user       = var.user
  privileged = var.privileged
  memory     = var.memory_mb

  network_mode = local.host_network ? "host" : null
  pid_mode     = var.pid_mode

  wait         = var.wait
  wait_timeout = var.wait_timeout

  dynamic "ports" {
    for_each = local.host_network ? [] : var.ports
    content {
      internal = ports.value.internal
      external = ports.value.external
    }
  }

  dynamic "networks_advanced" {
    for_each = local.host_network ? [] : [var.network_name]
    content {
      name = networks_advanced.value
    }
  }

  dynamic "volumes" {
    for_each = local.binds
    content {
      host_path      = volumes.value.host_path
      container_path = volumes.value.container_path
      read_only      = volumes.value.read_only
    }
  }

  dynamic "volumes" {
    for_each = var.data_volumes
    content {
      volume_name    = docker_volume.data[volumes.key].name
      container_path = volumes.value
    }
  }

  dynamic "host" {
    for_each = var.extra_hosts
    content {
      host = host.key
      ip   = host.value
    }
  }

  dynamic "devices" {
    for_each = var.devices
    content {
      # Valeurs explicites, sinon Docker les remplit et Terraform recrée le conteneur à chaque plan
      host_path      = devices.value
      container_path = devices.value
      permissions    = "rwm"
    }
  }

  dynamic "healthcheck" {
    for_each = var.healthcheck == null ? [] : [var.healthcheck]
    content {
      test         = healthcheck.value.test
      interval     = healthcheck.value.interval
      timeout      = healthcheck.value.timeout
      retries      = healthcheck.value.retries
      start_period = healthcheck.value.start_period
    }
  }

  dynamic "labels" {
    for_each = local.labels
    content {
      label = labels.key
      value = labels.value
    }
  }
}
