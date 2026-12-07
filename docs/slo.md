[Accueil](../README.md) · [Installation](installation.md) · [Architecture](architecture.md) · [Configuration des apps](../apps/README.md) · [Terraform](../terraform/README.md) · [Tests de charge](tests-de-charge.md) · [SLO](slo.md) · [Tableau de bord SRE](sre-dashboard.md)

# SRV-PILAT — SLO des conteneurs

Ce guide présente l'engagement de disponibilité (SLO) de chacun des 20 conteneurs de SRV-PILAT : comment il se mesure, où le lire, comment il alerte, et comment le vérifier en cassant volontairement un service.

## Sommaire

- [En une minute (pour un non-technicien)](#en-une-minute-pour-un-non-technicien)
- [Vocabulaire](#vocabulaire)
- [Les SLO des conteneurs](#les-slo-des-conteneurs)
- [Les requêtes PromQL](#les-requêtes-promql)
- [Les alertes](#les-alertes)
- [Les tableaux de bord](#les-tableaux-de-bord)
- [Vérifier : casser l'application volontairement](#vérifier--casser-lapplication-volontairement)
- [Modifier le SLO](#modifier-le-slo)
- [Fichiers](#fichiers)

## En une minute (pour un non-technicien)

- **L'engagement** : chaque service doit être joignable au moins 99,9 % du temps. On le mesure sur les 30 derniers jours.
- **Le budget d'erreur**, c'est la marge qu'on s'autorise : 0,1 % du temps, soit **43 minutes de panne par mois** et par service.
- Ce budget se **dépense** : une panne, une mise à jour ratée ou un redémarrage en consomment une partie. Tant qu'il en reste, l'équipe peut prendre des risques (nouvelles versions, maintenance). Quand il est épuisé, la priorité passe à la fiabilité, avant les nouveautés.
- Le **burn rate** est la vitesse de dépense. À 1, le budget dure exactement le mois. À 14,4, il serait vide en 2 jours.

L'idée centrale : viser 100 % est impossible et coûte très cher. On décide plutôt d'un niveau « assez bon » pour les utilisateurs, et on gère l'écart comme un budget.

## Vocabulaire

| Terme | Définition | Ici |
| --- | --- | --- |
| **SLI** (indicateur) | Une mesure du service vu par l'utilisateur, exprimée en ratio | Part du temps où le conteneur répond |
| **SLO** (objectif) | La valeur cible du SLI, sur une période | 99,9 % sur 30 jours glissants, pour chaque conteneur |
| **Budget d'erreur** | 1 − SLO : la part d'échecs tolérée | 0,1 %, soit 43,2 min sur 30 jours (0,001 × 43 200 min) |
| **Burn rate** | Taux d'échec observé ÷ taux autorisé | 1 = rythme normal ; 14,4 = 2 % du budget mensuel en 1 h |

## Les SLO des conteneurs

Chacun des **20 conteneurs** a son propre SLO de disponibilité, mesuré avec le meilleur signal disponible :

| Signal | Conteneurs | Série |
| --- | --- | --- |
| Sonde HTTP Blackbox, toutes les 15 s | Les 13 applications web (demo-flask, portail, GLPI, Grafana, Loki…) | `probe_success{job="blackbox-http"}` |
| Sonde TCP Blackbox sur le port 3306 | glpi-db (MariaDB, qui ne parle pas HTTP) | `probe_success{job="blackbox-tcp"}` |
| Collecte Prometheus réussie | node-exporter, cadvisor, nginx-exporter, otel-collector, alloy, blackbox-exporter | `up` |

Pourquoi une sonde, et pas les compteurs de l'application : un serveur ne peut compter que les requêtes qu'il reçoit. S'il est arrêté ou figé, il n'enregistre aucune erreur et un SLI calculé de l'intérieur resterait à 100 % pendant toute la panne. La sonde, elle, échoue, et le SLI chute.

**Fenêtre de 30 jours** : la rétention de Prometheus est de 100 jours : elle couvre toute la fenêtre, plus les 90 jours d'[historique simulé](sre-dashboard.md#historique-simulé). Sur une VM neuve, la fenêtre ne contient que les données depuis la création : le SLI sur 30 jours porte alors sur cette période plus courte. Juste après un test de panne, il peut donc passer sous 99,9 % alors que le budget reste largement positif. Une panne de 5 minutes pèse lourd sur 2 heures d'historique, et peu sur un mois. Le budget en minutes, lui, ne dépend pas de la durée d'historique (voir [plus bas](#les-requêtes-promql)).

**Limites** :

- Une sonde voit le conteneur depuis le réseau, pas la qualité de ses réponses : un conteneur qui répond 200 avec des données fausses reste « disponible ».
- Pour les six collecteurs, le SLI dépend aussi de Prometheus : quand Prometheus est arrêté, rien n'est mesuré, et ces minutes ne comptent ni pour ni contre.
- L'[historique simulé](sre-dashboard.md#historique-simulé) ne contient que les sondes HTTP : glpi-db et les six collecteurs n'ont d'historique que depuis la mise en place de ce SLO.

## Les requêtes PromQL

Elles sont précalculées par des **règles d'enregistrement** dans [apps/prometheus/rules/slo-conteneurs.yml](../apps/prometheus/rules/slo-conteneurs.yml). Les tableaux de bord et l'alerte utilisent ces noms courts. Toutes les séries portent un seul label, `conteneur`, le nom du conteneur Docker. Il est tiré de l'URL sondée ou du nom du job par `label_replace`.

**SLI sur une fenêtre** (ici 1 h ; mêmes règles en 5 min et 30 j) :

```promql
# slo:conteneur_sli:ratio_rate1h
max by (conteneur) (label_replace(avg_over_time(probe_success{job=~"blackbox-http|blackbox-tcp"}[1h]),
  "conteneur", "$1", "instance", "(?:https?://)?([^:/]+).*"))
or max by (conteneur) (label_replace(label_replace(avg_over_time(up{job=~"node|cadvisor|nginx|otel-collector|alloy|blackbox-exporter"}[1h]),
  "conteneur", "$1", "job", "(.*)"), "conteneur", "$1-exporter", "job", "(node|nginx)"))
```

`probe_success` et `up` valent 1 ou 0 : leur moyenne sur la fenêtre est la part du temps où le conteneur répond. La première partie couvre les conteneurs sondés, la seconde, après `or`, les collecteurs.

**Burn rate sur 1 h** : la part d'échecs observée, divisée par la part autorisée.

```promql
# slo:conteneur_burn_rate:1h
(1 - slo:conteneur_sli:ratio_rate1h) / (1 - scalar(slo:conteneurs:objectif))
```

**Budget en minutes** : on compte les minutes d'indisponibilité. Chaque minute des 30 derniers jours coûte sa part de sondes en échec : une minute de panne totale coûte 1 minute de budget.

```promql
# slo:conteneur_budget_consomme:minutes
# somme, minute par minute sur 30 jours, de la part de sondes en échec sur 5 min
sum_over_time((1 - (SLI sur 5 min))[30d:1m])

# slo:conteneur_budget_restant:minutes : 0,001 × 43 200 min = 43,2 min, moins le consommé
(1 - scalar(slo:conteneurs:objectif)) * 43200 - slo:conteneur_budget_consomme:minutes
```

| Série | Contenu |
| --- | --- |
| `slo:conteneurs:objectif` | L'objectif, 0.999 : la seule valeur à changer pour viser un autre SLO |
| `slo:conteneur_sli:ratio_rate5m`, `…1h`, `…30d` | SLI sur 5 min, 1 h et 30 jours |
| `slo:conteneur_burn_rate:5m`, `…1h` | Burn rate |
| `slo:conteneur_budget_consomme:minutes` | Minutes d'indisponibilité sur 30 jours |
| `slo:conteneur_budget_restant:minutes`, `…:ratio` | Budget restant, en minutes et en part des 43,2 min |

Exemple : une panne totale de 3 minutes coûte 3 minutes, et il reste 43,2 − 3 = **40,2 minutes**. Une valeur négative signifie que le SLO n'est plus tenu sur la période.

`[30d:1m]` est une sous-requête : elle évalue le SLI sur 5 min toutes les minutes, sur 30 jours. Comme chaque minute en échec pèse 1/5 dans cinq moyennes successives, la somme retrouve bien sa durée. Ce calcul ne porte que sur les données réellement présentes : il reste juste quand l'historique fait moins de 30 jours, par exemple sur une VM neuve. Ce n'est pas le cas d'une formule comme `(SLI 30 j − objectif) × 43 200` : elle suppose 30 jours de données complets et, avec quelques heures d'historique, affiche des minutes négatives pour un seul incident. Les règles sur 30 jours sont plus lourdes : elles sont évaluées toutes les 5 minutes, contre 30 s pour les autres.

## Les alertes

| Alerte | Condition | Rôle |
| --- | --- | --- |
| `SondeHTTPEnEchec` (critical) | Une sonde (HTTP ou TCP) échoue depuis 2 minutes | Panne en cours d'un conteneur sondé |
| `CibleInjoignable` (critical) | Prometheus n'arrive plus à collecter une cible | Panne en cours d'un collecteur |
| `BudgetConteneurEpuise` (warning) | Le budget d'un conteneur est épuisé depuis 5 minutes | Le SLO de 30 jours n'est plus tenu : priorité à la fiabilité de ce conteneur |

Les deux premières sont dans [alerts.yml](../apps/prometheus/rules/alerts.yml), la troisième dans [slo-conteneurs.yml](../apps/prometheus/rules/slo-conteneurs.yml). Une panne en cours étant déjà signalée par les alertes de sonde et de collecte, il n'y a pas d'alerte de burn rate par conteneur.

**Le chemin** : les règles vivent dans **Prometheus**. **Alertmanager** reçoit les alertes et les envoie par mail à `dsi@pilat.local`, visible dans **Mailpit** (<http://srv-pilat.mshome.net:8025>). Alertmanager ne fait qu'acheminer et regrouper ([configuration](../apps/README.md#alertmanager-port-9093)).

## Les tableaux de bord

- **Tableau de bord SRE**, section [Services et conteneurs](sre-dashboard.md#services-et-conteneurs) : une ligne par conteneur, avec SLI, budget, burn rate, latence, CPU, mémoire et frise de disponibilité.
- **Grafana**, dossier **SRE Pilat**, tableau **SLO des conteneurs** : <http://srv-pilat.mshome.net:3000/d/sre-slo-conteneurs>

| Panneau Grafana | Ce qu'il montre |
| --- | --- |
| Conteneurs suivis, Injoignables en ce moment, Sous l'objectif (30 jours), Budget le plus entamé | Les compteurs d'un coup d'œil |
| SLO par conteneur | SLI sur 30 jours et sur 1 h, budget restant (jauge) et burn rate sur 1 h de chaque conteneur |
| Disponibilité par conteneur | Une frise par conteneur : vert quand il répond, rouge sinon |
| Budget restant, Burn rate 1 h | Leur évolution : chaque incident laisse une marche sur le budget |
| CPU, Mémoire | Consommation de chaque conteneur (cAdvisor) |
| Comment lire ce tableau de bord | Le résumé pour un non-technicien |

Le dossier SRE Pilat vient d'un second fournisseur de tableaux de bord dans Grafana ([configuration](../apps/README.md#grafana-port-3000)).

## Vérifier : casser l'application volontairement

Depuis la VM (`vagrant ssh`), deux façons de casser demo-flask :

**Mode panne de l'application** :

```bash
charge panne api
```

Le scénario active le **mode panne** de demo-flask (`POST /chaos`). Pendant 5 minutes, toutes les requêtes que demo-flask reçoit échouent en 503, y compris les sondes de Blackbox et d'Uptime Kuma. Le terminal affiche l'état de `/health` toutes les 15 s, et la panne s'arrête à la fin, ou sur Ctrl+C. `DUREE` (en minutes) et `TAUX` (part des requêtes en échec) se passent avec `-e` : `charge panne api -e DUREE=3 -e TAUX=0.1`.

**Arrêt du conteneur** : `docker stop demo-flask`, puis `docker start demo-flask`. Le même test vaut pour n'importe quel conteneur, par exemple `docker stop loki`.

Ce qu'on observe pendant une panne totale :

| Après le début | Ce qui se passe |
| --- | --- |
| 15 s | La première sonde échoue : le conteneur passe en tête du tableau, en rouge, et le bandeau du tableau de bord SRE passe à « Incident » |
| 1 à 2 min | Le burn rate sur 5 min dépasse 100 (environ 1 000 en panne totale) |
| 2 min | `SondeHTTPEnEchec` passe en *firing* (ou `CibleInjoignable` pour un collecteur), et le mail part vers Mailpit |
| Pendant la panne | Le budget perd environ une minute par minute de panne (il se recalcule toutes les 5 min) |

Le budget consommé ne revient pas : il ne se « rembourse » qu'en sortant de la fenêtre de 30 jours. Ce coût réel d'un incident est tout l'intérêt du budget.

Avec un `TAUX` partiel, les sondes échouent dans la même proportion : le burn rate de demo-flask vaut environ `TAUX × 1 000` (taux d'échec ÷ 0,1 %).

Le mode panne se pilote aussi directement : `curl http://localhost:5000/chaos` donne son état, `curl -X POST "http://localhost:5000/chaos?minutes=2&taux=0.5"` le déclenche, `curl -X POST "http://localhost:5000/chaos?minutes=0"` l'arrête. Le scénario est dans [apps/k6/scenarios/panne.js](../apps/k6/scenarios/panne.js), et le [guide des tests de charge](tests-de-charge.md) détaille la commande `charge`.

Toxiproxy ne sert pas à ce test : ses pannes sont réseau, côté client, et les sondes Blackbox joignent les conteneurs directement, sans passer par Toxiproxy : le SLI ne bouge pas.

## Modifier le SLO

| Changement | Où |
| --- | --- |
| Objectif (ex. 99,5 %) | `slo:conteneurs:objectif` dans [slo-conteneurs.yml](../apps/prometheus/rules/slo-conteneurs.yml), `SLO_TARGET` dans [app.js](../apps/sre-dashboard/static/app.js), et les seuils du tableau Grafana |
| Ajouter un conteneur | Son URL dans le job `blackbox-http` (ou `blackbox-tcp`) de [prometheus.yml](../apps/prometheus/prometheus.yml) : il apparaît tout seul. Son nom lisible va dans la table `NOMS` d'`app.js` |
| Alerte de burn rate | Le *SRE Workbook* propose une alerte à deux fenêtres : `slo:conteneur_burn_rate:1h > 14.4 and slo:conteneur_burn_rate:5m > 14.4` |
| Fenêtre de 30 jours | Règles `ratio_rate30d` et budget (`[30d]`, 43 200 = minutes en 30 jours), rétention `--storage.tsdb.retention.time` dans [app-prometheus.tf](../terraform/app-prometheus.tf) |

Puis redéployez ([méthode](architecture.md#modifier-une-application)). Prometheus et Grafana sont recréés avec leur nouvelle configuration, sans perdre leurs données.

## Fichiers

| Fichier | Rôle |
| --- | --- |
| [apps/prometheus/rules/slo-conteneurs.yml](../apps/prometheus/rules/slo-conteneurs.yml) | Objectif, SLI, burn rate, budget, alerte `BudgetConteneurEpuise` |
| [apps/prometheus/prometheus.yml](../apps/prometheus/prometheus.yml) | Cibles des sondes (jobs `blackbox-http` et `blackbox-tcp`) |
| [apps/grafana/dashboards/sre-pilat/slo-conteneurs.json](../apps/grafana/dashboards/sre-pilat/slo-conteneurs.json) | Tableau de bord « SLO des conteneurs » |
| [apps/grafana/provisioning/dashboards/dashboards.yaml](../apps/grafana/provisioning/dashboards/dashboards.yaml) | Dossiers SRV-PILAT et SRE Pilat |
| [apps/demo-flask/app.py](../apps/demo-flask/app.py) | Mode panne (`/chaos`) |
| [apps/k6/scenarios/panne.js](../apps/k6/scenarios/panne.js) | Scénario qui active le mode panne : `charge panne api` |
| [terraform/app-prometheus.tf](../terraform/app-prometheus.tf) | Rétention de 100 jours |

---

[Accueil](../README.md) · [Installation](installation.md) · [Architecture](architecture.md) · [Configuration des apps](../apps/README.md) · [Terraform](../terraform/README.md) · [Tests de charge](tests-de-charge.md) · **SLO**
