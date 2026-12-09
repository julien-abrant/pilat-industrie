[Accueil](../README.md) · [Installation](installation.md) · **Architecture** · [Configuration des apps](../apps/README.md) · [Terraform](../terraform/README.md) · [Tests de charge](tests-de-charge.md) · [SLO](slo.md) · [Tableau de bord SRE](sre-dashboard.md)

# SRV-PILAT — Architecture

## Sommaire

- [Vue d'ensemble](#vue-densemble)
- [Hôte et VM](#hôte-et-vm)
- [Déploiement par Terraform](#déploiement-par-terraform)
- [Catalogue des applications](#catalogue-des-applications)
- [Flux d'observabilité](#flux-dobservabilité)
- [Comptes et Uptime Kuma](#comptes-et-uptime-kuma)
- [Exploitation](#exploitation)

## Vue d'ensemble

SRV-PILAT est une VM Debian 12 sur Hyper-V qui fait tourner 20 conteneurs Docker, tous déployés par Terraform depuis la VM elle-même. Elle porte le site vitrine de Pilat Industries, un portail, une API de démonstration, une pile d'observabilité complète (métriques, logs, traces, alertes), GLPI, et Toxiproxy avec k6 pour les [tests de charge et de pannes](tests-de-charge.md).

La chaîne compte cinq couches, chacune gérée par un seul outil :

| Couche | Outil | Rôle |
| --- | --- | --- |
| Poste | Windows 11 Pro, Hyper-V | Héberge la VM sur le Default Switch |
| VM | Vagrant | Crée SRV-PILAT, installe Docker et Terraform, pousse les fichiers |
| Conteneurs | Docker CE | Exécute les applications sur le réseau `pilat-apps` |
| Déploiement | Terraform (dans la VM) | Décrit et crée chaque conteneur, volume et réseau |
| Configuration | Fichiers `apps/<outil>/` | Montés en lecture seule dans chaque conteneur |

Tout le code source vit sur le PC dans `C:\Users\Julien\Vagrant`. La VM n'en garde qu'une copie : ce qui est modifié directement dans la VM est écrasé au déploiement suivant.

![Architecture d'ensemble : PC, VM, Terraform, conteneurs](images/architecture.png)

Le schéma ne montre pas `toxiproxy`, ajouté ensuite : il se branche sur `pilat-apps` devant `pilat-web`, `demo-flask`, `glpi` et `grafana` (voir [Tests de charge](tests-de-charge.md#principe)).

Le PC crée la VM (Vagrant) et lui copie le code ; dans la VM, Terraform crée les conteneurs, que le navigateur atteint chacun sur son port.

## Hôte et VM

La VM est décrite par le [`Vagrantfile`](../Vagrantfile) et se crée avec `vagrant up` dans un PowerShell administrateur (le provider Hyper-V l'exige). L'installation de Hyper-V et de Vagrant est décrite dans le [guide d'installation](installation.md).

| Élément | Valeur |
| --- | --- |
| Poste | Windows 11 Pro, i7-13650HX, 32 Go de RAM, Hyper-V activé |
| Vagrant | 2.4.9, provider `hyperv`, clone lié |
| Box | `generic/debian12` (Debian 12) |
| Nom Hyper-V / hôte | `SRV-PILAT` / `srv-pilat` |
| Ressources | 4 vCPU, 8 Go de RAM fixes |
| Réseau | Hyper-V Default Switch (NAT + DHCP) |
| Dossier partagé | Désactivé : les fichiers sont copiés par les provisioners |

### Réseau et accès

- Le Default Switch attribue une IP en `172.x` qui **change à chaque redémarrage de Windows**. Le nom `srv-pilat.mshome.net`, publié par Hyper-V, suit l'IP : c'est l'adresse à utiliser depuis le PC.
- Chaque outil publie son propre port sur la VM (pas de reverse proxy), par exemple `http://srv-pilat.mshome.net:3000` pour Grafana.

### Provisioners

Ils s'exécutent dans cet ordre au premier `vagrant up` :

1. `docker-install` ([`provision/install-docker.sh`](../provision/install-docker.sh)) : Docker CE depuis le dépôt officiel, démons Hyper-V, utilisateur `vagrant` dans le groupe `docker`.
2. `terraform-install` ([`provision/install-terraform.sh`](../provision/install-terraform.sh)) : Terraform depuis le dépôt HashiCorp, rsync, alias `tf` et `cdtf`, message d'accueil.
3. `apps-clean` : vide `/tmp/pilat`.
4. `apps-upload` et `apps-upload-tf` : copient `apps/` et `terraform/` du PC vers `/tmp/pilat`.
5. `apps-deploy` ([`provision/deploy-apps.sh`](../provision/deploy-apps.sh)) : synchronise vers `/opt/pilat`, installe `kuma-sync`, lance `terraform apply` et vérifie le site.

### Clé SSH

Un trigger Vagrant (`fix_key`) remet les droits de la clé privée avec `icacls` après `up`, `reload` et `provision`, et avant `ssh`. Sans lui, Windows hérite d'une ACL trop ouverte, OpenSSH ignore la clé et demande un mot de passe.

## Déploiement par Terraform

Terraform tourne dans la VM, sous l'utilisateur `vagrant`, et pilote Docker par son socket local. Chaque application est un appel au même module `service`, dans son propre fichier `app-<nom>.tf`. Le détail des fichiers est dans le [README Terraform](../terraform/README.md).

### Chaîne de déploiement

1. Sur le PC : `vagrant provision --provision-with apps-clean,apps-upload,apps-upload-tf,apps-deploy` (ou `vagrant up` pour une VM neuve).
2. Les fichiers arrivent dans `/tmp/pilat`. `deploy-apps.sh` retire les fins de ligne Windows, puis les synchronise avec `rsync --checksum --delete` vers `/opt/pilat`.
3. `terraform init` (3 tentatives, le registre peut être injoignable un instant), `terraform fmt`, puis `terraform apply -auto-approve`.
4. Après les conteneurs, trois étapes `terraform_data` configurent les comptes et la supervision (voir [Comptes et Uptime Kuma](#comptes-et-uptime-kuma)).
5. Le script affiche les URL (`terraform output urls`) et vérifie que le site répond sur `/healthz`.

### Arborescence

| Chemin dans la VM | Contenu |
| --- | --- |
| `/opt/pilat/terraform/` | Code Terraform (copie de `terraform/` du PC) |
| `/opt/pilat/apps/` | Configurations des outils (copie de `apps/`) |
| `/var/lib/pilat/terraform/terraform.tfstate` | État Terraform, hors du dossier redéployé |

| Fichier Terraform | Rôle |
| --- | --- |
| `versions.tf` | Providers `kreuzwerker/docker` ~> 3.0 et `hashicorp/random`, backend local |
| `providers.tf` | Connexion à `unix:///var/run/docker.sock` |
| `variables.tf` | `apps_root`, `public_host`, `admin_username`, `admin_password` |
| `network.tf` | Réseau Docker `pilat-apps` |
| `images.tf` | Toutes les versions d'images, en un seul endroit |
| `app-<nom>.tf` | Une application (20 fichiers, 20 conteneurs ; `app-k6.tf` ne fait que télécharger l'image de k6) |
| `outputs.tf` | Sorties `urls`, `ports`, `admin_username`, `glpi_db_password` |
| `modules/service/` | Le module commun à toutes les applications |

### Module service

Le module crée l'image (tirée ou construite), les volumes de données nommés `<conteneur>-<nom>` et le conteneur, en `restart unless-stopped`. Ses entrées principales : `image` ou `build_context`, `ports`, `env`, `command`, `config_mount` ou `config_dir` + `binds`, `data_volumes`, `healthcheck`, `wait`, `network_mode`, `extra_hosts`.

- **Recréation sur changement de config** : le module calcule une empreinte SHA-1 de tous les fichiers du dossier de config. Elle est posée en label `pilat.config-sha1` : un fichier modifié change l'empreinte et Terraform recrée ce seul conteneur.
- **Labels pour le portail** : chaque conteneur porte `pilat.app`, `pilat.category`, `pilat.description`, `pilat.web-port` et `pilat.web-path`. Le portail les lit pour construire sa liste.
- **Ordre de démarrage** : `depends_on` et `wait` (attente du healthcheck) garantissent par exemple que MariaDB est prête avant l'installation de GLPI.

### Pilotage en SSH

Depuis la VM (`vagrant ssh`), l'alias `tf` équivaut à `terraform -chdir=/opt/pilat/terraform` : `tf plan`, `tf apply`, `tf output`, `tf state list`. L'état est le même que celui du provisionnement.

## Catalogue des applications

Les 20 conteneurs sont rangés en six catégories, celles qu'affiche le portail. Les ports sont ceux publiés sur la VM ; entre conteneurs, chacun se joint par son nom sur `pilat-apps`. La colonne Configuration renvoie à la section de chaque outil dans le [guide de configuration](../apps/README.md).

| Conteneur | Catégorie | Rôle | Port VM | Image | Configuration |
| --- | --- | --- | --- | --- | --- |
| `pilat-web` | Applications | Site vitrine de Pilat Industries, plus `stub_status` sur 8080 interne | 80 | nginx 1.27-alpine | [`apps/site-pilat/`](../apps/site-pilat/) |
| `portail` | Applications | Liste en direct des outils, lue dans les labels Docker | 8000 | python 3.12-alpine | [`apps/portail/`](../apps/portail/) |
| `demo-flask` | Applications | API de démo instrumentée OpenTelemetry | 5000 | construite sur place | [`apps/demo-flask/`](../apps/demo-flask/) |
| `prometheus` | Supervision | Métriques, 14 jobs de collecte, réception remote write (Tempo, k6), 14 règles d'alerte, règles SLO | 9090 | v3.16.0 | [`apps/prometheus/`](../apps/prometheus/) |
| `alertmanager` | Supervision | Routage des alertes vers Mailpit | 9093 | v0.35.1 | [`apps/alertmanager/`](../apps/alertmanager/) |
| `grafana` | Supervision | Tableaux de bord, logs et traces | 3000 | 13.2.7 | [`apps/grafana/`](../apps/grafana/) |
| `mailpit` | Supervision | Boîte mail de test | 8025, SMTP 1025 | v1.34.1 | variables `MP_*` |
| `uptime-kuma` | Supervision | Disponibilité de chaque outil | 3001 | 2.5.13 | [`apps/uptime-kuma/`](../apps/uptime-kuma/) |
| `sre-dashboard` | Supervision | Tableau de bord SRE maison : SLO de l'infrastructure et par catégorie, conteneurs et leurs logs, infra, alertes, matériel et prévisions de saturation, tickets GLPI ([guide](sre-dashboard.md)) | 8090 | python 3.12-alpine | [`apps/sre-dashboard/`](../apps/sre-dashboard/) |
| `node-exporter` | Collecte | Métriques de la VM, sur le réseau de l'hôte ; stockage Docker par le collecteur textfile | 9100 | v1.13.1 | options `command` |
| `cadvisor` | Collecte | Métriques des conteneurs | 8081 | v0.55.1 | options `command` |
| `blackbox-exporter` | Collecte | Sondes HTTP des applications, sonde TCP de la base GLPI | 9115 | v0.30.0 | [`apps/blackbox-exporter/`](../apps/blackbox-exporter/) |
| `nginx-exporter` | Collecte | Métriques nginx du site | 9113 | 1.5.4 | options `command` |
| `alloy` | Collecte | Logs Docker vers Loki | 12345 | v1.22.0 | [`apps/alloy/`](../apps/alloy/) |
| `otel-collector` | Collecte | Entrée OTLP, aiguillage vers Tempo, Loki, Prometheus | 4317 gRPC, 4318 HTTP | contrib 0.166.0 | [`apps/otel-collector/`](../apps/otel-collector/) |
| `loki` | Stockage | Stockage des logs | 3100 | 3.7.11 | [`apps/loki/`](../apps/loki/) |
| `tempo` | Stockage | Stockage des traces, métriques de spans | 3200 | 2.10.10 | [`apps/tempo/`](../apps/tempo/) |
| `glpi` | Outils IT | Gestion de parc et helpdesk | 8080 | 11.0.14 | [`apps/glpi/`](../apps/glpi/), interface GLPI |
| `glpi-db` | Outils IT | Base MariaDB de GLPI | aucun | MariaDB 11.8.10 | variables `MARIADB_*` |
| `toxiproxy` | Tests | Proxys d'injection de pannes devant le site, demo-flask, GLPI et Grafana ; k6 (commande `charge`) passe par eux | API 8474, proxys 18080, 15000, 18090, 13000 | 2.13.0 | [`apps/toxiproxy/`](../apps/toxiproxy/), [`apps/k6/`](../apps/k6/) |

## Flux d'observabilité

Les trois signaux suivent chacun leur chaîne et se rejoignent dans Grafana : métriques dans Prometheus, logs dans Loki, traces dans Tempo. Les alertes partent de Prometheus vers Alertmanager, qui les envoie par mail à Mailpit.

![Flux d'observabilité : métriques, logs, traces, alertes](images/observabilite.png)

Deux liens ne sont pas tracés : Prometheus lit aussi les métriques de demo-flask que l'OTel Collector expose sur le port 8889, et Tempo calcule des métriques de spans (taux, durées, carte des services) qu'il renvoie à Prometheus en remote write.

| Signal | Chemin | Configuration |
| --- | --- | --- |
| Métriques | Exporters et OTel Collector → Prometheus (14 jobs, collecte par interrogation ; Tempo et k6 écrivent en remote write) | [`apps/prometheus/prometheus.yml`](../apps/prometheus/prometheus.yml) |
| Logs | Alloy lit les logs Docker ; demo-flask envoie les siens en OTLP → Loki | [`apps/alloy/config.alloy`](../apps/alloy/config.alloy), [`apps/otel-collector/config.yaml`](../apps/otel-collector/config.yaml) |
| Traces | demo-flask → OTel Collector → Tempo | [`apps/otel-collector/config.yaml`](../apps/otel-collector/config.yaml), [`apps/tempo/tempo.yaml`](../apps/tempo/tempo.yaml) |
| Alertes | Prometheus → Alertmanager → Mailpit (SMTP `mailpit:1025`) | [`apps/prometheus/rules/alerts.yml`](../apps/prometheus/rules/alerts.yml), [`apps/alertmanager/alertmanager.yml`](../apps/alertmanager/alertmanager.yml) |

Les 14 règles d'alerte : `CibleInjoignable`, `SondeHTTPEnEchec`, `SiteLent`, `CPUElevee`, `MemoireFaible`, `DisquePresquePlein`, `FlaskTauxErreurEleve`, les prévisions de saturation `DisqueSaturationPrevue`, `DisqueSaturationImminente`, `MemoireSaturationPrevue` et `StockageDockerNonMesure` ([onglet Matériel](sre-dashboard.md#onglet-matériel)) (dans `alerts.yml`), `SLOInfraBudgetBrule` et `SLOInfraBudgetEpuise`, les alertes du [SLO global de l'infrastructure](slo.md) (burn rate trop élevé, budget épuisé, dans `slo-infra.yml`), et `SLOCategorieBudgetEpuise`, quand une catégorie a épuisé son budget sur 30 jours (dans `slo-infra.yml` aussi).

Dans Grafana, les sources ont des identifiants fixes (`prometheus`, `loki`, `tempo`, `alertmanager`) et sont reliées entre elles : depuis un log de demo-flask on ouvre sa trace, depuis une trace on retrouve ses logs. Les tableaux de bord « Infrastructure », « Applications » et « Tests de charge » sont dans le dossier SRV-PILAT ; « SLO de l'infrastructure » et « SLO par catégorie » sont dans le dossier SRE Pilat.

Le [tableau de bord SRE](sre-dashboard.md) (port 8090) lit les mêmes sources que Grafana, Prometheus, Alertmanager et Loki, ainsi que l'état des tests de panne. Il les résume sur une seule page : SLO global de l'infrastructure, détail par catégorie avec les conteneurs et leurs logs, VM, alertes. Un onglet liste aussi les tickets GLPI.

## Comptes et Uptime Kuma

Grafana, GLPI et Uptime Kuma reçoivent au déploiement le même compte administrateur, défini par les variables `admin_username` et `admin_password` de [`terraform/variables.tf`](../terraform/variables.tf). Les autres outils n'ont pas de compte.

| Outil | Comment Terraform pose le compte | Relancé quand |
| --- | --- | --- |
| Grafana | `GF_SECURITY_ADMIN_*` au premier démarrage, puis `terraform_data.grafana_admin` (`grafana cli admin reset-admin-password`) | Conteneur recréé ou mot de passe changé |
| GLPI | `terraform_data.glpi_admin` lance [`apps/glpi/set-admin.sh`](../apps/glpi/set-admin.sh) : le super-admin (id 2) prend l'identifiant et le mot de passe, `post-only`, `tech` et `normal` sont désactivés | Conteneur recréé, identifiant ou mot de passe changé |
| Uptime Kuma | `terraform_data.uptime_kuma_sync` lance `kuma-sync --setup` : crée le compte s'il n'en existe aucun | Conteneur recréé, compte changé, `monitors.yaml` ou `sync.py` modifié |

Les mots de passe de MariaDB (root et `glpi`) restent générés aléatoirement par Terraform : ils ne servent qu'entre conteneurs (`tf output -raw glpi_db_password`).

### Supervision de disponibilité

Uptime Kuma n'a ni API REST ni provider Terraform officiel. Sa configuration est donc décrite dans [`apps/uptime-kuma/monitors.yaml`](../apps/uptime-kuma/monitors.yaml) et appliquée par [`sync.py`](../apps/uptime-kuma/sync.py), qui parle l'API Socket.IO de l'interface web. Le script tourne dans un conteneur Python jetable sur `pilat-apps`.

- **Contenu** : une notification « Mailpit (SMTP) » vers `dsi@pilat.local`, 6 groupes et 21 sondes (HTTP, mot-clé ou port TCP), une par outil, plus les ports SMTP, OTLP gRPC et MariaDB.
- **Idempotent** : il crée ce qui manque, corrige ce qui diffère du fichier et laisse le reste. Les sondes qu'il gère portent `[kuma-sync]` dans leur description ; `--prune` supprime celles qui ne sont plus dans le fichier.
- **Groupes** : un groupe neuf est créé en pause puis démarré une fois ses sondes ajoutées, pour ne jamais passer par l'état « Group empty ».
- **À la demande** : la commande `kuma-sync` dans la VM fait la même chose et demande l'identifiant et le mot de passe.

Uptime Kuma et Prometheus se recoupent volontairement : Kuma répond « est-ce que l'outil répond ? » avec un historique lisible, Prometheus et Blackbox mesurent les performances et alimentent les alertes.

## Exploitation

Toute modification se fait sur le PC, puis se déploie : Terraform ne recrée que les conteneurs dont l'image, les paramètres ou la configuration ont changé.

### Commandes courantes

| Besoin | Commande | Où |
| --- | --- | --- |
| Créer ou démarrer la VM | `vagrant up` | PowerShell admin, `C:\Users\Julien\Vagrant` |
| Redéployer les applications | `vagrant provision --provision-with apps-clean,apps-upload,apps-upload-tf,apps-deploy` | PowerShell admin |
| Arrêter / supprimer la VM | `vagrant halt` / `vagrant destroy` | PowerShell admin |
| Lancer une commande Vagrant en gardant sa sortie | `pwsh -File provision\vagrant-admin.ps1 <arguments>` (sortie dans `vagrant-admin.log`, ignoré par git) | PowerShell admin |
| Ouvrir un shell | `vagrant ssh` | PowerShell admin |
| Voir ce qui changerait | `tf plan` | VM |
| Lister les URL | `tf output urls` | VM |
| Appliquer les sondes Kuma | `kuma-sync` (`--prune` pour nettoyer) | VM |
| Lancer un test de charge | `charge <scénario> [cible]` (voir [Tests de charge](tests-de-charge.md)) | VM |
| Injecter / retirer des pannes | `toxi toxic add …` / `toxi reset` | VM |
| Logs d'un outil | `docker logs -f <conteneur>` | VM |

Les autres commandes Vagrant (snapshots, boxes, état global) sont dans le [guide d'installation](installation.md#étape-5--commandes-du-quotidien).

### Modifier une application

1. Changer sa configuration dans `apps/<outil>/`, ou ses paramètres (port, variables, version via `images.tf`) dans `terraform/app-<outil>.tf`. Le [guide de configuration](../apps/README.md) détaille chaque outil.
2. Redéployer avec `vagrant provision` (commande ci-dessus).
3. Vérifier dans le portail (port 8000) et dans Uptime Kuma.

### Ajouter une application

1. Ajouter son image dans `terraform/images.tf`.
2. Créer `terraform/app-<outil>.tf` avec un appel au module `service` (nom, catégorie, description, `web_port`, ports, réseau `pilat-apps`).
3. Ajouter le module à `local.services` dans `outputs.tf` pour qu'il figure dans `tf output urls`.
4. Si besoin, ses fichiers dans `apps/<outil>/` (montage via `config_mount`), un job dans `prometheus.yml`, une sonde dans `monitors.yaml`.
5. Sa catégorie dans la table `label_replace` de [`slo-infra.yml`](../apps/prometheus/rules/slo-infra.yml), sinon elle compte dans « Autres » pour les SLO ([méthode](slo.md#modifier-le-slo)), et son nom lisible dans `NOMS` d'[`app.js`](../apps/sre-dashboard/static/app.js).
6. Redéployer : le portail l'affiche seul, grâce aux labels posés par le module.

### Données et sauvegardes

Les données vivent dans des volumes Docker nommés `<conteneur>-data` (Grafana, Prometheus, Alertmanager, Alloy, Loki, Tempo, Mailpit, Uptime Kuma, GLPI, MariaDB). Ils survivent aux recréations de conteneurs et aux redéploiements, mais **pas à `vagrant destroy`**, qui supprime le disque de la VM. Le code et la configuration, eux, sont sur le PC.

### Limites connues

- L'IP de la VM change à chaque redémarrage de Windows : utiliser `srv-pilat.mshome.net`.
- Les commandes `vagrant` exigent un terminal administrateur (provider Hyper-V).
- Tout est en HTTP, sans TLS, et Prometheus, Alertmanager, Loki et Tempo n'ont pas d'authentification : un usage de laboratoire, pas de production.
- Mailpit capture les mails : aucune alerte ne sort vers une vraie boîte. Pour cela, changer le relais SMTP d'Alertmanager, Grafana et Uptime Kuma.
- Un conteneur arrêté à la main est redémarré (recréé) par le déploiement suivant.

---

[Accueil](../README.md) · [Installation](installation.md) · **Architecture** · [Configuration des apps](../apps/README.md) · [Terraform](../terraform/README.md) · [Tests de charge](tests-de-charge.md) · [SLO](slo.md)
