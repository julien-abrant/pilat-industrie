[Accueil](../README.md) · [Installation](../docs/installation.md) · [Architecture](../docs/architecture.md) · **Configuration des apps** · [Terraform](../terraform/README.md) · [Tests de charge](../docs/tests-de-charge.md) · [SLO](../docs/slo.md) · [Tableau de bord SRE](../docs/sre-dashboard.md)

# Configurer les applications de SRV-PILAT

Ce guide détaille la configuration de chaque outil. Pour la vue d'ensemble (rôle de chaque conteneur, flux entre eux), voir l'[architecture](../docs/architecture.md) ; pour le code Terraform, le [README Terraform](../terraform/README.md).

Chaque application a **deux endroits de configuration** :

| Où | Ce qu'on y règle |
| --- | --- |
| `terraform/app-<nom>.tf` | Image (via `terraform/images.tf`), ports publiés, variables d'environnement, options de lancement (`command`), volumes |
| `apps/<nom>/` | Fichiers de configuration propres à l'outil, montés en lecture seule dans le conteneur |

Certains outils se configurent en plus **dans leur interface web** (GLPI, Uptime Kuma, Grafana pour ce qui n'est pas provisionné). Ces réglages sont stockés dans leur volume de données et survivent aux redéploiements.

### Comptes administrateur

Grafana, GLPI et Uptime Kuma reçoivent au déploiement **le même compte administrateur**, défini dans `terraform/variables.tf` :

| Variable | Valeur par défaut |
| --- | --- |
| `admin_username` | `admin` |
| `admin_password` | `PilatIndustrie2026!` |

Pour en changer, modifiez ces valeurs (ou créez `terraform/pilat.auto.tfvars`) puis redéployez : Terraform réapplique le mot de passe dans les trois outils. Les autres outils (Prometheus, Alertmanager, Mailpit, exporters…) n'ont pas de compte.

---

## Méthode commune

### Modifier puis appliquer

1. Modifiez les fichiers **sur le PC** (`apps/` ou `terraform/`). Ce qui est modifié directement dans la VM est écrasé au déploiement suivant.
2. Depuis `C:\Users\Julien\Vagrant`, dans un PowerShell administrateur :

   ```powershell
   vagrant provision --provision-with apps-clean,apps-upload,apps-upload-tf,apps-deploy
   ```

3. Terraform ne recrée **que** les conteneurs dont la config a changé : chaque dossier monté via `config_mount` a une empreinte (label `pilat.config-sha1`), et une empreinte différente déclenche la recréation.

### Valider avant d'appliquer (recommandé)

Une config invalide fait redémarrer l'outil en boucle. Pour la tester d'abord :

```powershell
vagrant provision --provision-with apps-clean,apps-upload,apps-upload-tf
```

Cette commande copie les fichiers dans `/tmp/pilat` sans rien déployer. Puis, dans la VM (`vagrant ssh`), lancez la commande de validation de l'outil, donnée dans sa section avec `A=/tmp/pilat/apps`. Si tout est bon :

```powershell
vagrant provision --provision-with apps-deploy
```

### Diagnostiquer après coup

```bash
docker ps --format '{{.Names}}\t{{.Status}}'   # un "Restarting" = config refusée
docker logs --tail 30 <conteneur>
```

Le portail (`:8000`) affiche aussi l'état de chaque conteneur.

---

## Applications

### site-pilat (`pilat-web`, port 80)

| Fichier | Rôle |
| --- | --- |
| `apps/site-pilat/html/` | Pages du site (`index.html`, `styles.css`, images) |
| `apps/site-pilat/conf.d/default.conf` | Configuration nginx |

- **Contenu du site** : modifiez `html/`. Le dossier est monté en direct, donc la page change dès le déploiement, **sans recréer le conteneur**.
- **nginx** (en-têtes, redirections, cache) : modifiez le premier bloc `server` de `default.conf`. Ce changement recrée le conteneur.
- Le second bloc `server` (port 8080, `/stub_status`) sert à `nginx-exporter` : ne le supprimez pas.
- Validation :

  ```bash
  docker run --rm -v $A/site-pilat/conf.d:/etc/nginx/conf.d:ro nginx:1.27-alpine nginx -t
  ```

### portail (port 8000)

Il n'a **rien à configurer pour lister une nouvelle app** : il lit les labels posés par Terraform. Ce qu'il affiche vient du bloc `module` de chaque app :

```hcl
category    = "Supervision"   # Applications, Supervision, Collecte, Stockage, Outils IT, Tests, Autres
description = "Texte affiché sous le nom"
web_port    = 3000            # bouton Ouvrir ; omis = « Pas d'interface web »
web_path    = "/login"        # chemin ouvert, "/" par défaut
```

- Ordre des catégories et fréquence d'actualisation (15 s) : constantes `ORDER` et `setInterval` dans `apps/portail/index.html`.
- Style : bloc `<style>` du même fichier.
- Une nouvelle catégorie doit aussi être ajoutée à la `validation` de `category` dans `terraform/modules/service/variables.tf`.

### demo-flask (port 5000)

| Réglage | Où |
| --- | --- |
| Générateur de trafic : `TRAFFIC` (`1` actif, `0` coupé), `TRAFFIC_INTERVAL` (secondes), `TRAFFIC_ERROR_RATE` (part des appels sur `/error`, 0,05 %) | `env` dans `terraform/app-demo-flask.tf` |
| Routes, proportions de `/` et `/slow`, mode panne `/chaos` (`POST ?minutes=5&taux=1`, voir le [SLO](../docs/slo.md#vérifier--casser-lapplication-volontairement)) | `apps/demo-flask/app.py` |
| Destination OpenTelemetry, nom du service (`OTEL_*`) | `ENV` dans `apps/demo-flask/Dockerfile` |
| Dépendances Python | `apps/demo-flask/requirements.txt` |

- Toute modification du dossier **reconstruit l'image** dans la VM (environ une minute), puis recrée le conteneur.
- Ne remettez pas `OTEL_PYTHON_LOGGING_AUTO_INSTRUMENTATION_ENABLED` : depuis le SDK 1.46, cette variable **coupe** l'envoi des logs en OTLP.

---

## Supervision

### prometheus (port 9090)

| Fichier | Rôle |
| --- | --- |
| `apps/prometheus/prometheus.yml` | Intervalle de collecte, cibles (`scrape_configs`), sondes blackbox, lien vers Alertmanager |
| `apps/prometheus/rules/*.yml` | Règles d'alerte et d'enregistrement (tout fichier `.yml` de ce dossier est chargé) : `alerts.yml` pour l'infrastructure, `slo-infra.yml` pour le [SLO global de l'infrastructure](../docs/slo.md) et son détail par catégorie du portail, `slo-temps-reel.yml` pour le même SLO recalculé toutes les 15 s (lu par le tableau de bord SRE) |
| `apps/prometheus/historique/` | Génération de 90 jours d'historique simulé (`historique-simule.sh --oui`, qui efface d'abord toutes les métriques) : voir le [guide du tableau de bord SRE](../docs/sre-dashboard.md#historique-simulé) |
| `terraform/app-prometheus.tf` | Rétention (`--storage.tsdb.retention.time=100d` : fenêtre du SLO et historique simulé) et autres options de lancement |

**Ajouter une cible** (une app qui expose `/metrics`) :

```yaml
  - job_name: mon-app
    static_configs:
      - targets: ["mon-app:8080"]   # nom du conteneur : port interne
```

**Ajouter une sonde HTTP** : ajoutez l'URL interne dans la liste `targets` du job `blackbox-http`.

**Ajouter une alerte** dans `rules/alerts.yml` :

```yaml
      - alert: MonAlerte
        expr: up{job="mon-app"} == 0
        for: 2m
        labels:
          severity: warning        # warning ou critical
        annotations:
          summary: "mon-app ne répond plus"
```

Validation (le dossier `rules/` est vérifié en même temps) :

```bash
docker run --rm -v $A/prometheus:/etc/prometheus/pilat --entrypoint promtool \
  prom/prometheus:v3.16.0 check config /etc/prometheus/pilat/prometheus.yml
```

### alertmanager (port 9093)

Fichier : `apps/alertmanager/alertmanager.yml`.

- **Destinataire** : `receivers[].email_configs[].to` (aujourd'hui `dsi@pilat.local`, reçu dans Mailpit).
- **Regroupement et rappels** : `route.group_by`, `group_wait` (30 s), `group_interval` (5 min), `repeat_interval` (4 h).
- **Router selon la gravité** :

  ```yaml
  route:
    receiver: mail-dsi
    routes:
      - matchers: ['severity="critical"']
        receiver: mail-astreinte
  receivers:
    - name: mail-astreinte
      email_configs:
        - to: "astreinte@pilat.local"
  ```

- **Vrai serveur SMTP** : remplacez `global.smtp_smarthost` et ajoutez `smtp_auth_username` / `smtp_auth_password`. Ne commitez pas ce mot de passe en clair.
- Validation :

  ```bash
  docker run --rm -v $A/alertmanager:/c --entrypoint amtool prom/alertmanager:v0.35.1 check-config /c/alertmanager.yml
  ```

- Mettre une alerte en silence : interface web, onglet **Silences**.

### grafana (port 3000)

| Fichier | Rôle |
| --- | --- |
| `apps/grafana/provisioning/datasources/datasources.yaml` | Sources Prometheus, Loki, Tempo, Alertmanager et leurs liens (log → trace, trace → logs, carte des services) |
| `apps/grafana/provisioning/dashboards/dashboards.yaml` | Dossiers `SRV-PILAT` et `SRE Pilat` (un fournisseur par sous-dossier de `dashboards/`) |
| `apps/grafana/dashboards/srv-pilat/*.json` | Tableaux de bord du dossier SRV-PILAT (Infrastructure, Applications, Tests de charge) |
| `apps/grafana/dashboards/sre-pilat/*.json` | Tableaux de bord du dossier SRE Pilat (SLO de l'infrastructure, SLO par catégorie) |
| `terraform/app-grafana.tf` | Variables `GF_*` : langue, SMTP, compte admin (variables `admin_*`) |

- **Modifier un tableau de bord** : les tableaux provisionnés sont en lecture seule (`allowUiUpdates: false`). Modifiez-le dans l'interface, puis faites **Exporter > Exporter en JSON**. Remplacez le fichier dans `apps/grafana/dashboards/<dossier>/` en gardant le même `uid`, puis redéployez.
- **Ajouter un tableau de bord** : déposez son JSON dans `apps/grafana/dashboards/srv-pilat/` ou `sre-pilat/` ; un nouveau dossier Grafana demande un sous-dossier et un fournisseur de plus dans `provisioning/dashboards/dashboards.yaml`. Utilisez les `uid` de sources `prometheus`, `loki`, `tempo`.
- **Toute autre option Grafana** : ajoutez `GF_<SECTION>_<CLÉ>` dans `env` (par exemple `GF_AUTH_ANONYMOUS_ENABLED = "true"`).
- **Compte admin** : `GF_SECURITY_ADMIN_*` ne compte qu'au premier démarrage, donc Terraform réapplique en plus le mot de passe (`terraform_data.grafana_admin`) quand `admin_password` change. L'identifiant, lui, reste celui du premier démarrage.

- Mails (invitations, alertes Grafana) : déjà envoyés vers `mailpit:1025`.

### mailpit (port 8025, SMTP 1025)

Mailpit n'a pas de fichier de config : tout passe par les variables `MP_*` de `terraform/app-mailpit.tf`.

| Variable | Valeur | Rôle |
| --- | --- | --- |
| `MP_MAX_MESSAGES` | `5000` | Au-delà, les plus anciens mails sont supprimés |
| `MP_SMTP_AUTH_ACCEPT_ANY` | `1` | Accepte n'importe quel identifiant SMTP |
| `MP_SMTP_AUTH_ALLOW_INSECURE` | `1` | Autorise l'authentification sans TLS |
| `MP_DATABASE` | `/data/mailpit.db` | Mails conservés dans le volume `mailpit-data` |

**Paramètres SMTP à donner aux autres outils :** hôte `mailpit`, port `1025`, sans TLS, identifiant quelconque. Depuis votre PC : l'adresse de la VM, port `1025`.

### uptime-kuma (port 3001)

Les réglages vivent dans le volume `uptime-kuma-data` (base **SQLite**, imposée par `UPTIME_KUMA_DB_TYPE=sqlite` : l'écran de choix de base n'apparaît plus).

| Fichier | Rôle |
| --- | --- |
| `monitors.yaml` | La liste des sondes (par groupe) et la notification mail : **c'est ici qu'on ajoute un outil** |
| `sync.py` | Applique `monitors.yaml` via l'API Socket.IO d'Uptime Kuma |
| `kuma-sync.sh` | Lancé par Terraform, et installé dans la VM sous la commande `kuma-sync` |

1. **Rien à faire au déploiement** : Terraform (`terraform_data.uptime_kuma_sync`) crée le compte administrateur (variables `admin_*`), la notification « Mailpit (SMTP) » (mails vers `dsi@pilat.local`, visibles dans Mailpit) et 27 éléments : 6 groupes et 21 sondes couvrant tous les outils.
2. Après une modification de `monitors.yaml` : redéployez, Terraform relance la synchronisation. Pour l'appliquer sans redéployer, éditez `/opt/pilat/apps/uptime-kuma/monitors.yaml` dans la VM et lancez `kuma-sync` (identifiant et mot de passe demandés). Le script est idempotent : il crée ce qui manque, corrige ce qui diffère du fichier et ne touche pas au reste.
3. Le compte admin n'est créé que si Kuma n'en a aucun. Changer `admin_password` ensuite ne le modifie pas dans Kuma : changez-le d'abord dans l'interface (Paramètres > Sécurité), sinon la synchronisation échoue.
4. `kuma-sync --prune` supprime en plus les sondes qu'il gère (description commençant par `[kuma-sync]`) et qui ne sont plus dans le fichier. Les sondes créées à la main ne sont jamais supprimées.

Exemple de sonde :

```yaml
  - name: Mon outil
    type: http          # http, keyword (+ keyword:), port (+ hostname:, port:)
    url: http://mon-outil:8080/health
```

Utilisez les **noms de conteneur** (Uptime Kuma est sur `pilat-apps`). node-exporter, sur le réseau de la VM, est joint via `host.docker.internal`.

Si la double authentification est activée sur le compte : `KUMA_2FA=123456 kuma-sync`.

### sre-dashboard (port 8090)

Le tableau de bord SRE maison : SLO global de l'infrastructure, SLO par catégorie avec les conteneurs et leurs logs (via Loki), VM, alertes et tickets GLPI. Le [guide du tableau de bord SRE](../docs/sre-dashboard.md) explique chaque graphique.

| Fichier | Rôle |
| --- | --- |
| `server.py` | Sert la page et relaie en lecture seule (GET) Prometheus, Alertmanager, les logs Loki d'un conteneur, l'état du mode panne de demo-flask, Toxiproxy et les tickets GLPI (API REST, compte admin) |
| `static/index.html`, `static/style.css` | Structure de la page, charte graphique du site et du portail |
| `static/app.js` | Requêtes PromQL, graphiques SVG, actualisation toutes les 15 s |

- **Modifier une requête ou un graphique** : dans `static/app.js`, une fonction `load…` par section. Rechargez la page après le déploiement ; seul un changement de `server.py` demande `docker restart sre-dashboard`.
- **Changer une source** : variables `PROMETHEUS_URL`, `ALERTMANAGER_URL`, `LOKI_URL`, `DEMO_FLASK_URL`, `TOXIPROXY_URL`, `GLPI_URL` (par défaut les noms de conteneur). Pour GLPI, aussi `GLPI_USER` et `GLPI_PASSWORD` ou `GLPI_USER_TOKEN` ([détail](../docs/sre-dashboard.md#onglet-tickets-glpi)).
- **Objectif du SLO** : `SLO_TARGET` dans `app.js` doit suivre `slo:infra:objectif` dans `apps/prometheus/rules/slo-infra.yml` (il vaut aussi pour les catégories).

Validation (syntaxe Python) :

```bash
docker run --rm -v $A/sre-dashboard:/app python:3.12-alpine python -m py_compile /app/server.py
```

---

## Collecte

### node-exporter (port 9100)

Pas de fichier de config. Ses options sont dans `command` (`terraform/app-node-exporter.tf`), par exemple pour activer un collecteur désactivé par défaut :

```hcl
command = ["--path.rootfs=/host", "--web.listen-address=:9100", "--collector.systemd"]
```

Il tourne sur le réseau de la VM. Si vous changez son port, changez aussi la cible `host.docker.internal:9100` dans `prometheus.yml`.

Son collecteur textfile lit `/var/lib/pilat/textfile` (option `--collector.textfile.directory`). Le script [`stockage-docker.sh`](node-exporter/stockage-docker.sh) y écrit toutes les 5 min la place occupée par les volumes, journaux et images Docker (timer systemd `pilat-stockage-docker`, installé par `provision/deploy-apps.sh`, commande `stockage-docker` dans la VM) : voir l'[onglet Matériel](../docs/sre-dashboard.md#onglet-matériel) du tableau de bord SRE.

### cadvisor (port 8081)

Pas de fichier de config ; options dans `command` (`terraform/app-cadvisor.tf`) :

- `--housekeeping_interval=15s` : fréquence de mesure ; plus court = plus de CPU.
- `--docker_only=true` : ignore ce qui n'est pas un conteneur Docker.
- Pour alléger encore : `--disable_metrics=percpu,sched,tcp,udp,disk,referenced_memory`.

Il doit rester `privileged`, avec ses montages en lecture seule de `/`, `/sys`, `/var/run`, `/var/lib/docker` et `/dev/disk`.

### blackbox-exporter (port 9115)

Fichier : `apps/blackbox-exporter/blackbox.yml`. Il définit **comment** sonder ; la **liste des cibles** est dans `prometheus.yml` (jobs `blackbox-http` pour HTTP et `blackbox-tcp` pour la base GLPI).

Exemple : un module qui exige un texte dans la page :

```yaml
  http_site_ok:
    prober: http
    timeout: 5s
    http:
      preferred_ip_protocol: ip4
      fail_if_body_not_matches_regexp: ["Pilat Industries"]
```

Il s'utilise via un job Prometheus avec `params: { module: [http_site_ok] }`.

Validation :

```bash
docker run --rm -v $A/blackbox-exporter:/c prom/blackbox-exporter:v0.30.0 --config.file=/c/blackbox.yml --config.check
```

Test manuel d'une sonde : `curl 'localhost:9115/probe?module=http_2xx&target=http://pilat-web/'`.

### nginx-exporter (port 9113)

Pas de fichier de config. L'adresse lue est dans `command` (`terraform/app-nginx-exporter.tf`) :

```hcl
command = ["--nginx.scrape-uri=http://pilat-web:8080/stub_status"]
```

Pour superviser un autre nginx : activez `stub_status` dans ce nginx (voir `apps/site-pilat/conf.d/default.conf`), puis créez un second module nginx-exporter qui pointe dessus.

### alloy (port 12345)

Fichier : `apps/alloy/config.alloy` (syntaxe Alloy). La chaîne actuelle : découverte des conteneurs → étiquetage (`container`, `app`, `stream`) → envoi à Loki.

- **Ignorer les logs d'un conteneur** : ajoutez une règle dans `discovery.relabel "containers"` :

  ```alloy
  rule {
    source_labels = ["__meta_docker_container_name"]
    regex         = "/cadvisor"
    action        = "drop"
  }
  ```

- **Nouvelle étiquette** : une règle `rule { source_labels = [...] target_label = "..." }`, à partir des métadonnées `__meta_docker_*`.
- L'interface `:12345` montre le graphe des composants et leur état.
- Validation :

  ```bash
  docker run --rm -v $A/alloy:/c grafana/alloy:v1.22.0 fmt /c/config.alloy
  ```

### otel-collector (4317 gRPC, 4318 HTTP)

Fichier : `apps/otel-collector/config.yaml`, en trois parties :

| Partie | Rôle |
| --- | --- |
| `receivers.otlp` | Entrées 4317 et 4318 : c'est là qu'une app pointe `OTEL_EXPORTER_OTLP_ENDPOINT` (`http://otel-collector:4317` depuis le réseau des apps, ou l'adresse de la VM depuis le PC) |
| `processors` | `memory_limiter` (256 Mo), `batch` |
| `exporters` + `service.pipelines` | Traces → `tempo:4317`, métriques → `:8889` lu par Prometheus, logs → `loki:3100/otlp` |

- **Voir ce qui passe** : ajoutez l'exportateur `debug: { verbosity: detailed }` et mettez-le dans la pipeline voulue. Le détail s'affiche dans `docker logs otel-collector`.
- La version 0.166 refuse `resource_to_telemetry_conversion` dans l'exportateur `prometheus`.
- Validation :

  ```bash
  docker run --rm -v $A/otel-collector:/c otel/opentelemetry-collector-contrib:0.166.0 validate --config=/c/config.yaml
  ```

---

## Stockage

### loki (port 3100)

Fichier : `apps/loki/loki.yaml`.

| Réglage | Clé | Valeur actuelle |
| --- | --- | --- |
| Durée de conservation | `limits_config.retention_period` | `168h` (7 jours) |
| Purge effective | `compactor.retention_enabled` | `true` (indispensable pour que la rétention s'applique) |
| Métadonnées OTLP (`trace_id`…) | `limits_config.allow_structured_metadata` | `true` |
| Niveau de logs de Loki | `server.log_level` | `warn` |

- Ne modifiez pas `schema_config` sur une installation qui a des données : ajoutez une **nouvelle** entrée avec une date `from` future.
- Validation :

  ```bash
  docker run --rm -v $A/loki:/c grafana/loki:3.7.11 -config.file=/c/loki.yaml -verify-config
  ```

### tempo (port 3200)

Fichier : `apps/tempo/tempo.yaml`.

| Réglage | Clé | Valeur actuelle |
| --- | --- | --- |
| Durée de conservation des traces | `compactor.compaction.block_retention` | `72h` |
| Métriques générées à partir des traces | `overrides.defaults.metrics_generator.processors` | `service-graphs`, `span-metrics`, `local-blocks` |
| Destination de ces métriques | `metrics_generator.storage.remote_write` | `http://prometheus:9090/api/v1/write` |
| Entrées OTLP | `distributor.receivers.otlp` | `0.0.0.0:4317` et `:4318` (internes) |

- Les tableaux de bord de demo-flask et la carte des services de Grafana reposent sur `span-metrics` et `service-graphs` : ne les retirez pas.
- Les récepteurs doivent écouter sur `0.0.0.0` : depuis Tempo 2.7, ils n'écoutent par défaut que sur `localhost`.
- Pas d'outil de validation simple : après déploiement, vérifiez `docker logs tempo` et `curl localhost:3200/ready`.

---

## Outils IT

### glpi (port 8080) et glpi-db

**Installation :** elle se fait seule au premier démarrage, grâce aux variables `GLPI_DB_*` de `terraform/app-glpi.tf`. Les mots de passe de la base sont générés par Terraform (`tf output -raw glpi_db_password`).

**Après l'installation :**

1. **Compte** : Terraform lance `apps/glpi/set-admin.sh` une fois GLPI installé. Le super-administrateur `glpi` est renommé selon `admin_username` et reçoit `admin_password`, et les autres comptes par défaut (`post-only`, `tech`, `normal`) sont désactivés. Connectez-vous avec le compte admin. Le même script active l'API REST (avec connexion par identifiant) pour le seul réseau Docker `pilat-apps` : l'onglet [Tickets GLPI](../docs/sre-dashboard.md#onglet-tickets-glpi) du tableau de bord SRE s'en sert.
2. **Mails** : Configuration > Notifications > Configuration des suivis par courriels :

   | Champ | Valeur |
   | --- | --- |
   | Mode d'envoi | SMTP |
   | Hôte SMTP | `mailpit` |
   | Port | `1025` |
   | Sécurité | Aucune |

   Puis activez les notifications (Configuration > Notifications).
3. Entités, catégories, profils, inventaire : interface GLPI.

**Base MariaDB (`glpi-db`) :**

- Les variables `MARIADB_*` ne servent **qu'à la première initialisation** du volume `glpi-db-data`. Changer un mot de passe dans Terraform ensuite casse la connexion de GLPI : il faut aussi le changer dans la base.
- Sauvegarde :

  ```bash
  docker exec glpi-db sh -c 'mariadb-dump -uroot -p"$MARIADB_ROOT_PASSWORD" glpi' > glpi-$(date +%F).sql
  ```

---

## Tests

Le mode d'emploi (scénarios, pannes, lecture des résultats) est dans le guide [Tests de charge](../docs/tests-de-charge.md). Cette section ne décrit que la configuration.

### toxiproxy (API 8474, proxys 18080, 15000, 18090, 13000)

| Fichier | Rôle |
| --- | --- |
| `terraform/app-toxiproxy.tf` | Ports publiés (API et un port par proxy), options de lancement |
| `apps/toxiproxy/config/toxiproxy.json` | Proxys créés au démarrage, montés dans `/config` |
| `apps/toxiproxy/toxi.sh` | Commande `toxi` de la VM (installée dans `/usr/local/bin`) |

**Proxys** : chaque entrée de `toxiproxy.json` a un nom (utilisé par `toxi`), une adresse d'écoute dans le conteneur et une cible joignable sur `pilat-apps` :

```json
{ "name": "site-pilat", "listen": "0.0.0.0:18080", "upstream": "pilat-web:80", "enabled": true }
```

Un nouveau proxy demande aussi son port dans `ports` de `terraform/app-toxiproxy.tf`, sinon il n'est joignable que depuis les autres conteneurs.

**Options** (`command`) : `-host=0.0.0.0` (API joignable hors du conteneur), `-config` (fichier des proxys), `-proxy-metrics` et `-runtime-metrics` (métriques Prometheus sur `/metrics`, collectées par le job `toxiproxy`).

**État** : les toxiques ajoutés avec `toxi` vivent en mémoire. Un redéploiement qui recrée le conteneur (`toxiproxy.json` modifié, nouvelle image) les efface, et repart des proxys du fichier.

**Supervision** : Uptime Kuma sonde l'API (`/version`, groupe Tests), de même que Blackbox. Les proxys ne sont volontairement pas sondés, puisqu'ils sont faits pour tomber pendant les tests.

**Valider** : `docker run --rm -v /opt/pilat/apps/toxiproxy/config:/c:ro python:3.12-alpine python -m json.tool /c/toxiproxy.json`

### k6 (commande `charge`)

k6 n'a pas de conteneur permanent : `charge` lance un conteneur jetable sur `pilat-apps`, qui s'arrête à la fin du test.

| Fichier | Rôle |
| --- | --- |
| `terraform/app-k6.tf` | Télécharge l'image (version dans `images.tf`) et la marque `pilat/k6:current` |
| `apps/k6/charge.sh` | Commande `charge` de la VM (installée dans `/usr/local/bin`) |
| `apps/k6/lib/cibles.js` | Cibles (proxy et accès direct), pages visitées, seuils de réussite |
| `apps/k6/scenarios/*.js` | Un fichier par scénario : profil de charge (`stages`) ; `panne.js` active le mode panne de demo-flask pour tester le [SLO](../docs/slo.md) |

**Réglages courants** :

| Besoin | Où |
| --- | --- |
| Changer les seuils (p95, taux d'erreurs) | `SEUILS` dans `lib/cibles.js` |
| Ajouter une page visitée | `chemins` de la cible dans `lib/cibles.js` |
| Changer un profil (paliers, durées) | `stages` du scénario |
| Statistiques envoyées à Prometheus | `K6_PROMETHEUS_RW_TREND_STATS` dans `charge.sh` (défaut p50, p95, p99, max) |

**Métriques** : k6 les écrit dans Prometheus en remote write (`--web.enable-remote-write-receiver`, déjà actif pour Tempo), avec le label `testid`. Elles sont préfixées `k6_` : `k6_vus`, `k6_http_reqs_total`, `k6_http_req_duration_p95`, en secondes… Le tableau de bord est `apps/grafana/dashboards/srv-pilat/tests-de-charge.json`.

**Résultats** : un résumé JSON par test dans `/var/lib/pilat/k6/`, qui survit aux redéploiements mais pas à `vagrant destroy`.

**Valider un scénario** sans charger la cible : `charge <scénario> <cible> --vus 1 --iterations 1`.

---

## Rappels

- **Versions des images** : toutes dans `terraform/images.tf`. Lisez les notes de version avant de changer de version majeure (Grafana, Loki, Tempo, GLPI).
- **Ports publiés** : `ports` dans chaque `terraform/app-<nom>.tf`. Pensez à mettre à jour `web_port` pour le portail.
- **Données** : les volumes `<conteneur>-data` survivent à la recréation des conteneurs. Les supprimer (`docker volume rm`) efface les données de l'outil.

---

[Accueil](../README.md) · [Installation](../docs/installation.md) · [Architecture](../docs/architecture.md) · **Configuration des apps** · [Terraform](../terraform/README.md) · [Tests de charge](../docs/tests-de-charge.md) · [SLO](../docs/slo.md)
