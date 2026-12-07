output "name" {
  description = "Nom du conteneur"
  value       = docker_container.this.name
}

output "ports" {
  description = "Ports publiés sur la VM"
  value       = [for p in var.ports : p.external]
}

output "web" {
  description = "Interface web (port et chemin), null si l'app n'en a pas"
  value       = var.web_port == null ? null : { port = var.web_port, path = var.web_path }
}

output "id" {
  description = "Identifiant du conteneur (change à chaque recréation)"
  value       = docker_container.this.id
}
