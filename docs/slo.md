[Accueil](../README.md) · [Installation](installation.md) · [Architecture](architecture.md) · [Configuration des apps](../apps/README.md) · [Terraform](../terraform/README.md) · [Tests de charge](tests-de-charge.md) · [SLO](slo.md) · [Tableau de bord SRE](sre-dashboard.md)

# SRV-PILAT — SLO de demo-flask et des conteneurs

Ce guide présente l'engagement de disponibilité (SLO) de l'API demo-flask : comment il se mesure, comment le lire dans Grafana, comment il alerte, et comment le vérifier en cassant volontairement l'application. Il présente aussi le [SLO de disponibilité de chacun des 20 conteneurs](#les-slo-des-conteneurs), plus simple, qui couvre tout SRV-PILAT.

## Sommaire

- [En une minute (pour un non-technicien)](#en-une-minute-pour-un-non-technicien)
- [Vocabulaire](#vocabulaire)
- [Le SLO de demo-flask](#le-slo-de-demo-flask)
- [Les requêtes PromQL](#les-requêtes-promql)
- [L'alerte à deux fenêtres](#lalerte-à-deux-fenêtres)
- [Le tableau de bord](#le-tableau-de-bord)
- [Vérifier : casser l'application volontairement](#vérifier--casser-lapplication-volontairement)
- [Les SLO des conteneurs](#les-slo-des-conteneurs)
- [Modifier le SLO](#modifier-le-slo)
- [Fichiers](#fichiers)

## En une minute (pour un non-technicien)

- **L'engagement** : sur 1 000 demandes faites à l'application, au moins 999 doivent aboutir. On mesure cela sur les 30 derniers jours.
- **Le budget d'erreur**, c'est la marge qu'on s'autorise : 1 échec sur 1 000. Ramené au temps, c'est l'équivalent de **43 minutes de panne complète par mois**.
- Ce budget se **dépense** : une panne, une mise en production ratée ou un bug en consomment une partie. Tant qu'il en reste, l'équipe peut prendre des risques (nouvelles versions, maintenance). Quand il est épuisé, la priorité passe à la fiabilité, avant les nouveautés.
- Le **burn rate** est la vitesse de dépense. À 1, le budget dure exactement le mois. À 14,4, il serait vide en 2 jours. C'est ce seuil qui déclenche l'alerte.

L'idée centrale : viser 100 % est impossible et coûte très cher. On décide plutôt d'un niveau « assez bon » pour les utilisateurs, et on gère l'écart comme un budget.

## Vocabulaire

| Terme | Définition | Pour demo-flask |
| --- | --- | --- |
| **SLI** (indicateur) | Une mesure du service vu par l'utilisateur, exprimée en ratio | Part des appels réussis : requêtes HTTP sans erreur serveur (5xx) et sondes Blackbox réussies |
| **SLO** (objectif) | La valeur cible du SLI, sur une période | 99,9 % sur 30 jours glissants |
| **Budget d'erreur** | 1 − SLO : la part d'échecs tolérée | 0,1 %, soit 43,2 min sur 30 jours (0,001 × 43 200 min) |
| **Burn rate** | Taux d'erreurs observé ÷ taux autorisé | 1 = rythme normal ; 14,4 = 2 % du budget mensuel en 1 h |

Pourquoi les **5xx seulement** : une erreur 5xx est la faute du service. Un 404 ou un 400 vient d'une demande incorrecte du client et ne compte pas contre l'engagement.

## Le SLO de demo-flask

**Sources** : le SLI regarde le service de deux côtés, et additionne les deux.

- **Côté serveur** : le compteur `http_server_duration_milliseconds_count`. L'instrumentation OpenTelemetry de Flask le produit pour chaque requête, avec son code HTTP (`http_status_code`). Le compteur passe par otel-collector, puis Prometheus le lit ([flux d'observabilité](architecture.md#flux-dobservabilité)). Une requête compte comme réussie si son code n'est pas 5xx.
- **Côté client** : la sonde Blackbox `http://demo-flask:5000/health` (`probe_success`, une toutes les 15 s). Chaque sonde compte comme un appel, réussi ou non.

Pourquoi les sondes : un serveur ne peut compter que les requêtes qu'il reçoit. Si demo-flask est arrêté ou figé, il ne sert plus rien et n'enregistre donc aucune erreur. Ses compteurs disparaissent, et un SLI purement serveur resterait à 100 % pendant toute la panne. Les sondes, elles, échouent, et le SLI chute. En temps normal, elles ne pèsent qu'environ 4 appels par minute, face à 25 à 30 requêtes de trafic : leur effet est faible.

**Trafic** : le générateur interne de demo-flask appelle l'API toutes les 2 s. 80 % des appels vont sur `/`, 20 % sur `/slow`, et **0,05 %** sur `/error` (variable `TRAFFIC_ERROR_RATE` dans [terraform/app-demo-flask.tf](../terraform/app-demo-flask.tf)). Ce bruit de fond fait tourner le service autour de 99,95 % : il tient le SLO tout en consommant un peu de budget, comme un vrai service. Les sondes de Blackbox et d'Uptime Kuma sur `/health` comptent aussi.

**Fenêtre de 30 jours** : la rétention de Prometheus est de 100 jours : elle couvre toute la fenêtre, plus les 90 jours d'[historique simulé](sre-dashboard.md#historique-simulé). Sur une VM neuve, la fenêtre ne contient que les données depuis la création : le SLI sur 30 jours porte alors sur cette période plus courte. Juste après un test de panne, il peut donc passer sous 99,9 % alors que le budget reste largement positif. Une panne de 5 minutes pèse lourd sur 2 heures d'historique, et peu sur un mois. Le budget en minutes, lui, ne dépend pas de la durée d'historique (voir [plus bas](#les-requêtes-promql)).

## Les requêtes PromQL

Elles sont précalculées par des **règles d'enregistrement** dans [apps/prometheus/rules/slo-demo-flask.yml](../apps/prometheus/rules/slo-demo-flask.yml). Le tableau de bord et l'alerte utilisent ces noms courts.

**SLI sur une fenêtre** (ici 1 h ; mêmes règles en 5 min et 30 j) :

```promql
# slo:demo_flask_sli:ratio_rate1h
(
    (sum(increase(http_server_duration_milliseconds_count{exported_job="demo-flask", http_status_code!~"5.."}[1h])) or vector(0))
  + (sum(sum_over_time(probe_success{job="blackbox-http", instance="http://demo-flask:5000/health"}[1h])) or vector(0))
) / (
    (sum(increase(http_server_duration_milliseconds_count{exported_job="demo-flask"}[1h])) or vector(0))
  + (sum(count_over_time(probe_success{job="blackbox-http", instance="http://demo-flask:5000/health"}[1h])) or vector(0))
)
```

En haut : les requêtes réussies, plus les sondes réussies (`sum_over_time` d'une série qui vaut 1 ou 0). En bas : toutes les requêtes, plus toutes les sondes (`count_over_time`). `increase` donne un nombre de requêtes, et pas un débit comme `rate`, pour pouvoir l'additionner aux sondes. `or vector(0)` remplace par zéro une partie absente : quand demo-flask est arrêté, ses compteurs disparaissent et le SLI ne repose plus que sur les sondes, toutes en échec.

**Burn rate sur 1 h** : la part d'erreurs observée, divisée par la part autorisée.

```promql
# slo:demo_flask_burn_rate:1h
(1 - slo:demo_flask_sli:ratio_rate1h) / (1 - scalar(slo:demo_flask:objectif))
```

Sans les règles d'enregistrement, la même requête en une ligne :

```promql
(1 - (sum(rate(http_server_duration_milliseconds_count{exported_job="demo-flask", http_status_code!~"5.."}[1h]))
      / sum(rate(http_server_duration_milliseconds_count{exported_job="demo-flask"}[1h])))) / 0.001
```

**Budget en minutes** : on compte les minutes de panne totale équivalentes. Chaque minute des 30 derniers jours coûte sa part de requêtes en échec : une minute à 100 % d'échecs coûte 1 minute de budget, une minute à 2 % en coûte 0,02.

```promql
# slo:demo_flask_budget_total:minutes : 0,001 × 43 200 min = 43,2 min
(1 - slo:demo_flask:objectif) * 43200

# slo:demo_flask_budget_consomme:minutes
# somme, minute par minute sur 30 jours, de la part de requêtes en échec
# (« >= 0 » écarte les minutes sans aucune requête, où le SLI vaut NaN)
sum_over_time(((1 - slo:demo_flask_sli:ratio_rate5m) >= 0)[30d:1m]) or vector(0)

# slo:demo_flask_budget_restant:minutes
slo:demo_flask_budget_total:minutes - slo:demo_flask_budget_consomme:minutes
```

Exemple : une panne totale de 3 minutes coûte 3 minutes, et il reste 43,2 − 3 = **40,2 minutes**. Le bruit de fond de 0,05 % d'erreurs coûte environ 0,7 minute par jour : sans incident, le service finit le mois avec la moitié de son budget. Une valeur négative signifie que le SLO n'est plus tenu sur la période.

`[30d:1m]` est une sous-requête : elle évalue le SLI sur 5 min toutes les minutes, sur 30 jours. Comme chaque minute en échec pèse 1/5 dans cinq moyennes successives, la somme retrouve bien sa durée. Ce calcul ne porte que sur les données réellement présentes : il reste juste quand l'historique fait moins de 30 jours, par exemple sur une VM neuve. Ce n'est pas le cas de formules à base de `rate(…[30d])` ou de `(SLI 30 j − objectif) × 43 200` : elles supposent 30 jours de données complets et, avec quelques heures d'historique, affichent des milliers de minutes négatives pour un seul incident.

L'objectif lui-même est une règle (`slo:demo_flask:objectif = 0.999`). C'est la seule valeur à changer pour viser un autre SLO.

## L'alerte à deux fenêtres

```yaml
- alert: SLOBudgetBrule
  expr: slo:demo_flask_burn_rate:1h > 14.4 and slo:demo_flask_burn_rate:5m > 14.4
  for: 1m
  labels:
    severity: critical
```

- **14,4** : à ce rythme, on dépense 2 % du budget mensuel en une heure (14,4 × 1 h ÷ 720 h = 2 %). Le budget serait épuisé en un peu plus de 2 jours : il faut agir tout de suite.
- **Fenêtre de 1 h** : la consommation est forte et dure. Un pic isolé de quelques secondes ne déclenche rien.
- **Fenêtre de 5 min** : la consommation est encore en cours. Sans elle, l'alerte resterait active près d'une heure après la réparation, le temps que la moyenne sur 1 h redescende.
- **Le chemin** : la règle vit dans **Prometheus**, qui l'évalue toutes les 30 s. **Alertmanager** reçoit l'alerte et l'envoie par mail à `dsi@pilat.local`, visible dans **Mailpit** (<http://srv-pilat.mshome.net:8025>). La consigne parle de « règle Alertmanager » : en pratique, Alertmanager ne fait qu'acheminer et regrouper ([configuration](../apps/README.md#alertmanager-port-9093)).

Cette méthode est celle du chapitre « Alerting on SLOs » du *SRE Workbook* de Google (multiwindow, multi-burn-rate).

## Le tableau de bord

Grafana, dossier **SRE Pilat**, tableau **SLO demo-flask** : <http://srv-pilat.mshome.net:3000/d/sre-slo-demo-flask>

| Panneau | Ce qu'il montre | Couleurs |
| --- | --- | --- |
| SLO cible | L'engagement : 99,9 % | — |
| SLI actuel (30 jours) | Le taux de succès réel sur la fenêtre du SLO | Vert si ≥ 99,9 %, rouge sinon |
| Burn rate (1 h) | La vitesse de dépense du budget sur l'heure écoulée | Vert < 1, orange ≥ 1, rouge ≥ 14,4 |
| Budget d'erreur restant | Les minutes de panne encore permises sur 30 jours | Vert > 10,8 min (25 %), orange, rouge < 0 |
| SLI face à l'objectif | Le SLI sur 5 min, 1 h et 30 j, avec la ligne de l'objectif | — |
| Burn rate | Le burn rate sur 5 min et 1 h, avec la zone d'alerte au-dessus de 14,4 | — |
| Budget d'erreur restant | Son évolution : chaque incident y laisse une marche | — |
| Comment lire ce tableau de bord | Le résumé pour un non-technicien | — |

Le dossier SRE Pilat vient d'un second fournisseur de tableaux de bord dans Grafana ([configuration](../apps/README.md#grafana-port-3000)).

## Vérifier : casser l'application volontairement

Depuis la VM (`vagrant ssh`) :

1. Ouvrez le tableau de bord **SLO demo-flask**, puis Mailpit dans un autre onglet.
2. Lancez la panne :

   ```bash
   charge panne api
   ```

   Le scénario active le **mode panne** de demo-flask (`POST /chaos`). Pendant 5 minutes, toutes les requêtes que demo-flask reçoit échouent en 503 : son trafic interne, mais aussi les sondes de Blackbox et d'Uptime Kuma. Le volume de trafic ne change pas : c'est une vraie panne, pas une surcharge. Le terminal affiche l'état de `/health` toutes les 15 s, et la panne s'arrête à la fin, ou sur Ctrl+C.

3. Observez. Voici les délais mesurés sur SRV-PILAT avec `charge panne api` (panne totale de 5 min) :

   | Après le début | Ce qui se passe |
   | --- | --- |
   | 0 à 2 min | Rien encore : demo-flask exporte ses métriques toutes les 60 s, et Prometheus a besoin de deux points pour voir une hausse |
   | 2 min | Le SLI sur 5 min chute, le burn rate dépasse 14,4 sur 5 min et sur 1 h : l'alerte passe en attente (*pending*) dans Prometheus (<http://srv-pilat.mshome.net:9090/alerts>) |
   | 3 min 30 | Après `for: 1m`, l'alerte passe en *firing* |
   | 3 min 40 | Le mail « [FIRING:1] SLOBudgetBrule » arrive dans Mailpit (après les 30 s de `group_wait` d'Alertmanager) |
   | 4 à 5 min | Le SLI sur 5 min tombe sous 10 %, le burn rate atteint environ 1 000 |
   | Fin de la panne + 6 min | Le burn rate sur 5 min retombe à 0 : l'alerte se résout, alors que le burn rate sur 1 h reste élevé (c'est le rôle de la fenêtre courte) |
   | + 2 à 5 min | Mailpit reçoit le mail « [RESOLVED] », au `group_interval` suivant d'Alertmanager (mesuré : 2 min 40) |

   Résultat : **5,07 minutes de budget consommées** sur 43,2, soit **38,1 minutes restantes** (88 %).

4. Le budget consommé ne revient pas : il ne se « rembourse » qu'en sortant de la fenêtre de 30 jours. Ce coût réel d'un incident est tout l'intérêt du budget.

Le temps de réaction (environ 4 minutes de la panne au mail) additionne quatre délais : l'export OpenTelemetry (60 s), la collecte par Prometheus (15 s), l'évaluation des règles (30 s) et `for: 1m`. Pour une alerte plus rapide, il faudrait raccourcir l'export, en ajoutant `OTEL_METRIC_EXPORT_INTERVAL` (en millisecondes, 60 000 par défaut) au [Dockerfile de demo-flask](../apps/demo-flask/Dockerfile).

**Faire varier la panne** : `DUREE` (en minutes) et `TAUX` (part des requêtes en échec) se passent avec `-e`.

| Commande | Burn rate attendu | Effet |
| --- | --- | --- |
| `charge panne api` | environ 1 000 | Panne totale de 5 min : alerte, et environ 5 min de budget consommées |
| `charge panne api -e DUREE=10 -e TAUX=0.02` | environ 20 | Panne partielle : au-dessus de 14,4, l'alerte part |
| `charge panne api -e DUREE=10 -e TAUX=0.01` | environ 10 | Sous le seuil : le budget fond, mais sans alerte rapide |

Le burn rate vaut environ `TAUX × 1 000` (taux d'échec ÷ 0,1 %). Le dernier cas montre pourquoi le *SRE Workbook* ajoute une alerte plus lente pour ces dégradations modérées (voir [Modifier le SLO](#modifier-le-slo)).

Le mode panne se pilote aussi directement : `curl http://localhost:5000/chaos` donne son état, `curl -X POST "http://localhost:5000/chaos?minutes=2&taux=0.5"` le déclenche, `curl -X POST "http://localhost:5000/chaos?minutes=0"` l'arrête. Le scénario est dans [apps/k6/scenarios/panne.js](../apps/k6/scenarios/panne.js), et le [guide des tests de charge](tests-de-charge.md) détaille la commande `charge`.

Avec `TAUX=1`, `/health` échoue aussi : l'alerte `SondeHTTPEnEchec` de Prometheus et la sonde demo-flask d'Uptime Kuma se déclenchent en plus. C'est normal : l'application est réellement indisponible.

**Panne totale : arrêter le conteneur.** `docker stop demo-flask`, puis `docker start demo-flask` pour le relancer. L'application ne répond plus du tout, et ne compte donc plus rien elle-même : seules les sondes Blackbox voient la panne. Le comportement attendu :

- **Après 15 à 45 s** : le SLI sur 5 min chute dès les premières sondes en échec. Pendant les 5 minutes où otel-collector expose encore les derniers compteurs, figés, ils ne contribuent plus aucune requête : seules les sondes comptent.
- **Après 2 min** : `SondeHTTPEnEchec` passe en *firing* et le mail part.
- **Le burn rate sur 1 h monte plus lentement** que pendant une panne en 503 : le service ne reçoit plus son propre trafic, et seules les sondes (4 par minute) comptent comme échecs. Sur SRV-PILAT, en journée, il a atteint environ 14 après 8 minutes de panne. `SLOBudgetBrule` ne part donc que pour une panne totale de plus de 8 à 10 minutes ; l'alerte de sonde couvre les plus courtes.
- **Le budget** se consomme au rythme d'une minute par minute de panne, comme pour une panne en 503.

Toxiproxy ne sert pas à ce test : ses pannes sont réseau, côté client. demo-flask ne renvoie pas de 5xx, et la sonde Blackbox joint demo-flask directement, sans passer par Toxiproxy : le SLI ne bouge pas.

## Les SLO des conteneurs

demo-flask a un SLO détaillé, mesuré requête par requête. Les autres conteneurs n'ont pas de trafic à compter, mais ils doivent aussi répondre. Chacun des **20 conteneurs** a donc son propre SLO de disponibilité :

- **SLI** : la part du temps où le conteneur répond ;
- **SLO** : 99,9 % sur 30 jours glissants ;
- **Budget** : 43,2 min d'indisponibilité par conteneur et par période de 30 jours.

Le SLI utilise le meilleur signal disponible pour chaque conteneur :

| Signal | Conteneurs | Série |
| --- | --- | --- |
| Sonde HTTP Blackbox, toutes les 15 s | Les 13 applications web (demo-flask, portail, GLPI, Grafana, Loki…) | `probe_success{job="blackbox-http"}` |
| Sonde TCP Blackbox sur le port 3306 | glpi-db (MariaDB, qui ne parle pas HTTP) | `probe_success{job="blackbox-tcp"}` |
| Collecte Prometheus réussie | node-exporter, cadvisor, nginx-exporter, otel-collector, alloy, blackbox-exporter | `up` |

Les règles sont dans [apps/prometheus/rules/slo-conteneurs.yml](../apps/prometheus/rules/slo-conteneurs.yml). Toutes les séries portent un seul label, `conteneur`, le nom du conteneur Docker. Il est tiré de l'URL sondée ou du nom du job par `label_replace` :

```promql
# slo:conteneur_sli:ratio_rate1h
max by (conteneur) (label_replace(avg_over_time(probe_success{job=~"blackbox-http|blackbox-tcp"}[1h]),
  "conteneur", "$1", "instance", "(?:https?://)?([^:/]+).*"))
or max by (conteneur) (label_replace(label_replace(avg_over_time(up{job=~"node|cadvisor|nginx|otel-collector|alloy|blackbox-exporter"}[1h]),
  "conteneur", "$1", "job", "(.*)"), "conteneur", "$1-exporter", "job", "(node|nginx)"))
```

| Série | Contenu |
| --- | --- |
| `slo:conteneur_sli:ratio_rate5m`, `…1h`, `…30d` | SLI sur 5 min, 1 h et 30 jours |
| `slo:conteneur_burn_rate:5m`, `…1h` | Burn rate, même définition que pour demo-flask |
| `slo:conteneur_budget_consomme:minutes` | Minutes d'indisponibilité sur 30 jours : somme, minute par minute, de la part de sondes en échec sur 5 min |
| `slo:conteneur_budget_restant:minutes`, `…:ratio` | Budget restant, en minutes et en part des 43,2 min |

L'alerte `BudgetConteneurEpuise` (warning) se déclenche quand un conteneur a épuisé son budget depuis 5 minutes. Les pannes en cours sont déjà signalées par `CibleInjoignable` et `SondeHTTPEnEchec` : il n'y a pas d'alerte de burn rate par conteneur.

**Où le lire** :

- dans le [tableau de bord SRE](sre-dashboard.md#services-et-conteneurs), section « Services et conteneurs » ;
- dans Grafana, dossier **SRE Pilat**, tableau **SLO des conteneurs** : <http://srv-pilat.mshome.net:3000/d/sre-slo-conteneurs>. Il donne les compteurs (conteneurs suivis, injoignables, sous l'objectif), le SLO de chaque conteneur dans un tableau, une frise de disponibilité, puis le budget, le burn rate, le CPU et la mémoire de chaque conteneur.

**Le vérifier** : dans la VM, `docker stop loki`, attendez 2 minutes, puis `docker start loki`. Loki passe en tête du tableau, en rouge, son burn rate sur 5 min dépasse 100, et son budget perd environ une minute par minute d'arrêt.

**Limites** :

- Une sonde voit le conteneur depuis le réseau, pas la qualité de ses réponses : un conteneur qui répond 200 avec des données fausses reste « disponible ».
- Pour les six collecteurs, le SLI dépend aussi de Prometheus : quand Prometheus est arrêté, rien n'est mesuré, et ces minutes ne comptent ni pour ni contre.
- L'[historique simulé](sre-dashboard.md#historique-simulé) ne contient que les sondes HTTP : glpi-db et les six collecteurs n'ont d'historique que depuis la mise en place de ce SLO.

## Modifier le SLO

| Changement | Où |
| --- | --- |
| Objectif (ex. 99,5 %) | `slo:demo_flask:objectif` dans [slo-demo-flask.yml](../apps/prometheus/rules/slo-demo-flask.yml) ; adapter aussi le seuil vert du panneau « SLI actuel » |
| Seuils d'alerte | Règle `SLOBudgetBrule` (14,4 sur 1 h et 5 min). Le *SRE Workbook* ajoute souvent une alerte plus lente : burn rate > 6 sur 6 h et 30 min |
| Bruit de fond d'erreurs | `TRAFFIC_ERROR_RATE` dans [terraform/app-demo-flask.tf](../terraform/app-demo-flask.tf) (0,0005 = 0,05 %) |
| Objectif des conteneurs | `slo:conteneurs:objectif` dans [slo-conteneurs.yml](../apps/prometheus/rules/slo-conteneurs.yml) ; le tableau de bord SRE utilise `SLO_TARGET` d'[app.js](../apps/sre-dashboard/static/app.js), commun aux deux SLO |
| Ajouter un conteneur au SLO | Son URL dans le job `blackbox-http` (ou `blackbox-tcp`) de [prometheus.yml](../apps/prometheus/prometheus.yml) : il apparaît tout seul. Son nom lisible va dans la table `NOMS` d'`app.js` |
| Fenêtre de 30 jours | Règles `ratio_rate30d` et budget (`[30d]`, 43 200 = minutes en 30 jours), rétention `--storage.tsdb.retention.time` dans [app-prometheus.tf](../terraform/app-prometheus.tf) |

Puis redéployez ([méthode](architecture.md#modifier-une-application)). Prometheus et Grafana sont recréés avec leur nouvelle configuration, sans perdre leurs données.

## Fichiers

| Fichier | Rôle |
| --- | --- |
| [apps/prometheus/rules/slo-demo-flask.yml](../apps/prometheus/rules/slo-demo-flask.yml) | Objectif, SLI, burn rate, budget, alerte |
| [apps/prometheus/rules/slo-conteneurs.yml](../apps/prometheus/rules/slo-conteneurs.yml) | SLO de disponibilité de chaque conteneur |
| [apps/grafana/dashboards/sre-pilat/slo-demo-flask.json](../apps/grafana/dashboards/sre-pilat/slo-demo-flask.json) | Tableau de bord « SLO demo-flask » |
| [apps/grafana/dashboards/sre-pilat/slo-conteneurs.json](../apps/grafana/dashboards/sre-pilat/slo-conteneurs.json) | Tableau de bord « SLO des conteneurs » |
| [apps/grafana/provisioning/dashboards/dashboards.yaml](../apps/grafana/provisioning/dashboards/dashboards.yaml) | Dossiers SRV-PILAT et SRE Pilat |
| [apps/demo-flask/app.py](../apps/demo-flask/app.py) | Générateur de trafic (`TRAFFIC_ERROR_RATE`) et mode panne (`/chaos`) |
| [apps/k6/scenarios/panne.js](../apps/k6/scenarios/panne.js) | Scénario qui active le mode panne : `charge panne api` |
| [terraform/app-prometheus.tf](../terraform/app-prometheus.tf) | Rétention de 100 jours |

---

[Accueil](../README.md) · [Installation](installation.md) · [Architecture](architecture.md) · [Configuration des apps](../apps/README.md) · [Terraform](../terraform/README.md) · [Tests de charge](tests-de-charge.md) · **SLO**
