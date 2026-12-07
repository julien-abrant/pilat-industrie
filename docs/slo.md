[Accueil](../README.md) · [Installation](installation.md) · [Architecture](architecture.md) · [Configuration des apps](../apps/README.md) · [Terraform](../terraform/README.md) · [Tests de charge](tests-de-charge.md) · [SLO](slo.md) · [Tableau de bord SRE](sre-dashboard.md)

# SRV-PILAT — SLO de l'infrastructure

Ce guide présente l'engagement de disponibilité (SLO) de SRV-PILAT : le SLO global de l'infrastructure, et son détail par conteneur. Il explique comment ils se mesurent, où les lire, comment ils alertent, et comment les vérifier en cassant volontairement un service.

## Sommaire

- [En une minute (pour un non-technicien)](#en-une-minute-pour-un-non-technicien)
- [Vocabulaire](#vocabulaire)
- [Le SLO global de l'infrastructure](#le-slo-global-de-linfrastructure)
- [Les SLO des conteneurs](#les-slo-des-conteneurs)
- [Les requêtes PromQL](#les-requêtes-promql)
- [Les alertes](#les-alertes)
- [Les tableaux de bord](#les-tableaux-de-bord)
- [Vérifier : casser l'application volontairement](#vérifier--casser-lapplication-volontairement)
- [Modifier le SLO](#modifier-le-slo)
- [Fichiers](#fichiers)

## En une minute (pour un non-technicien)

- **L'engagement** : l'infrastructure doit être complète au moins 99,9 % du temps, c'est-à-dire que **ses 20 conteneurs répondent tous**. Un seul conteneur injoignable, et toute l'infrastructure est en défaut. On le mesure sur les 30 derniers jours.
- **Le budget d'erreur**, c'est la marge qu'on s'autorise : 0,1 % du temps, soit **43 minutes de défaut par mois** pour toute l'infrastructure.
- Ce budget se **dépense** : une panne, une mise à jour ratée ou un redémarrage en consomment une partie. Tant qu'il en reste, l'équipe peut prendre des risques (nouvelles versions, maintenance). Quand il est épuisé, la priorité passe à la fiabilité, avant les nouveautés.
- Le **burn rate** est la vitesse de dépense. À 1, le budget dure exactement le mois. À 14,4, il serait vide en 2 jours.

L'idée centrale : viser 100 % est impossible et coûte très cher. On décide plutôt d'un niveau « assez bon » pour les utilisateurs, et on gère l'écart comme un budget.

## Vocabulaire

| Terme | Définition | Ici |
| --- | --- | --- |
| **SLI** (indicateur) | Une mesure du service vu par l'utilisateur, exprimée en ratio | Part des minutes où les 20 conteneurs répondent tous |
| **SLO** (objectif) | La valeur cible du SLI, sur une période | 99,9 % sur 30 jours glissants |
| **Budget d'erreur** | 1 − SLO : la part d'échecs tolérée | 0,1 %, soit 43,2 min sur 30 jours (0,001 × 43 200 min) |
| **Burn rate** | Taux d'échec observé ÷ taux autorisé | 1 = rythme normal ; 14,4 = 2 % du budget mensuel en 1 h |

## Le SLO global de l'infrastructure

**La règle** : tant que 100 % des conteneurs ne sont pas UP, l'infrastructure est en défaut. Chaque minute, sa disponibilité est celle du conteneur le moins disponible (`min()` sur les 20 conteneurs). Une minute où un seul conteneur échoue à toutes ses sondes coûte une minute de budget, qu'un conteneur ou dix soient tombés.

| | Valeur |
| --- | --- |
| SLI | Part des minutes où les 20 conteneurs répondent tous |
| SLO | 99,9 % sur 30 jours glissants |
| Budget | 43,2 min de défaut sur 30 jours, pour toute l'infrastructure |
| Alertes | `SLOInfraBudgetBrule` (burn rate > 14,4 sur 1 h et sur 5 min), `SLOInfraBudgetEpuise` (budget épuisé) |

Les règles sont dans [apps/prometheus/rules/slo-infra.yml](../apps/prometheus/rules/slo-infra.yml) :

```promql
# Disponibilité de l'infrastructure sur une minute : celle du conteneur le moins disponible
# DISPO_1M = slo:infra_disponible:ratio_rate1m
min(
  max by (conteneur) (label_replace(avg_over_time(probe_success{job=~"blackbox-http|blackbox-tcp"}[1m]),
    "conteneur", "$1", "instance", "(?:https?://)?([^:/]+).*"))
  or max by (conteneur) (label_replace(label_replace(avg_over_time(up{job=~"node|cadvisor|nginx|otel-collector|alloy|blackbox-exporter"}[1m]),
    "conteneur", "$1", "job", "(.*)"), "conteneur", "$1-exporter", "job", "(node|nginx)"))
)

# SLI sur 30 jours (mêmes règles en 5 min et 1 h) : moyenne, minute par minute
avg_over_time((DISPO_1M)[30d:1m])

# Budget consommé, en minutes de défaut sur 30 jours
sum_over_time((1 - DISPO_1M)[30d:1m])
```

| Série | Contenu |
| --- | --- |
| `slo:infra:objectif` | L'objectif, 0.999 |
| `slo:infra_disponible:ratio_rate1m` | Disponibilité de l'infrastructure sur la dernière minute (1 = complète) |
| `slo:infra_conteneurs:suivis`, `…:injoignables` | Nombre de conteneurs suivis, et de conteneurs dont la dernière sonde ou collecte a échoué |
| `slo:infra_sli:ratio_rate5m`, `…1h`, `…30d` | SLI sur 5 min, 1 h et 30 jours |
| `slo:infra_burn_rate:5m`, `…1h` | Burn rate |
| `slo:infra_budget_total:minutes`, `…_consomme:…`, `…_restant:…` | Budget : 43,2 min, minutes consommées, minutes restantes (et `slo:infra_budget_restant:ratio`) |

Les fenêtres sont calculées sur les sondes brutes, par sous-requête minute par minute, et non sur les règles d'enregistrement : l'historique existant, y compris l'[historique simulé](sre-dashboard.md#historique-simulé), compte dès le premier calcul. Le calcul sur 30 jours prend moins de 0,1 s ; il est fait toutes les 5 minutes.

**Une approximation** : si deux conteneurs tombent chacun 30 secondes, à des moments différents de la même minute, la minute compte 30 secondes de défaut, pas une minute. À l'échelle de la minute, c'est négligeable.

Le budget global se consomme forcément plus vite que celui de chaque conteneur : il additionne les pannes de tous. Avec 20 conteneurs, tenir 99,9 % pour l'ensemble demande que chacun fasse nettement mieux. Le détail par conteneur ci-dessous sert à trouver qui consomme le budget.

## Les SLO des conteneurs

Chacun des **20 conteneurs** a aussi son propre SLO de disponibilité (99,9 % sur 30 jours, 43,2 min de budget chacun). C'est le détail du SLO global : il montre quel conteneur met l'infrastructure en défaut. La disponibilité se mesure avec le meilleur signal disponible :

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

Celles du SLO global sont [plus haut](#le-slo-global-de-linfrastructure). Celles des conteneurs sont précalculées par des **règles d'enregistrement** dans [apps/prometheus/rules/slo-conteneurs.yml](../apps/prometheus/rules/slo-conteneurs.yml). Les tableaux de bord et l'alerte utilisent ces noms courts. Toutes les séries portent un seul label, `conteneur`, le nom du conteneur Docker. Il est tiré de l'URL sondée ou du nom du job par `label_replace`.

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
| `SLOInfraBudgetBrule` (critical) | Burn rate de l'infrastructure au-dessus de 14,4 sur 1 h **et** sur 5 min, depuis 1 min | L'infrastructure est en défaut et dépense 2 % de son budget mensuel par heure : il faut agir tout de suite |
| `SLOInfraBudgetEpuise` (warning) | Le budget de l'infrastructure est épuisé depuis 5 minutes | Le SLO global n'est plus tenu sur 30 jours : priorité à la fiabilité |
| `SondeHTTPEnEchec` (critical) | Une sonde (HTTP ou TCP) échoue depuis 2 minutes | Panne en cours d'un conteneur sondé : elle dit lequel |
| `CibleInjoignable` (critical) | Prometheus n'arrive plus à collecter une cible | Panne en cours d'un collecteur |
| `BudgetConteneurEpuise` (warning) | Le budget d'un conteneur est épuisé depuis 5 minutes | Le SLO de 30 jours de ce conteneur n'est plus tenu |

Les alertes du SLO global sont dans [slo-infra.yml](../apps/prometheus/rules/slo-infra.yml), celles des sondes et de la collecte dans [alerts.yml](../apps/prometheus/rules/alerts.yml), et `BudgetConteneurEpuise` dans [slo-conteneurs.yml](../apps/prometheus/rules/slo-conteneurs.yml).

`SLOInfraBudgetBrule` suit la méthode du chapitre « Alerting on SLOs » du *SRE Workbook* de Google (deux fenêtres) :

- **14,4** : à ce rythme, on dépense 2 % du budget mensuel en une heure (14,4 × 1 h ÷ 720 h = 2 %). Le budget serait épuisé en un peu plus de 2 jours.
- **Fenêtre de 1 h** : la consommation est forte et dure. Pour l'infrastructure, il suffit d'environ 1 minute de défaut dans l'heure (14,4 × 0,1 % × 60 min).
- **Fenêtre de 5 min** : la consommation est encore en cours. Sans elle, l'alerte resterait active près d'une heure après la réparation.

**Le chemin** : les règles vivent dans **Prometheus**. **Alertmanager** reçoit les alertes et les envoie par mail à `dsi@pilat.local`, visible dans **Mailpit** (<http://srv-pilat.mshome.net:8025>). Alertmanager ne fait qu'acheminer et regrouper ([configuration](../apps/README.md#alertmanager-port-9093)).

## Les tableaux de bord

- **Tableau de bord SRE** : en tête de page, la section [Engagement de service](sre-dashboard.md#engagement-de-service) donne le SLO global ; la section [Services et conteneurs](sre-dashboard.md#services-et-conteneurs) en donne le détail, une ligne par conteneur.
- **Grafana**, dossier **SRE Pilat**, tableau **SLO de l'infrastructure** : <http://srv-pilat.mshome.net:3000/d/sre-slo-infra>

| Panneau Grafana | Ce qu'il montre |
| --- | --- |
| État de l'infrastructure | « Opérationnelle » en vert, ou « En défaut » en rouge dès qu'un conteneur ne répond pas |
| Conteneurs UP, SLI sur 30 jours, Budget d'erreur restant, Burn rate sur 1 h | Les chiffres clés d'un coup d'œil |
| Infrastructure disponible | Une frise : verte quand les 20 conteneurs répondent, rouge sinon |
| Budget d'erreur restant, Burn rate, SLI face à l'objectif | Leur évolution : chaque défaut laisse une marche sur le budget |
| Qui met l'infrastructure en défaut | Les conteneurs qui ont manqué une sonde, minute par minute |
| Comment lire ce tableau de bord | Le résumé pour un non-technicien |

- **Grafana**, même dossier, tableau **SLO des conteneurs** : <http://srv-pilat.mshome.net:3000/d/sre-slo-conteneurs>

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
| 15 s | La première sonde échoue : le bandeau du tableau de bord SRE passe à « Infrastructure en défaut », la tuile « Conteneurs UP » à 19 / 20, et le conteneur passe en tête du tableau, en rouge |
| 1 à 2 min | Le burn rate sur 5 min de l'infrastructure et du conteneur dépasse 100 (environ 1 000 en panne totale) |
| 2 min | `SondeHTTPEnEchec` passe en *firing* (ou `CibleInjoignable` pour un collecteur), et le mail part vers Mailpit |
| 2 à 3 min | `SLOInfraBudgetBrule` passe en *firing* : le burn rate dépasse 14,4 sur 5 min et sur 1 h |
| Pendant la panne | Le budget de l'infrastructure et celui du conteneur perdent environ une minute par minute de panne (ils se recalculent toutes les 5 min) |

Le budget consommé ne revient pas : il ne se « rembourse » qu'en sortant de la fenêtre de 30 jours. Ce coût réel d'un incident est tout l'intérêt du budget.

Avec un `TAUX` partiel, les sondes échouent dans la même proportion : le burn rate de demo-flask vaut environ `TAUX × 1 000` (taux d'échec ÷ 0,1 %).

Le mode panne se pilote aussi directement : `curl http://localhost:5000/chaos` donne son état, `curl -X POST "http://localhost:5000/chaos?minutes=2&taux=0.5"` le déclenche, `curl -X POST "http://localhost:5000/chaos?minutes=0"` l'arrête. Le scénario est dans [apps/k6/scenarios/panne.js](../apps/k6/scenarios/panne.js), et le [guide des tests de charge](tests-de-charge.md) détaille la commande `charge`.

Toxiproxy ne sert pas à ce test : ses pannes sont réseau, côté client, et les sondes Blackbox joignent les conteneurs directement, sans passer par Toxiproxy : le SLI ne bouge pas.

## Modifier le SLO

| Changement | Où |
| --- | --- |
| Objectif (ex. 99,5 %) | `slo:infra:objectif` dans [slo-infra.yml](../apps/prometheus/rules/slo-infra.yml) et `slo:conteneurs:objectif` dans [slo-conteneurs.yml](../apps/prometheus/rules/slo-conteneurs.yml), `SLO_TARGET` dans [app.js](../apps/sre-dashboard/static/app.js), et les seuils des tableaux Grafana |
| Ajouter un conteneur | Son URL dans le job `blackbox-http` (ou `blackbox-tcp`) de [prometheus.yml](../apps/prometheus/prometheus.yml) : il entre tout seul dans le SLO global et dans le détail par conteneur. Son nom lisible va dans la table `NOMS` d'`app.js` |
| Seuils d'alerte | Règle `SLOInfraBudgetBrule` (14,4 sur 1 h et 5 min). Le *SRE Workbook* ajoute souvent une alerte plus lente : burn rate > 6 sur 6 h et 30 min |
| Fenêtre de 30 jours | Règles `ratio_rate30d` et budget (`[30d]`, 43 200 = minutes en 30 jours), rétention `--storage.tsdb.retention.time` dans [app-prometheus.tf](../terraform/app-prometheus.tf) |

Puis redéployez ([méthode](architecture.md#modifier-une-application)). Prometheus et Grafana sont recréés avec leur nouvelle configuration, sans perdre leurs données.

## Fichiers

| Fichier | Rôle |
| --- | --- |
| [apps/prometheus/rules/slo-infra.yml](../apps/prometheus/rules/slo-infra.yml) | SLO global : objectif, SLI, burn rate, budget, alertes `SLOInfraBudgetBrule` et `SLOInfraBudgetEpuise` |
| [apps/prometheus/rules/slo-conteneurs.yml](../apps/prometheus/rules/slo-conteneurs.yml) | SLO par conteneur : objectif, SLI, burn rate, budget, alerte `BudgetConteneurEpuise` |
| [apps/prometheus/prometheus.yml](../apps/prometheus/prometheus.yml) | Cibles des sondes (jobs `blackbox-http` et `blackbox-tcp`) |
| [apps/grafana/dashboards/sre-pilat/slo-infra.json](../apps/grafana/dashboards/sre-pilat/slo-infra.json) | Tableau de bord « SLO de l'infrastructure » |
| [apps/grafana/dashboards/sre-pilat/slo-conteneurs.json](../apps/grafana/dashboards/sre-pilat/slo-conteneurs.json) | Tableau de bord « SLO des conteneurs » |
| [apps/grafana/provisioning/dashboards/dashboards.yaml](../apps/grafana/provisioning/dashboards/dashboards.yaml) | Dossiers SRV-PILAT et SRE Pilat |
| [apps/demo-flask/app.py](../apps/demo-flask/app.py) | Mode panne (`/chaos`) |
| [apps/k6/scenarios/panne.js](../apps/k6/scenarios/panne.js) | Scénario qui active le mode panne : `charge panne api` |
| [terraform/app-prometheus.tf](../terraform/app-prometheus.tf) | Rétention de 100 jours |

---

[Accueil](../README.md) · [Installation](installation.md) · [Architecture](architecture.md) · [Configuration des apps](../apps/README.md) · [Terraform](../terraform/README.md) · [Tests de charge](tests-de-charge.md) · **SLO**
