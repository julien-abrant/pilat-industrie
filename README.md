**Accueil** · [Installation](docs/installation.md) · [Architecture](docs/architecture.md) · [Configuration des apps](apps/README.md) · [Terraform](terraform/README.md) · [Tests de charge](docs/tests-de-charge.md) · [SLO](docs/slo.md) · [Tableau de bord SRE](docs/sre-dashboard.md)

# SRV-PILAT

VM Debian 12 sur Hyper-V, créée par Vagrant, qui fait tourner 20 conteneurs Docker déployés par Terraform : le site de Pilat Industries, un portail, une API de démo, Toxiproxy pour les tests de charge et de pannes, une pile d'observabilité (Prometheus, Grafana, Loki, Tempo, Alertmanager, Uptime Kuma…) et GLPI.

![Architecture d'ensemble](docs/images/architecture.png)

## Documentation

| Document | Pour quoi faire |
| --- | --- |
| [Installation](docs/installation.md) | Préparer le poste : Hyper-V, Vagrant, réseau, commandes Vagrant, dépannage |
| [Architecture](docs/architecture.md) | Comprendre l'ensemble : VM, déploiement Terraform, catalogue des 20 conteneurs, flux d'observabilité, comptes, exploitation |
| [Configuration des apps](apps/README.md) | Configurer chaque outil : fichiers, réglages, validation |
| [Terraform](terraform/README.md) | Arborescence Terraform, module `service`, commandes `tf` |
| [Tests de charge](docs/tests-de-charge.md) | Lancer à la main des tests de charge, de stress et de pannes (k6, Toxiproxy), lire les résultats |
| [SLO](docs/slo.md) | SLO global de l'infrastructure (en défaut dès qu'un conteneur tombe) et son détail par catégorie du portail : SLI, budget d'erreur, burn rate, alertes, tableaux de bord, test de panne |
| [Tableau de bord SRE](docs/sre-dashboard.md) | Le tableau de bord SRE maison (port 8090) : lire chaque graphique, son calcul, l'adapter |

## Démarrage rapide

Dans un PowerShell administrateur, depuis ce dossier :

```powershell
vagrant up
```

Puis ouvrez le portail : <http://srv-pilat.mshome.net:8000>. Il liste tous les outils avec leur lien. Le compte administrateur de Grafana, GLPI et Uptime Kuma est défini dans [`terraform/variables.tf`](terraform/variables.tf).

Pour redéployer après une modification :

```powershell
vagrant provision --provision-with apps-clean,apps-upload,apps-upload-tf,apps-deploy
```

## Contenu du dossier

| Chemin | Contenu |
| --- | --- |
| [`Vagrantfile`](Vagrantfile) | Définition de la VM SRV-PILAT |
| [`provision/`](provision/) | Scripts d'installation (Docker, Terraform), de déploiement, et `vagrant-admin.ps1` pour lancer une commande Vagrant en journalisant sa sortie |
| [`terraform/`](terraform/) | Code Terraform des applications |
| [`apps/`](apps/) | Configuration de chaque outil, montée dans les conteneurs |
| [`docs/`](docs/) | Installation, architecture, SLO, tableau de bord SRE, tests de charge, schémas |
