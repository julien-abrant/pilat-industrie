terraform {
  required_version = ">= 1.5.0"

  required_providers {
    docker = {
      source  = "kreuzwerker/docker"
      version = "~> 3.0"
    }
    random = {
      source  = "hashicorp/random"
      version = "~> 3.6"
    }
  }

  # L'état est gardé hors du dossier redéployé, pour survivre aux mises à jour
  backend "local" {
    path = "/var/lib/pilat/terraform/terraform.tfstate"
  }
}
