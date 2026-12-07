[Accueil](../README.md) · [Installation](installation.md) · [Architecture](architecture.md) · [Configuration des apps](../apps/README.md) · [Terraform](../terraform/README.md) · [Tests de charge](tests-de-charge.md) · [SLO](slo.md) · **Tableau de bord SRE**

# SRV-PILAT — Tableau de bord SRE

Le tableau de bord SRE est l'interface maison de SRV-PILAT. Sur une seule page, il répond à trois questions : **le service tient-il ses engagements, qu'est-ce qui se passe en ce moment, et faut-il agir**. Il complète Grafana : Grafana sert à creuser, ce tableau sert à savoir d'un coup d'œil.

Adresse : <http://srv-pilat.mshome.net:8090>. Il est aussi dans le portail, catégorie Supervision. Aucun compte n'est demandé : la page est en **lecture seule**.

## Sommaire

- [Ce qu'affiche la page](#ce-quaffiche-la-page)
- [Lire chaque section](#lire-chaque-section)
- [Fonctionnement](#fonctionnement)
- [Déploiement et supervision](#déploiement-et-supervision)
- [Modifier le tableau de bord](#modifier-le-tableau-de-bord)
- [Historique simulé](#historique-simulé)
- [Dépannage](#dépannage)

## Ce qu'affiche la page

| Zone | Question à laquelle elle répond | Source |
| --- | --- | --- |
| Bandeau du haut | Tout va-t-il bien, là, maintenant ? | Alertes, sondes, burn rate, mode panne |
| Engagement de service | Le SLO de demo-flask est-il tenu ? Combien de marge reste-t-il ? | Règles SLO de Prometheus ([SLO](slo.md)) |
| Signaux clés | Comment se porte demo-flask : trafic, erreurs, latence, saturation ? | Métriques OpenTelemetry et cAdvisor |
| Services et conteneurs | Les 20 conteneurs répondent-ils ? Lequel a le plus entamé son budget ? | SLO des conteneurs ([SLO](slo.md#les-slo-des-conteneurs)), sondes Blackbox, cAdvisor |
| Infrastructure | La VM a-t-elle de la marge ? Qui consomme le CPU ? | node-exporter, cAdvisor |
| Alertes | Qu'est-ce qui est en cours, et quand les alertes se sont-elles déclenchées ? | Alertmanager, série `ALERTS` |

En haut de page, le sélecteur **1 h / 6 h / 24 h / 7 jours** règle la période de tous les graphiques. Les chiffres du SLO restent sur leurs propres fenêtres (30 jours, 1 h, 5 min). La page se met à jour toute seule toutes les 30 secondes. En haut à droite, des liens mènent au portail, à Grafana et au site.

La page reprend la charte graphique du site de Pilat Industries et du portail : fond crème, cartes blanches à bord beige, titres à empattement et accent cuivre. Les courbes utilisent toujours les mêmes couleurs, dans cet ordre : cuivre, bleu, framboise. Ces trois teintes ont été vérifiées pour rester distinctes, y compris pour les daltoniens. Les états (vert, jaune, orange, rouge) sont réservés aux statuts et toujours accompagnés d'une icône et d'un libellé.

Chaque graphique a un lien **Tableau** qui affiche ses valeurs en clair. Au survol, une ligne verticale montre la valeur de chaque série à l'instant pointé.

## Lire chaque section

### Bandeau d'état

La pastille en haut résume l'état général, du plus grave au moins grave :

| Pastille | Quand |
| --- | --- |
| ✕ Incident (rouge) | Une sonde est en échec, ou une alerte `critical` est active |
| ! Avertissement (jaune) | Budget épuisé, alerte non critique active, ou burn rate au-dessus de 1 **à la fois** sur 1 h et sur 5 min (même logique que l'alerte `SLOBudgetBrule`) |
| ! Test de panne en cours (orange) | Le mode panne de demo-flask est actif et rien d'autre ne va mal |
| ✓ Opérationnel (vert) | Rien de tout cela |

Un bandeau orange apparaît sous les boutons de période quand un test perturbe volontairement l'infrastructure. Il indique le taux et la fin du mode panne de demo-flask (`charge panne api`), ainsi que les toxiques actifs sur Toxiproxy ([tests de charge](tests-de-charge.md)). Ainsi, personne ne confond un test avec un vrai incident.

### Engagement de service

- **Budget d'erreur restant** : le chiffre principal de la page. C'est le nombre de minutes de panne encore permises sur 30 jours glissants, sur un total de 43,2. La jauge et la phrase dessous donnent la part restante, puis une projection :
  - pendant un incident, le temps avant épuisement au rythme de la dernière heure ;
  - après un incident terminé (burn rate 5 min revenu sous 1), « la consommation est revenue à la normale » ;
  - sinon, « il tient sur 30 jours ».
- **SLI sur 30 jours** : la part des appels réussis, c'est-à-dire des requêtes sans erreur 5xx et des sondes Blackbox réussies. Les sondes rendent visibles les pannes totales ([explication](slo.md#le-slo-de-demo-flask)). Vert au-dessus de 99,9 %, rouge en dessous. Sur une VM récente, il ne porte que sur l'historique existant : juste après un test de panne, il peut être rouge alors que le budget reste large ([explication](slo.md#le-slo-de-demo-flask)).
- **Burn rate sur 1 h et sur 5 min** : la vitesse de consommation du budget. 1 = le budget dure exactement 30 jours. Les seuils :
  - vert jusqu'à 1 ;
  - jaune au-dessus de 1 ;
  - rouge au-dessus de 14,4, le seuil de l'alerte.
- **Alertes actives** : leur nombre, toutes sévérités confondues.
- **Graphique « Budget d'erreur restant »** : chaque incident y laisse une marche vers le bas. Plus la marche est haute, plus l'incident a coûté.
- **Graphique « Burn rate »** : les fenêtres 5 min et 1 h, avec la ligne de seuil × 14,4. Lors d'un incident, la courbe 5 min monte vite et retombe vite. La courbe 1 h, plus lente, confirme que l'incident dure.

### Signaux clés de demo-flask

Les quatre « golden signals » du SRE, sur la période choisie :

| Graphique | Mesure | À surveiller |
| --- | --- | --- |
| Trafic | Requêtes par seconde | Une chute brutale : plus personne n'arrive jusqu'au service |
| Erreurs | Part des réponses 5xx, avec la ligne du budget (0,1 %) | Toute bosse au-dessus de la ligne consomme du budget plus vite que prévu |
| Latence p95 | 95ᵉ centile de durée par route (`/`, `/health`, `/slow`) | Une route qui monte seule : problème dans son code ; toutes ensemble : saturation |
| Saturation | CPU du conteneur demo-flask, en % d'un cœur | Une hausse qui suit le trafic est normale ; une hausse sans trafic ne l'est pas |

`/slow` attend volontairement 1 à 3 s : sa latence p95 haute est normale. Les couleurs suivent la route et ne changent jamais d'une actualisation à l'autre.

### Services et conteneurs

Chacun des 20 conteneurs de SRV-PILAT a son SLO de disponibilité : 99,9 % sur 30 jours, soit 43,2 min de budget ([détail](slo.md#les-slo-des-conteneurs)). Au-dessus du tableau, trois repères : le nombre de conteneurs joignables, le nombre sous l'objectif, et le conteneur au budget le plus entamé. Le lien « détail dans Grafana » ouvre le tableau « SLO des conteneurs ».

Une ligne par conteneur, triées par priorité : les conteneurs injoignables d'abord, puis ceux qui ont le moins de budget, puis l'ordre alphabétique.

| Colonne | Contenu |
| --- | --- |
| Conteneur | État actuel, nom lisible, puis nom Docker, catégorie du portail et source de la mesure (sonde HTTP, sonde TCP ou collecte Prometheus) |
| Dispo. période | Disponibilité sur la période choisie |
| SLI 30 j | Disponibilité sur 30 jours, en rouge sous 99,9 % |
| Budget | Minutes restantes sur 43,2, avec une petite jauge |
| Burn 1 h | Vitesse de consommation du budget sur la dernière heure, en rouge à partir de 14,4 |
| Latence | Durée moyenne de la sonde (rien pour les collecteurs) |
| CPU, Mémoire | Consommation actuelle du conteneur (cAdvisor) |
| Historique | Une frise de 48 cases. Chaque case couvre 1/48 de la période et se colore selon la disponibilité : verte à partir de 99,9 %, jaune à partir de 90 %, rouge en dessous, vide sans données. Survolez une case pour voir son heure et sa disponibilité |

Sur un écran étroit, les colonnes Dispo. période et Latence disparaissent d'abord, puis Burn 1 h, CPU et Mémoire.

### Infrastructure

- **CPU, mémoire, disque** de la VM, avec une jauge. Elle est jaune à partir de 80 % et rouge à partir de 90 %.
- **CPU et mémoire de la VM** sur la période.
- **Conteneurs les plus gourmands en CPU** : les 8 premiers, en moyenne sur la période.

### Alertes

- **Alertes actives** : celles qu'Alertmanager tient en ce moment, les critiques en premier, avec leur résumé et leur durée.
- **Alertes déclenchées dans le temps** : le nombre d'alertes à l'état `firing` (série `ALERTS` de Prometheus). C'est l'historique des incidents sur la période.

## Fonctionnement

```
Navigateur ──► sre-dashboard:8090 ──┬──► prometheus:9090    /api/v1/query, /api/v1/query_range
               (server.py)          ├──► alertmanager:9093  /api/v2/alerts
                                    ├──► demo-flask:5000    /chaos   (état du mode panne)
                                    └──► toxiproxy:8474     /proxies (toxiques actifs)
```

Le conteneur fait tourner un petit serveur Python, sans dépendance, qui fait deux choses :

1. Il sert la page : `static/index.html`, `style.css` et `app.js`, en JavaScript pur, sans framework ni bibliothèque de graphiques. Les graphiques sont dessinés en SVG.
2. Il relaie vers les autres outils les seules requêtes dont la page a besoin. Le navigateur ne parle qu'au tableau de bord, ce qui évite d'ouvrir les autres API au navigateur (CORS). Le relais n'accepte que des **GET** : la page ne peut ni créer de silence, ni modifier un proxy, ni lancer une panne.

| Chemin public | Cible |
| --- | --- |
| `/api/prom/query`, `/api/prom/query_range` | Prometheus (la requête PromQL est transmise telle quelle) |
| `/api/alerts` | Alertmanager, alertes actives, non silencées |
| `/api/chaos` | État du mode panne de demo-flask |
| `/api/toxiproxy` | Liste des proxys et de leurs toxiques |
| `/healthz` | Santé du tableau de bord lui-même |

Si une source ne répond pas, seule la carte concernée affiche une erreur ; le reste de la page continue de fonctionner.

## Déploiement et supervision

Le tableau de bord se déploie comme les autres outils, par le module `service` de Terraform ([`terraform/app-sre-dashboard.tf`](../terraform/app-sre-dashboard.tf)) :

- image `python:3.12-alpine`, sans construction : le dossier [`apps/sre-dashboard/`](../apps/sre-dashboard/) est monté en lecture seule dans `/app` ;
- port 8090, catégorie Supervision du portail ;
- healthcheck Docker sur `/healthz` ;
- démarre après Prometheus et Alertmanager.

Il est lui-même supervisé :

- par Blackbox (`http://sre-dashboard:8090/healthz` dans [`apps/prometheus/prometheus.yml`](../apps/prometheus/prometheus.yml)), donc par l'alerte `SondeHTTPEnEchec` ;
- par la sonde « Tableau de bord SRE » d'Uptime Kuma, groupe Supervision.

## Modifier le tableau de bord

| Fichier | Contenu |
| --- | --- |
| [`apps/sre-dashboard/server.py`](../apps/sre-dashboard/server.py) | Serveur et relais : adresses des sources (variables `PROMETHEUS_URL`, `ALERTMANAGER_URL`, `DEMO_FLASK_URL`, `TOXIPROXY_URL`), table `ROUTES` |
| [`apps/sre-dashboard/static/index.html`](../apps/sre-dashboard/static/index.html) | Structure de la page : sections, tuiles, emplacements des graphiques |
| [`apps/sre-dashboard/static/style.css`](../apps/sre-dashboard/static/style.css) | Charte Pilat (variables CSS : papier, cuivre, couleurs des séries et des états), mise en page |
| [`apps/sre-dashboard/static/app.js`](../apps/sre-dashboard/static/app.js) | Requêtes PromQL, calculs, graphiques, actualisation |

Recettes courantes, toutes dans `app.js` :

- **Changer une requête** : chaque section a sa fonction `load…` (`loadSlo`, `loadGolden`, `loadAvailability`, `loadInfra`, `loadAlerts`) ; les requêtes PromQL y sont en clair.
- **Ajouter un graphique** : ajoutez une carte `<article class="card chart" id="chart-x">` dans `index.html`, puis appelez `lineChart($('#chart-x'), { title, sub, series: [{ name, color: '--series-1', points }], fmt })` dans la fonction `load…` qui convient. Au-delà de trois séries, regroupez le reste ou faites un second graphique.
- **Nommer un conteneur** : la table `NOMS` associe chaque nom de conteneur Docker à un nom lisible.
- **Changer l'objectif** : `SLO_TARGET` (affichage) doit suivre `slo:demo_flask:objectif` dans [`slo-demo-flask.yml`](../apps/prometheus/rules/slo-demo-flask.yml) et `slo:conteneurs:objectif` dans [`slo-conteneurs.yml`](../apps/prometheus/rules/slo-conteneurs.yml).
- **Seuils de couleur** : `BURN_ALERT` (14,4) et la fonction `burnLevel` pour le burn rate, `level` dans `loadInfra` pour les jauges (80 % et 90 %).

Les fichiers sont montés : après une modification, redéployez (voir [Exploitation](architecture.md#exploitation)), puis rechargez la page. Seule une modification de `server.py` demande de redémarrer le conteneur : `docker restart sre-dashboard` dans la VM.

## Historique simulé

Pour que les graphiques aient du recul dès l'installation, Prometheus contient **90 jours d'historique simulé**. Ces données sont fausses mais réalistes : journées de bureau et nuits calmes, week-ends, croissance du trafic, déploiements, bruit de fond d'erreurs (0,05 % des appels, comme le générateur réel), et une série d'incidents datés. Les données réelles prennent le relais à la fin de l'historique : le budget, les alertes et les courbes se raccordent sans rupture.

Ce qui est simulé : les séries utilisées par ce tableau de bord et par le tableau « SLO demo-flask » de Grafana.

| Série | Contenu |
| --- | --- |
| `http_server_duration_milliseconds_*` | Trafic, codes HTTP et latence de demo-flask, par route et par processus (un identifiant par déploiement) |
| `slo:demo_flask_*` | Séries du SLO, calculées avec les mêmes formules que les règles d'enregistrement |
| `probe_success`, `probe_duration_seconds` | Sondes Blackbox |
| `node_cpu_seconds_total`, `node_memory_*`, `node_filesystem_*` | CPU, mémoire et disque de la VM |
| `container_cpu_usage_seconds_total` | CPU des conteneurs |
| `ALERTS` | Alertes déclenchées, avec les mêmes conditions et durées `for` que les règles |

Les autres tableaux de Grafana (nginx, réseau, traces, k6) n'ont que des données réelles. Dans la section Services et conteneurs, glpi-db (sonde TCP) et les six collecteurs (`up`) n'ont pas d'historique simulé : leurs frises sont vides avant la mise en place du SLO des conteneurs, et leur SLI sur 30 jours ne porte que sur les données réelles. Les logs (Loki), les traces (Tempo) et l'historique d'Uptime Kuma ne sont pas concernés.

### Le scénario

Dates relatives à la génération : le jour J est celui du lancement du script.

| Quand | Durée | Incident | Ce qu'on voit |
| --- | --- | --- | --- |
| J−86, 10:20 | 14 min | Déploiement v1.4 raté, retour arrière | 503 sur 100 % des requêtes, `SLOBudgetBrule`, sonde demo-flask en échec |
| J−79, 02:40 | 45 min | Sauvegarde nocturne de la base GLPI | CPU de la VM à 92 %, `CPUElevee`, latences ×3 |
| J−71, 14:05 | 27 min | Mise à jour de GLPI | Sonde GLPI en échec |
| J−65 à J−63 | 2 jours | Fuite mémoire de demo-flask | Mémoire qui grimpe, `MemoireFaible`, 8 % d'erreurs avant redémarrage |
| J−54, 16:30 | 30 min | Test de charge k6 | Trafic ×6, latence ×4, CPU à 70 % |
| J−47, 01:15 | 9 h | Logs en boucle | Disque rempli jusqu'à 87 %, `DisquePresquePlein`, puis nettoyage |
| J−33, 11:15 | 5 min | Hôte Docker figé | Toutes les sondes en échec, 503 sur 100 % des requêtes |
| J−24, 15:50 | 5 h | Régression de latence (v1.7) | `/slow` ×2,2, 0,8 % d'erreurs, corrigé par un redéploiement |
| J−12, 08:55 | 16 min | Base de sessions saturée | 503 sur un quart des requêtes, `SLOBudgetBrule` |
| J−5, 13:30 | 9 min | Site Pilat lent | Sonde du site à 1,6 s, `SiteLent` |
| J−2, 22:10 | 4 min | Redémarrage de Loki | Sonde Loki en échec |

S'y ajoutent trois déploiements de routine (J−75, J−40 et J−17, à 11:00). À la fin de l'historique, il reste **22,8 min de budget sur 43,2** et le SLI sur 30 jours est de **99,94 %**. Le SLO est tenu, mais l'incident de J−33 vient tout juste de sortir de la fenêtre glissante : sur 7 jours, le graphique du budget montre une marche vers le haut.

### Régénérer l'historique

Le script **supprime définitivement toutes les métriques de Prometheus** avant d'importer la simulation. Il faut donc le relancer seulement sur une VM neuve, ou pour repartir d'un historique propre. Dans la VM :

```bash
sudo bash /opt/pilat/apps/prometheus/historique/historique-simule.sh --oui            # 90 jours
sudo bash /opt/pilat/apps/prometheus/historique/historique-simule.sh --oui --jours 30 # plus court
```

Il dure environ 2 minutes, en cinq étapes :

1. **Capture des séries réelles** : il relève leurs labels exacts et la valeur actuelle des compteurs, pour que l'historique se raccorde au direct.
2. **Génération** : un fichier OpenMetrics par jour, environ 100 Mo chacun, dans `/var/tmp/pilat-historique`.
3. **Conversion en blocs Prometheus** : `promtool tsdb create-blocks-from openmetrics`, lancé dans l'image de Prometheus.
4. **Import** : il arrête Prometheus, vide le volume `prometheus-data`, y dépose les blocs, puis redémarre Prometheus.
5. **Redémarrage de demo-flask** : ses compteurs repartent de zéro, comme après un déploiement.

Les quelques minutes entre la capture et le redémarrage n'ont aucune donnée. Le scénario se modifie dans la liste `INCIDENTS` de [`simuler.py`](../apps/prometheus/historique/simuler.py). Le résultat est reproductible : la graine du générateur aléatoire est fixe. La rétention de Prometheus est de 100 jours (`--storage.tsdb.retention.time` dans [app-prometheus.tf](../terraform/app-prometheus.tf)) : au-delà, les blocs les plus anciens sont supprimés.

## Dépannage

| Symptôme | Cause probable | Vérification |
| --- | --- | --- |
| La page ne s'ouvre pas | Conteneur arrêté | `docker ps --filter name=sre-dashboard`, `docker logs sre-dashboard` |
| Une carte affiche « Données indisponibles » | La source (Prometheus, Alertmanager…) ne répond pas | `curl -s localhost:8090/api/prom/query?query=up` dans la VM |
| Les chiffres du SLO affichent « — » | Règles SLO pas encore évaluées (VM neuve, moins de 5 min de trafic) | Requête `slo:demo_flask_budget_restant:minutes` dans Prometheus |
| Un conteneur manque dans Services et conteneurs | Pas de sonde ni de job de collecte pour lui, ou label `conteneur` mal extrait | Requête `slo:conteneur_sli:ratio_rate5m` dans Prometheus ; ajoutez sa sonde dans [`prometheus.yml`](../apps/prometheus/prometheus.yml) |
| Colonnes SLI 30 j et Budget à « — » | Règles `slo-conteneurs-30j` pas encore évaluées (toutes les 5 min) | Requête `slo:conteneur_budget_restant:minutes` dans Prometheus |
| SLI sur 30 jours rouge, budget large | Historique court après un test de panne | Normal : voir [SLO](slo.md#le-slo-de-demo-flask) |
| Le bandeau orange ne disparaît pas | Mode panne ou toxique encore actif | `curl -s localhost:5000/chaos`, `toxi list` ; `toxi reset` pour tout retirer |
