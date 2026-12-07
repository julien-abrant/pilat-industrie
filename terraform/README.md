[Accueil](../README.md) · [Installation](../docs/installation.md) · [Architecture](../docs/architecture.md) · [Configuration des apps](../apps/README.md) · **Terraform** · [Tests de charge](../docs/tests-de-charge.md) · [SLO](../docs/slo.md) · [Tableau de bord SRE](../docs/sre-dashboard.md)

# Terraform — applications de SRV-PILAT

Terraform tourne **dans la VM** et déploie chaque application dans un conteneur Docker.
Chaque application = un fichier `app-<nom>.tf` + sa configuration dans `apps/<nom>/`.

Pour configurer chaque outil (fichiers, réglages utiles, validation), voir le [guide de configuration](../apps/README.md) ; pour la vue d'ensemble, l'[architecture](../docs/architecture.md).

## Arborescence

```
terraform/
├── versions.tf          Terraform, providers (docker, random), état local
├── providers.tf         Connexion au démon Docker de la VM
├── variables.tf         apps_root, public_host, compte admin commun
├── images.tf            Versions de toutes les images (un seul endroit à modifier)
├── network.tf           Réseau pilat-apps (résolution par nom entre conteneurs)
├── outputs.tf           urls, ports, mots de passe générés
│
├── app-site-pilat.tf    Applications : site, portail, demo-flask
├── app-portail.tf
├── app-demo-flask.tf
├── app-prometheus.tf    Supervision : Prometheus, Alertmanager, Grafana, Mailpit, Uptime Kuma, tableau SRE
├── app-alertmanager.tf
├── app-grafana.tf
├── app-mailpit.tf
├── app-uptime-kuma.tf   (sondes : apps/uptime-kuma/monitors.yaml, appliquées par kuma-sync)
├── app-sre-dashboard.tf Tableau de bord SRE maison (port 8090)
├── app-node-exporter.tf Collecte : exporters, Alloy, OTel Collector
├── app-cadvisor.tf
├── app-blackbox-exporter.tf
├── app-nginx-exporter.tf
├── app-alloy.tf
├── app-otel-collector.tf
├── app-loki.tf          Stockage : Loki, Tempo
├── app-tempo.tf
├── app-glpi.tf          Outils IT : GLPI + MariaDB
├── app-toxiproxy.tf     Tests : Toxiproxy (proxys dans apps/toxiproxy/config/toxiproxy.json)
├── app-k6.tf            Image k6 marquée pilat/k6:current (commande charge, pas de conteneur)
│
└── modules/service/     Module commun : image + conteneur + volumes + labels du portail
```

## Commandes (dans la VM, `vagrant ssh`)

| Commande | Effet |
| --- | --- |
| `tf plan` | Montre ce qui changerait |
| `tf apply` | Applique (demande confirmation) |
| `tf apply -target=module.grafana` | Redéploie une seule app |
| `tf output urls` | Liens des interfaces web |
| `tf output admin_username` | Compte admin de Grafana, GLPI et Uptime Kuma (mot de passe : variable `admin_password`) |
| `tf state list` | Ressources gérées |

`tf` = `terraform -chdir=/opt/pilat/terraform`. L'état est dans `/var/lib/pilat/terraform/`.

Les fichiers de la VM sont **remplacés** à chaque `vagrant provision` côté Windows :
modifiez `terraform/` et `apps/` sur le PC, puis redéployez avec
`vagrant provision --provision-with apps-clean,apps-upload,apps-upload-tf,apps-deploy`.

## Ajouter une application

1. Sa configuration dans `apps/<nom>/` (si elle en a une).
2. Sa version d'image dans `images.tf`.
3. Un fichier `app-<nom>.tf` :

```hcl
module "mon_app" {
  source      = "./modules/service"
  name        = "mon-app"            # nom du conteneur = nom DNS sur pilat-apps
  app         = "mon-app"
  category    = "Applications"       # Applications, Supervision, Collecte, Stockage, Outils IT, Tests, Autres
  description = "Ce que fait l'app"  # affiché par le portail
  web_port    = 8090                 # bouton Ouvrir du portail (omettre si pas d'interface)

  image        = local.images.mon_app
  network_name = docker_network.apps.name
  ports        = [{ internal = 80, external = 8090 }]

  config_mount = { source = "${var.apps_root}/mon-app", target = "/etc/mon-app" }
  data_volumes = { data = "/var/lib/mon-app" }
}
```

4. Son entrée dans `local.services` (`outputs.tf`), sa sonde dans `apps/prometheus/prometheus.yml` et dans `apps/uptime-kuma/monitors.yaml`.
5. Sa catégorie dans la table `label_replace` de `apps/prometheus/rules/slo-infra.yml` (sinon elle compte dans « Autres » pour les SLO), et son nom lisible dans `NOMS` de `apps/sre-dashboard/static/app.js`.

Le portail l'affiche automatiquement dès qu'elle tourne.

## Module `service` — paramètres principaux

| Paramètre | Rôle |
| --- | --- |
| `config_mount` | Dossier de config monté en lecture seule ; s'il change, le conteneur est recréé |
| `config_dir` | Comme ci-dessus mais sans montage (config répartie sur plusieurs montages) |
| `binds` | Autres montages de la VM (socket Docker, `/`, etc.) |
| `data_volumes` | Volumes Docker nommés `<name>-<clé>` : données conservées entre deux recréations |
| `build_context` | Construit l'image depuis un Dockerfile au lieu de la télécharger |
| `healthcheck`, `wait` | Contrôle de santé ; `wait` bloque la suite tant que l'app n'est pas saine |
| `network_mode = "host"` | Partage le réseau de la VM (node-exporter) |

---

[Accueil](../README.md) · [Installation](../docs/installation.md) · [Architecture](../docs/architecture.md) · [Configuration des apps](../apps/README.md) · **Terraform** · [Tests de charge](../docs/tests-de-charge.md) · [SLO](../docs/slo.md)
