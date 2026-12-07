# k6 : générateur de charge (scénarios dans apps/k6/scenarios), lancé à la demande
# par la commande charge dans la VM. Pas de conteneur permanent : Terraform télécharge
# l'image et la marque pilat/k6:current, pour que la version reste dans images.tf.

resource "docker_image" "k6" {
  name         = local.images.k6
  keep_locally = true
}

resource "docker_tag" "k6" {
  source_image = docker_image.k6.image_id
  target_image = "pilat/k6:current"
}
