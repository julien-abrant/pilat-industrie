# --- Identité et portail ---------------------------------------------------------

variable "name" {
  description = "Nom du conteneur (aussi son nom DNS sur le réseau des apps)"
  type        = string
}

variable "app" {
  description = "Application à laquelle appartient le conteneur (label pilat.app)"
  type        = string
}

variable "category" {
  description = "Catégorie dans le portail"
  type        = string
  default     = "Autres"

  validation {
    condition     = contains(["Applications", "Supervision", "Collecte", "Stockage", "Outils IT", "Tests", "Autres"], var.category)
    error_message = "category doit valoir Applications, Supervision, Collecte, Stockage, Outils IT, Tests ou Autres."
  }
}

variable "description" {
  description = "Description courte, affichée par le portail"
  type        = string
  default     = ""
}

variable "web_port" {
  description = "Port de l'interface web sur la VM (bouton Ouvrir du portail) ; null = pas d'interface"
  type        = number
  default     = null
}

variable "web_path" {
  description = "Chemin ouvert par le bouton Ouvrir"
  type        = string
  default     = "/"
}

# --- Image -------------------------------------------------------------------------

variable "image" {
  description = "Image Docker (ou tag de l'image construite si build_context est fourni)"
  type        = string
}

variable "build_context" {
  description = "Dossier contenant un Dockerfile à construire (null = image téléchargée)"
  type        = string
  default     = null
}

# --- Exécution ---------------------------------------------------------------------

variable "command" {
  type    = list(string)
  default = null
}

variable "env" {
  type    = map(string)
  default = {}
}

variable "user" {
  type    = string
  default = null
}

variable "privileged" {
  type    = bool
  default = false
}

variable "memory_mb" {
  type    = number
  default = null
}

variable "healthcheck" {
  type = object({
    test         = list(string)
    interval     = optional(string, "30s")
    timeout      = optional(string, "5s")
    retries      = optional(number, 3)
    start_period = optional(string, "30s")
  })
  default = null
}

variable "wait" {
  description = "Attendre que le conteneur soit sain (healthcheck) avant de continuer"
  type        = bool
  default     = false
}

variable "wait_timeout" {
  type    = number
  default = 120
}

# --- Réseau ------------------------------------------------------------------------

variable "network_name" {
  description = "Réseau Docker des apps (ignoré si network_mode = host)"
  type        = string
  default     = null
}

variable "network_mode" {
  description = "\"host\" pour partager le réseau de la VM"
  type        = string
  default     = null
}

variable "pid_mode" {
  type    = string
  default = null
}

variable "ports" {
  description = "Ports publiés sur la VM"
  type        = list(object({ internal = number, external = number }))
  default     = []
}

variable "extra_hosts" {
  type    = map(string)
  default = {}
}

# --- Fichiers et données -----------------------------------------------------------

variable "config_mount" {
  description = "Dossier de config de la VM monté en lecture seule (son contenu recrée le conteneur s'il change)"
  type        = object({ source = string, target = string })
  default     = null
}

variable "config_dir" {
  description = "Dossier dont l'empreinte recrée le conteneur, sans le monter (cas où config_mount ne suffit pas)"
  type        = string
  default     = null
}

variable "binds" {
  description = "Autres dossiers ou fichiers de la VM montés dans le conteneur"
  type = list(object({
    host_path      = string
    container_path = string
    read_only      = optional(bool, true)
  }))
  default = []
}

variable "data_volumes" {
  description = "Volumes Docker nommés <name>-<clé>, montés au chemin donné"
  type        = map(string)
  default     = {}
}

variable "devices" {
  type    = list(string)
  default = []
}
