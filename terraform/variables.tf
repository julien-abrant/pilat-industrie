variable "apps_root" {
  description = "Dossier des configurations d'apps dans la VM (copie de apps/)"
  type        = string
  default     = "/opt/pilat/apps"
}

variable "public_host" {
  description = "Nom ou IP de la VM utilisé dans la sortie urls"
  type        = string
  default     = "srv-pilat.mshome.net"
}

# Compte administrateur créé dans chaque app qui en a un (Grafana, GLPI, Uptime Kuma).
# Pour en changer : modifiez ces valeurs ou surchargez-les dans un fichier *.auto.tfvars.
variable "admin_username" {
  description = "Identifiant administrateur commun aux apps"
  type        = string
  default     = "admin"
}

variable "admin_password" {
  description = "Mot de passe administrateur commun aux apps"
  type        = string
  default     = "PilatIndustrie2026!"
  sensitive   = true
}
