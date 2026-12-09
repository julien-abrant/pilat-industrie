[Accueil](../README.md) · [Installation](installation.md) · [Architecture](architecture.md) · [Configuration des apps](../apps/README.md) · [Terraform](../terraform/README.md) · [Tests de charge](tests-de-charge.md) · [SLO](slo.md) · **Tableau de bord SRE**

# SRV-PILAT — Tableau de bord SRE

Le tableau de bord SRE est l'interface maison de SRV-PILAT. En deux onglets, il répond à trois questions : **les services tiennent-ils leurs engagements, qu'est-ce qui se passe en ce moment, et faut-il agir**. Un troisième, **Matériel**, surveille le serveur hôte et les conteneurs et prévoit quand une ressource sera pleine ; un quatrième liste vos tickets GLPI. Il complète Grafana : Grafana sert à creuser, ce tableau sert à savoir d'un coup d'œil.

Adresse : <http://srv-pilat.mshome.net:8090>. Il est aussi dans le portail, catégorie Supervision. Aucun compte n'est demandé : la page est en **lecture seule**. Ses chiffres de SLO sont recalculés toutes les 15 s : voir [Fiabilité des chiffres](#fiabilité-des-chiffres).

## Sommaire

- [Ce qu'affiche la page](#ce-quaffiche-la-page)
- [Lire chaque section](#lire-chaque-section)
- [Fiabilité des chiffres](#fiabilité-des-chiffres)
- [Fonctionnement](#fonctionnement)
- [Déploiement et supervision](#déploiement-et-supervision)
- [Modifier le tableau de bord](#modifier-le-tableau-de-bord)
- [Historique simulé](#historique-simulé)
- [Dépannage](#dépannage)

## Ce qu'affiche la page

| Zone | Question à laquelle elle répond | Source |
| --- | --- | --- |
| Bandeau du haut | Tout va-t-il bien, là, maintenant ? | Alertes, conteneurs, budgets, mode panne |
| Engagement de service | L'infrastructure tient-elle son SLO ? Combien de marge reste-t-il ? | SLO global de l'infrastructure ([SLO](slo.md#le-slo-global-de-linfrastructure)) |
| SLO par catégorie | Quelle partie de l'infrastructure est en défaut ? Quel conteneur, et que disent ses logs ? | SLO par catégorie ([SLO](slo.md#les-slo-par-catégorie)), sondes Blackbox, cAdvisor, logs Loki |
| Infrastructure | La VM a-t-elle de la marge ? Qui consomme le CPU ? | node-exporter, cAdvisor |
| Onglet Alertes | Quelles alertes sont déclenchées ou sur le point de l'être ? Lesquelles sont silencées ? Quand se sont-elles déclenchées ? | Alertmanager, règles Prometheus (toutes les 2 s), série `ALERTS` |
| Onglet Matériel | Le serveur hôte et les conteneurs ont-ils de la marge ? Qu'est-ce qui augmente, de combien par jour, et quand ce sera plein ? | node-exporter, cAdvisor, mesure du stockage Docker ; tendances sur 24 h, 7 ou 30 jours |
| Onglet Tickets GLPI | Quels tickets m'attendent ? Lesquels sont nouveaux, urgents ou en retard ? | API REST de GLPI (toutes les 30 s) |

En haut de page, le sélecteur **1 h / 6 h / 24 h / 7 jours** règle la période de tous les graphiques. Les chiffres du SLO restent sur leurs propres fenêtres (30 jours, 1 h, 5 min). La page se met à jour toute seule toutes les 15 secondes, au rythme du calcul du SLO. À droite des boutons de période, la **fraîcheur** dit de quand datent les chiffres ([détail](#fiabilité-des-chiffres)). En haut à droite, des liens mènent au portail, à Grafana et au site.

La page reprend la charte graphique du site de Pilat Industries et du portail : fond crème, cartes blanches à bord beige, titres à empattement et accent cuivre. Les courbes utilisent toujours les mêmes couleurs, dans cet ordre : cuivre, bleu, framboise. Ces trois teintes ont été vérifiées pour rester distinctes, y compris pour les daltoniens. Les états (vert, jaune, orange, rouge) sont réservés aux statuts et toujours accompagnés d'une icône et d'un libellé.

Chaque graphique a un lien **Tableau** qui affiche ses valeurs en clair. Au survol, une ligne verticale montre la valeur de chaque série à l'instant pointé.

## Lire chaque section

### Bandeau d'état

La pastille en haut résume l'état général, du plus grave au moins grave :

| Pastille | Quand |
| --- | --- |
| ✕ Infrastructure en défaut (rouge) | Un conteneur au moins est injoignable ou trop lent (sonde de plus de 1 s), ou une alerte `critical` est active. Le libellé dit combien de chaque : « 1 injoignable et 1 trop lent » |
| ! Avertissement (jaune) | Budget de l'infrastructure épuisé, burn rate au-dessus de 1 **à la fois** sur 1 h et sur 5 min (même logique que `SLOInfraBudgetBrule`), une catégorie sous son objectif de 30 jours, ou une alerte non critique active |
| ! Test de panne en cours (orange) | Le mode panne de demo-flask est actif et rien d'autre ne va mal |
| ! Mesure du SLO en retard (jaune) ou interrompue (orange) | Le dernier calcul du SLO date de plus de 45 s, ou de plus de 2 min : les chiffres ne sont plus à jour. Passe avant tout sauf l'état rouge |
| ✓ Infrastructure opérationnelle (vert) | Les 20 conteneurs répondent en moins de 1 s et rien de tout cela |

### Engagement de service

Le SLO global de l'infrastructure ([détail](slo.md#le-slo-global-de-linfrastructure)) : tant que les 20 conteneurs ne sont pas tous UP, l'infrastructure est en défaut. UP veut dire : répond, et en moins de 1 s ([la latence](slo.md#la-latence--répondre-à-temps)) ; un conteneur qui répond trop lentement coûte du budget comme un conteneur arrêté. Objectif : 99,9 % du temps sur 30 jours, soit 43,2 min de défaut permises.

- **Budget d'erreur restant** : le chiffre principal de la page. C'est le nombre de minutes de défaut encore permises sur 30 jours glissants, sur 43,2, recalculé toutes les 15 s : pendant une panne, il baisse au rythme réel. La carte prend un liseré rouge pendant un défaut. La jauge et la phrase dessous donnent la part restante, puis :
  - pendant un défaut, qu'il coûte une minute par minute et, au rythme de la dernière heure, le temps avant épuisement ;
  - après un défaut terminé, « tous les conteneurs répondent de nouveau » ;
  - sinon, « il tient sur 30 jours » ;
  - si le calcul a moins de 30 jours d'historique, « Mesuré depuis … seulement » : le SLI « 30 jours » porte sur cette durée.
- **Conteneurs UP** : par exemple 20 / 20. En dessous de 20, la tuile passe au rouge : l'infrastructure est en défaut. Dessous, la cause : tant d'injoignables, tant de trop lents.
- **SLI sur 1 h** : la part de la dernière heure où les 20 conteneurs répondaient en moins de 1 s. Vert à partir de 99,9 %, jaune en dessous (le budget fond plus vite que prévu), rouge quand le burn rate sur 1 h dépasse 14,4. Dessous, les minutes de défaut de l'heure.
- **SLI sur 30 jours** : la part des minutes où les 20 conteneurs répondaient tous. Vert au-dessus de 99,9 %, rouge en dessous.
- **Burn rate sur 1 h et sur 5 min** : la vitesse de consommation du budget. 1 = le budget dure exactement 30 jours. Vert jusqu'à 1, jaune au-dessus, rouge au-dessus de 14,4, le seuil de l'alerte.
- **Graphique « Budget d'erreur restant »** : chaque défaut y laisse une marche vers le bas. Plus la marche est haute, plus le défaut a coûté.
- **Graphique « Burn rate »** : les fenêtres 5 min et 1 h, avec la ligne de seuil × 14,4. Chaque point est la pire valeur de son intervalle : un pic plus court que le pas du graphique (30 min sur 7 jours) reste visible.
- **Graphique « SLI sur 1 h »** : sa pire valeur sur chaque intervalle, avec la ligne d'objectif 99,9 %. L'axe se resserre près de 100 % tant que le SLI y reste.
- **Graphique « Conteneurs en défaut »** : le nombre de conteneurs qui ont manqué au moins une sonde, ou répondu en plus de 1 s, sur la période. Au-dessus de 0, l'infrastructure est en défaut ; la section suivante dit dans quelle catégorie.
- **Graphique « Latence des sondes »** : la durée de la sonde réussie la plus lente, et la médiane des sondes, avec la ligne du seuil de 1 s. Au-dessus de la ligne, un conteneur est en défaut même s'il répond. Les sondes en échec n'y figurent pas : elles attendent le délai de 5 s et sont déjà comptées injoignables. Chaque point est la pire valeur de son intervalle.

Un bandeau orange apparaît sous les boutons de période quand un test perturbe volontairement l'infrastructure. Il indique le taux et la fin du mode panne de demo-flask (`charge panne api`), ainsi que les toxiques actifs sur Toxiproxy ([tests de charge](tests-de-charge.md)). Ainsi, personne ne confond un test avec un vrai incident.

### SLO par catégorie

Le détail du SLO global, par catégorie du portail : Applications, Supervision, Collecte, Stockage, Outils IT, Tests ([détail](slo.md#les-slo-par-catégorie)). Comme l'infrastructure, une catégorie est en défaut dès qu'un seul de ses conteneurs ne répond pas, ou en plus de 1 s ; sous le nom de la catégorie, « 1 trop lent » signale un défaut dû à la latence ; chacune vise 99,9 % sur 30 jours, soit 43,2 min de budget. Les conteneurs n'ont pas de SLO propre : on voit seulement leur état et leurs logs. Le lien « détail dans Grafana » ouvre le tableau « SLO par catégorie ».

Au-dessus du tableau, deux repères : le nombre de catégories en défaut en ce moment, et le nombre sous leur objectif de 30 jours. Les catégories en défaut viennent en tête, puis l'ordre du portail.

| Colonne | Contenu |
| --- | --- |
| Catégorie | État actuel, nom, et nombre de conteneurs UP (par exemple 3 / 3) |
| Dispo. période | Disponibilité de la catégorie sur la période choisie |
| SLI 1 h | Disponibilité sur la dernière heure, en rouge sous 99,9 % |
| SLI 30 j | Disponibilité sur 30 jours, en rouge sous 99,9 % |
| Budget | Minutes restantes sur 43,2, avec une petite jauge |
| Burn 1 h | Vitesse de consommation du budget sur la dernière heure, en rouge à partir de 14,4 |
| Historique | Une frise de 48 cases. Chaque case couvre 1/48 de la période et se colore selon la disponibilité : verte à partir de 99,9 %, jaune à partir de 90 %, rouge en dessous, vide sans données. Survolez une case pour voir son heure et sa disponibilité |

**Cliquez sur une catégorie** pour l'ouvrir : ses conteneurs apparaissent dessous, les injoignables en premier. La page retient les catégories ouvertes, même après un rechargement. Une catégorie en défaut se repère à son liseré rouge.

| Colonne d'un conteneur | Contenu |
| --- | --- |
| Conteneur | État actuel, nom lisible, nom Docker et source de la mesure (sonde HTTP, sonde TCP ou collecte Prometheus). Pour un conteneur en défaut parce que lent : « trop lent », la durée de sa dernière sonde et le seuil |
| Dispo. période | Disponibilité du conteneur sur la période : part des sondes réussies en moins de 1 s |
| Latence | Durée moyenne de la sonde sur la période, en rouge au-dessus du seuil de 1 s (rien pour les collecteurs) |
| CPU, Mémoire | Consommation actuelle (cAdvisor) |
| Historique | Sa frise, sur le même principe que celle de la catégorie |
| Logs | Ouvre les logs du conteneur |

**Les logs** s'ouvrent dans une fenêtre, les plus récents en haut. Ils viennent de Loki, où Alloy collecte la sortie de chaque conteneur Docker. On y choisit la période (15 min à 7 jours), le nombre de lignes (100 à 1 000) et un texte à chercher (par exemple `ERROR` ou `503`) ; les lignes d'erreur et d'avertissement sont marquées en marge. Le lien « Ouvrir dans Grafana » ouvre le même conteneur dans le tableau « SLO par catégorie », panneau des logs. Échap ou la croix referment la fenêtre.

Sur un écran étroit, les colonnes Dispo. période et Latence disparaissent d'abord, puis SLI 1 h, SLI 30 j, Burn 1 h, CPU et Mémoire.

### Infrastructure

- **CPU, mémoire, disque** de la VM, avec une jauge. Elle est jaune à partir de 80 % et rouge à partir de 90 %.
- **CPU et mémoire de la VM** sur la période.
- **Conteneurs les plus gourmands en CPU** : les 8 premiers, en moyenne sur la période.

### Onglet Alertes

La page a quatre onglets : **Vue d'ensemble** (tout ce qui précède), **Alertes**, **[Matériel](#onglet-matériel)** et **[Tickets GLPI](#onglet-tickets-glpi)**. L'onglet Alertes s'ouvre aussi directement par <http://srv-pilat.mshome.net:8090/#alertes>. Son libellé porte le nombre d'alertes déclenchées, en rouge s'il y en a une critique, quel que soit l'onglet affiché.

Il est **interrogé toutes les 2 s**, indépendamment de l'actualisation à 15 s du reste de la page : trois petites réponses JSON, sans calcul pour Prometheus. Une alerte y apparaît :

1. **en attente**, dès la première évaluation où sa condition est vraie (15 s au plus, l'intervalle d'évaluation de Prometheus), avec une jauge et un compte à rebours jusqu'à la fin de sa durée `for` (2 min pour `SondeHTTPEnEchec`, par exemple). Aucun mail n'est encore parti ;
2. **déclenchée**, dès que Prometheus la passe à l'état `firing`. Pendant le bref instant où Prometheus l'a déclenchée mais où Alertmanager ne l'a pas encore reçue, elle est marquée « envoi à Alertmanager ».

Le mail vers Mailpit part ensuite, après le `group_wait` d'Alertmanager (30 s) : la page voit donc une alerte avant qu'elle ne soit notifiée.

| Zone | Contenu | Source |
| --- | --- | --- |
| Tuiles | Déclenchées, critiques, en attente (et la plus proche), silencées ou inhibées (et silences actifs), fraîcheur | Alertmanager, règles Prometheus |
| Déclenchées | Les critiques en premier, avec résumé, labels et durée ; silencées et inhibées en fin de liste, grisées | Alertmanager `/api/v2/alerts` |
| En attente | Condition vraie, durée `for` pas encore écoulée : temps restant, valeur mesurée | Prometheus `/api/v1/rules` |
| Silences actifs | Commentaire, critères, auteur, fin (carte masquée s'il n'y en a pas) | Alertmanager `/api/v2/silences` |
| Historique | Nombre d'alertes déclenchées sur la période, et liste des épisodes (début, durée, ou « en cours ») | Série `ALERTS` de Prometheus, à 15 s |
| Règles d'alerte | Toutes les règles chargées : requête, groupe, gravité, durée `for`, état | Prometheus `/api/v1/rules` |

La tuile **Fraîcheur** donne l'âge de la plus ancienne des réponses d'Alertmanager et de Prometheus : verte en temps normal (0 à 2 s), jaune si une source ne répond pas ou au-delà de 10 s, rouge au-delà de 30 s. Une source qui ne répond pas en 3 s est abandonnée jusqu'à l'interrogation suivante, pour ne pas bloquer les autres.

La pastille d'état en haut de page se met à jour au même rythme : une alerte critique la passe au rouge en 2 s, sans attendre l'actualisation à 15 s. Quand l'onglet du navigateur est en arrière-plan, l'interrogation s'arrête ; elle reprend dès qu'il redevient visible.

### Onglet Matériel

Les performances du serveur hôte (la VM SRV-PILAT, qui fait tourner Docker) et des conteneurs, puis leurs **tendances** : ce qui augmente, de combien par jour, et dans combien de temps ce sera plein si le rythme se maintient. L'onglet s'ouvre aussi directement par <http://srv-pilat.mshome.net:8090/#materiel> ; la section Infrastructure de la vue d'ensemble y mène. Son libellé porte le nombre de ressources qui seraient pleines dans moins de 30 jours, en rouge si l'une l'est dans moins de 7 jours, quel que soit l'onglet affiché.

**Serveur hôte**, actualisé toutes les 15 s tant que l'onglet est ouvert :

| Tuile | Contenu |
| --- | --- |
| CPU | Part occupée des vCPU sur 2 min. Jaune à 80 %, rouge à 90 % |
| Charge 15 min | Nombre moyen de tâches prêtes à tourner, et sa part du nombre de vCPU. Au-dessus de 100 %, des tâches attendent le CPU |
| Mémoire | Mémoire utilisée hors cache disque, sur la capacité de la VM |
| Swap | Swap utilisé ; « la VM swappe » si des pages y entrent ou en sortent en ce moment |
| Disque / | Place occupée, et ce qu'il reste. Jaune à 80 %, rouge à 85 % (l'alerte `DisquePresquePlein` se déclenche à 85 %) |
| Occupation disque | Part du temps où le disque travaille. Proche de 100 %, il devient le goulot |
| Réseau | Débit reçu et émis sur les interfaces de la VM, hors réseau interne de Docker |
| Démarrée depuis | Dernier démarrage de la VM |

Graphiques de la période : CPU par mode (utilisateur, système, attente E/S), mémoire (utilisée, et cache libérable, avec la capacité), débit du disque, réseau, et **saturation** : la part du temps où des tâches attendent le CPU, la mémoire ou le disque (PSI du noyau). Durablement au-dessus de 10 %, la ressource manque, même si son taux d'occupation semble raisonnable.

**Tendances et prévisions de saturation**, recalculées toutes les 5 min, onglet ouvert ou non :

- La fenêtre de calcul se choisit à part : **24 h**, **7 jours** (par défaut) ou **30 jours**. Une fenêtre courte réagit vite mais se laisse tromper par un pic ; une longue lisse les variations quotidiennes.
- Pour chaque ressource, la page fait une **régression linéaire** (moindres carrés) sur les moyennes de chaque pas de la fenêtre (une par 10 min sur 24 h, par heure sur 7 jours, par 4 h sur 30 jours). La pente donne la **croissance par jour**, en valeur et en **% par jour** (rapportée à la valeur actuelle : « le stockage augmente de 0,3 % par jour »).
- **Saturation prévue** : place restante divisée par la croissance par jour, avec la date. Pour une ressource qui a sa propre capacité (disque, inodes, mémoire, swap, CPU), c'est quand elle serait pleine. Le stockage Docker n'en a pas : c'est quand il aurait rempli le disque / à lui seul ; la mémoire d'un conteneur, quand elle aurait épuisé la mémoire disponible de la VM. Au-delà de 5 ans, « plus de 5 ans ».
- **Stable** : moins de 0,5 % de la capacité en 30 jours. **En baisse** : aucune saturation en vue.
- **Fiabilité** : forte (R² d'au moins 0,8, la droite suit bien les mesures), moyenne (0,5), faible (mesures irrégulières), ou historique court (moins de la moitié de la fenêtre mesurée). La mesure exacte (R², nombre de points, part de la fenêtre) s'affiche au survol.
- **Couleurs** : rouge sous 7 jours, jaune sous 30, vert sinon. Une prévision **peu sûre** reste affichée mais en gris, et ne compte ni dans le libellé de l'onglet ni dans l'état général : moins de 6 points ou de 10 % de la fenêtre (après un redémarrage, typiquement), ou mesure bruitée (CPU, mémoire) très irrégulière. Une prévision rouge de fiabilité faible ou courte est ramenée au jaune.

| Zone | Contenu |
| --- | --- |
| Première saturation prévue | La ressource qui serait pleine le plus tôt, parmi les prévisions sûres |
| Disque / par jour, Mémoire par jour | La croissance des deux ressources qui font tomber un serveur, avec le % par jour et l'échéance |
| En croissance | Nombre de ressources en hausse, et combien seraient pleines dans moins de 30 jours |
| Ressources suivies | Serveur hôte : chaque système de fichiers, inodes de /, mémoire, swap, CPU. Stockage Docker : volumes, journaux des conteneurs, couches inscriptibles, `/var/lib/containerd` (images), `/var/lib/docker`. Pour chacune : valeur actuelle, capacité, croissance par jour, % par jour, saturation prévue, fiabilité, mini-courbe des mesures (cuivre) et de la droite (bleu pointillé) |
| Projection | Cliquez sur une ligne (ou sur une croissance du tableau des conteneurs) : les mesures de la fenêtre, la droite prolongée dans le futur (zone grisée) jusqu'à la saturation si elle tombe dans les trois fenêtres à venir, la ligne de capacité et la date de saturation. Pour le stockage, la projection part de la valeur actuelle ; pour le CPU et la mémoire, bruités, de la droite |

**Conteneurs** : un tableau des 20 conteneurs, les plus proches d'une saturation (sûre) en premier, puis par mémoire. Colonnes : CPU moyen sur la période (en % d'un vCPU), mémoire et sa croissance par jour, disque (volumes, journaux et couche inscriptible) et sa croissance par jour, saturation prévue (mémoire de la VM ou disque /), réseau et E/S disque moyens sur la période, durée depuis le démarrage. Une étiquette signale les arrêts pour manque de mémoire (OOM) de la période. Dessous, la mémoire et le CPU des trois plus gros consommateurs sur la période.

**D'où vient le stockage Docker.** Avec le stockage containerd de Docker 29, cAdvisor ne donne pas la place occupée par chaque conteneur. Le script [`apps/node-exporter/stockage-docker.sh`](../apps/node-exporter/stockage-docker.sh) la mesure (`du`, `docker inspect --size`) toutes les 5 min, lancé en root par le timer systemd `pilat-stockage-docker` que [`provision/deploy-apps.sh`](../provision/deploy-apps.sh) installe. Il écrit `/var/lib/pilat/textfile/stockage-docker.prom`, que node-exporter publie (collecteur textfile) : séries `pilat_stockage_bytes{type, nom, conteneur}` (`type` : `volume`, `logs`, `couche`, `dossier`) et `pilat_stockage_collecte_timestamp_seconds`. L'état des tendances signale une mesure absente ou de plus de 15 min, comme l'alerte `StockageDockerNonMesure`. Ces séries ne font pas partie de l'[historique simulé](#historique-simulé) : leurs tendances commencent au déploiement.

**Alertes de prévision**, dans [`alerts.yml`](../apps/prometheus/rules/alerts.yml), avec `predict_linear` de Prometheus : elles préviennent par mail même quand personne ne regarde la page.

| Alerte | Gravité | Condition |
| --- | --- | --- |
| `DisqueSaturationPrevue` | warning | Au rythme des 7 derniers jours, / plein dans moins de 7 jours (pendant 1 h) |
| `DisqueSaturationImminente` | critical | Au rythme des 6 dernières heures, / plein dans moins de 24 h (pendant 30 min) |
| `MemoireSaturationPrevue` | warning | Au rythme des dernières 24 h, mémoire épuisée dans moins de 3 jours, et déjà moins de 50 % disponible (pendant 1 h) |
| `StockageDockerNonMesure` | warning | Pas de mesure du stockage Docker depuis 15 min (pendant 15 min) |

La pastille d'état passe au jaune quand une prévision sûre annonce une saturation dans moins de 7 jours.

### Onglet Tickets GLPI

Les tickets du helpdesk [GLPI](../apps/README.md#glpi-port-8080-et-glpi-db), en lecture seule. L'onglet s'ouvre aussi directement par <http://srv-pilat.mshome.net:8090/#tickets>. Son libellé porte le nombre de tickets ouverts affichés, en rouge si l'un d'eux a dépassé son échéance. La page interroge GLPI toutes les 30 s, même hors de l'onglet, pour tenir ce nombre à jour. Le sélecteur de période est masqué : il ne concerne pas les tickets.

Deux filtres, retenus par la page même après un rechargement :

- **Mes tickets** (par défaut) : ceux dont le compte administrateur commun aux apps est demandeur ou technicien. **Tous les tickets** : tous ceux que ce compte peut voir.
- **Ouverts** (par défaut) : ni résolus ni clos, jusqu'à 500. **Tous, résolus et clos compris** : les 200 derniers modifiés.

Le champ **Rechercher** filtre la liste affichée sans interroger GLPI : numéro, titre, catégorie, groupe ou nom d'une personne.

| Zone | Contenu |
| --- | --- |
| Ouverts | Nombre de tickets ouverts ; dessous, combien sont de priorité très haute ou majeure |
| Nouveaux | Pas encore attribués : à prendre en charge |
| En cours | Attribués ou planifiés |
| En attente | En attente d'un retour |
| Échéance dépassée | Ouverts dont le délai de résolution (SLA « temps de résolution » de GLPI) est passé |
| Liste | Ouverts d'abord, puis par priorité décroissante et dernière modification. Pour chacun : numéro, titre (lien vers le ticket dans GLPI), type, catégorie, groupe, statut, priorité, demandeurs, techniciens, dates d'ouverture, de modification et d'échéance. Votre compte est mis en valeur parmi les personnes ; les tickets résolus et clos sont grisés |

Les dates sont celles de GLPI, à son heure. L'échéance passe en rouge quand elle est dépassée.

## Fiabilité des chiffres

Le SLO affiché vient des règles [slo-temps-reel.yml](../apps/prometheus/rules/slo-temps-reel.yml) ([le calcul](slo.md#le-calcul-temps-réel)), évaluées toutes les 15 s, au rythme des sondes. Les règles de [slo-infra.yml](../apps/prometheus/rules/slo-infra.yml), qui ne recalculent le budget que toutes les 5 min, restent pour les alertes et les tableaux Grafana : pendant une panne, Grafana montre donc le budget avec 1 à 6 min de retard, pas cette page.

- **Fraîcheur**, à droite des boutons de période : l'âge du dernier calcul du SLO et des dernières sondes, mesuré par Prometheus (« SLO calculé il y a 4 s · sondes de moins de 15 s »). Jaune au-delà de 45 s (deux calculs manqués), rouge au-delà de 2 min ou sans calcul du tout ; la pastille d'état le reprend.
- **Chiffres cohérents** : ceux d'une même section viennent d'une seule requête, donc de la même évaluation des règles.
- **Horloge de Prometheus** : les requêtes et les axes des graphiques se calent sur l'heure de Prometheus ; un poste mal réglé ne décale rien.

**Juste après la mise en place des règles** (VM neuve sans historique simulé), le budget est plein : il ne compte que les défauts survenus depuis. La carte du budget le signale (« Mesuré depuis … seulement »). L'[historique simulé](#historique-simulé) écrit aussi ces séries : après une régénération, tout l'historique compte.

## Fonctionnement

```
Navigateur ──► sre-dashboard:8090 ──┬──► prometheus:9090    /api/v1/query, /api/v1/query_range, /api/v1/rules
               (server.py)          ├──► alertmanager:9093  /api/v2/alerts, /api/v2/silences
                                    ├──► loki:3100          /loki/api/v1/query_range (logs)
                                    ├──► demo-flask:5000    /chaos   (état du mode panne)
                                    ├──► toxiproxy:8474     /proxies (toxiques actifs)
                                    └──► glpi:80            /apirest.php/initSession, /apirest.php/search/Ticket
```

Le conteneur fait tourner un petit serveur Python, sans dépendance, qui fait deux choses :

1. Il sert la page : `static/index.html`, `style.css` et `app.js`, en JavaScript pur, sans framework ni bibliothèque de graphiques. Les graphiques sont dessinés en SVG.
2. Il relaie vers les autres outils les seules requêtes dont la page a besoin. Le navigateur ne parle qu'au tableau de bord, ce qui évite d'ouvrir les autres API au navigateur (CORS). Le relais n'accepte que des **GET** : la page ne peut ni créer de silence, ni modifier un proxy, ni lancer une panne.

| Chemin public | Cible |
| --- | --- |
| `/api/prom/query`, `/api/prom/query_range` | Prometheus (la requête PromQL est transmise telle quelle) |
| `/api/prom/rules` | Prometheus : règles d'alerte et leurs alertes en attente ou déclenchées (délai 3 s) |
| `/api/am/alerts` | Alertmanager : toutes les alertes, actives, silencées et inhibées (délai 3 s) |
| `/api/am/silences` | Alertmanager : silences (délai 3 s) |
| `/api/logs?conteneur=…` | Loki : logs d'un conteneur (`secondes`, `limite` jusqu'à 1 000, `filtre`). Le serveur construit lui-même la requête LogQL `{container="…"}` et vérifie le nom du conteneur : la page ne peut pas envoyer de LogQL libre |
| `/api/chaos` | État du mode panne de demo-flask |
| `/api/toxiproxy` | Liste des proxys et de leurs toxiques |
| `/api/glpi/tickets?portee=…&statut=…` | GLPI : tickets (`portee` : `moi` ou `tous` ; `statut` : `ouverts` ou `tous`). Le serveur construit lui-même la recherche, n'accepte que ces quatre valeurs et renvoie des champs nommés (`titre`, `statut`, `demandeurs`…) |
| `/healthz` | Santé du tableau de bord lui-même |

Si une source ne répond pas, seule la carte concernée affiche une erreur ; le reste de la page continue de fonctionner.

**Accès à GLPI.** Le serveur passe par l'API REST historique de GLPI (`apirest.php`, toujours présente dans GLPI 11). Il ouvre une session avec le compte administrateur commun aux apps, la garde, et en rouvre une si GLPI la refuse (expirée, ou GLPI redémarré). Le navigateur ne voit ni le compte ni la session. Côté GLPI, [`apps/glpi/set-admin.sh`](../apps/glpi/set-admin.sh) active l'API et la connexion par identifiant, et crée le client d'API « pilat-apps (tableau de bord SRE) », limité aux adresses du réseau Docker `pilat-apps`. Variables du conteneur :

| Variable | Rôle |
| --- | --- |
| `GLPI_URL` | Adresse de GLPI vue du conteneur (`http://glpi`) |
| `GLPI_USER`, `GLPI_PASSWORD` | Compte utilisé, donc celui des « mes tickets » (`admin_username`, `admin_password` de Terraform) |
| `GLPI_USER_TOKEN` | Optionnel : jeton d'API personnel GLPI, à la place du compte (Préférences > Clés d'accès distant) |
| `GLPI_APP_TOKEN` | Optionnel : jeton d'application, si le client d'API de GLPI en exige un |
| `GLPI_PUBLIC_URL` | Optionnel : adresse de GLPI pour les liens de la page ; vide, la page prend son propre hôte, port 8080 |

## Déploiement et supervision

Le tableau de bord se déploie comme les autres outils, par le module `service` de Terraform ([`terraform/app-sre-dashboard.tf`](../terraform/app-sre-dashboard.tf)) :

- image `python:3.12-alpine`, sans construction : le dossier [`apps/sre-dashboard/`](../apps/sre-dashboard/) est monté en lecture seule dans `/app` ;
- port 8090, catégorie Supervision du portail ;
- variables `GLPI_*` pour l'onglet Tickets GLPI ;
- healthcheck Docker sur `/healthz` ;
- démarre après Prometheus, Alertmanager et Loki.

Il est lui-même supervisé :

- par Blackbox (`http://sre-dashboard:8090/healthz` dans [`apps/prometheus/prometheus.yml`](../apps/prometheus/prometheus.yml)), donc par l'alerte `SondeHTTPEnEchec` ;
- par la sonde « Tableau de bord SRE » d'Uptime Kuma, groupe Supervision.

## Modifier le tableau de bord

| Fichier | Contenu |
| --- | --- |
| [`apps/sre-dashboard/server.py`](../apps/sre-dashboard/server.py) | Serveur et relais : adresses des sources (variables `PROMETHEUS_URL`, `ALERTMANAGER_URL`, `LOKI_URL`, `DEMO_FLASK_URL`, `TOXIPROXY_URL`, `GLPI_*`), table `ROUTES`, relais des logs (`logs`), session GLPI (`Glpi`) et recherche des tickets (`tickets`, colonnes dans `GLPI_CHAMPS`) |
| [`apps/sre-dashboard/static/index.html`](../apps/sre-dashboard/static/index.html) | Structure de la page : sections, tuiles, emplacements des graphiques, fenêtre des logs |
| [`apps/sre-dashboard/static/style.css`](../apps/sre-dashboard/static/style.css) | Charte Pilat (variables CSS : papier, cuivre, couleurs des séries et des états), mise en page |
| [`apps/sre-dashboard/static/app.js`](../apps/sre-dashboard/static/app.js) | Requêtes PromQL, calculs, graphiques, catégories, logs, actualisation |

Recettes courantes, toutes dans `app.js` :

- **Changer une requête** : chaque section a sa fonction `load…` (`loadInfraSlo`, `loadCategories`, `loadInfra`, `loadAlertesHistorique`, `loadChaos`) ; l'onglet Alertes passe par `pollAlertes` (rythme `ALERTES_MS`, 2 s) et `renderAlertes` ; l'onglet Matériel par `loadMateriel` (serveur hôte et conteneurs, 15 s), `chargerTendances` (requêtes des tendances, toutes les `TENDANCE_MS`, 5 min), `analyser` (régression, saturation, fiabilité) et `renderTendances` ; l'onglet Tickets GLPI par `pollTickets` (rythme `TICKETS_MS`, 30 s) et `renderTickets` ; les logs passent par `chargerLogs` ; les requêtes PromQL y sont en clair.
- **Ajouter un graphique** : ajoutez une carte `<article class="card chart-card" id="chart-x"></article>` dans `index.html`, puis appelez `lineChart($('#chart-x'), { title, sub, series: [{ name, color: '--series-1', points }], fmt })` dans la fonction `load…` qui convient. Au-delà de trois séries, regroupez le reste ou faites un second graphique.
- **Nommer un conteneur** : la table `NOMS` associe chaque nom de conteneur Docker à un nom lisible.
- **Ordre des catégories** : la liste `CATEGORIES`. La catégorie de chaque conteneur, elle, vient des règles Prometheus (label `categorie` de `slo:conteneur:up`) : voir [Modifier le SLO](slo.md#modifier-le-slo).
- **Changer l'objectif** : `SLO_TARGET` (affichage) doit suivre `slo_tr:objectif` dans [`slo-temps-reel.yml`](../apps/prometheus/rules/slo-temps-reel.yml) et `slo:infra:objectif` dans [`slo-infra.yml`](../apps/prometheus/rules/slo-infra.yml) (alertes, Grafana).
- **Seuil de latence** : la page lit `slo_tr:latence_seuil:secondes` (variable `latenceSeuil`, 1 s par défaut) ; il se change dans les règles, à tous les endroits listés dans [Modifier le SLO](slo.md#modifier-le-slo).
- **Seuils de couleur** : `BURN_ALERT` (14,4) et la fonction `burnLevel` pour le burn rate, `level` dans `loadInfra` pour les jauges (80 % et 90 %). Prévisions de saturation : `SATURATION_CRITIQUE_J` (7 jours) et `SATURATION_ALERTE_J` (30 jours), à garder alignés sur les alertes `DisqueSaturationPrevue`.
- **Suivre une ressource de plus dans les tendances** : ajoutez sa requête instantanée et sa requête de plage dans `chargerTendances`, puis une ligne `{ cle, groupe, nom, unite, actuel, capacite (ou libre), points }` à la liste ; `analyser` fait le reste.

Les fichiers sont montés : après une modification, redéployez (voir [Exploitation](architecture.md#exploitation)), puis rechargez la page. Seule une modification de `server.py` demande de redémarrer le conteneur : `docker restart sre-dashboard` dans la VM.

## Historique simulé

Pour que les graphiques aient du recul dès l'installation, Prometheus contient **90 jours d'historique simulé**. Ces données sont fausses mais réalistes : journées de bureau et nuits calmes, week-ends, croissance du trafic, déploiements, bruit de fond d'erreurs (0,05 % des appels, comme le générateur réel), et une série d'incidents datés. Les données réelles prennent le relais à la fin de l'historique : le budget, les alertes et les courbes se raccordent sans rupture.

Ce qui est simulé : les séries utilisées par ce tableau de bord et par les tableaux « SLO de l'infrastructure » et « SLO par catégorie » de Grafana, plus le trafic de demo-flask.

| Série | Contenu |
| --- | --- |
| `http_server_duration_milliseconds_*` | Trafic, codes HTTP et latence de demo-flask, par route et par processus (un identifiant par déploiement), consultables dans Prometheus |
| `probe_success`, `probe_duration_seconds` | Sondes Blackbox HTTP et TCP (glpi-db) |
| `up` | Collecte de chaque cible : à 0 quand son conteneur ne répond pas |
| `slo_tr:*` | Séries du [calcul temps réel](slo.md#le-calcul-temps-réel), à la minute : défaut et minutes mesurées (une minute par échantillon), budget, burn rate, SLI. Sans elles, le budget du tableau de bord ne compterait que les défauts survenus après l'import |
| `slo:*` | Séries enregistrées des SLO (global, catégories, conteneurs) : budget, burn rate, SLI. Recalculées minute par minute à partir des sondes simulées, avec les mêmes formules que [slo-infra.yml](../apps/prometheus/rules/slo-infra.yml) : sans elles, les courbes de budget et de burn rate commenceraient à l'import |
| `node_cpu_seconds_total`, `node_memory_*`, `node_filesystem_*` | CPU, mémoire et disque de la VM |
| `container_cpu_usage_seconds_total` | CPU des conteneurs |
| `ALERTS` | Alertes déclenchées, avec les mêmes conditions et durées `for` que les règles |

Les autres tableaux de Grafana (nginx, traces, k6) n'ont que des données réelles. Les logs (Loki), les traces (Tempo) et l'historique d'Uptime Kuma ne sont pas concernés.

### Le scénario

Dates relatives à la génération : le jour J est celui du lancement du script.

| Quand | Durée | Incident | Ce qu'on voit |
| --- | --- | --- | --- |
| J−86, 10:20 | 14 min | Déploiement v1.4 raté, retour arrière | 503 sur 100 % des requêtes, sonde demo-flask en échec, `SondeHTTPEnEchec` |
| J−79, 02:40 | 45 min | Sauvegarde nocturne de la base GLPI | CPU de la VM à 92 %, `CPUElevee`, latences ×3 |
| J−71, 14:05 | 27 min | Mise à jour de GLPI | Sonde GLPI en échec |
| J−65 à J−63 | 2 jours | Fuite mémoire de demo-flask | Mémoire qui grimpe, `MemoireFaible`, 8 % d'erreurs avant redémarrage |
| J−54, 16:30 | 30 min | Test de charge k6 | Trafic ×6, latence ×4, CPU à 70 % |
| J−47, 01:15 | 9 h | Logs en boucle | Disque rempli jusqu'à 87 %, `DisquePresquePlein`, puis nettoyage |
| J−33, 11:15 | 5 min | Hôte Docker figé | Toutes les sondes et toutes les collectes en échec (20 conteneurs injoignables), 503 sur 100 % des requêtes, `SLOInfraBudgetBrule` |
| J−24, 15:50 | 5 h | Régression de latence (v1.7) | `/slow` ×2,2, 0,8 % d'erreurs, corrigé par un redéploiement |
| J−12, 08:55 | 16 min | Base de sessions saturée | 503 sur un quart des requêtes, sonde demo-flask en échec par intermittence |
| J−5, 13:30 | 9 min | Site Pilat lent | Sonde du site à 1,6 s, `SiteLent`. Au-delà du seuil de latence : le site est en défaut, 9 min de budget pour Applications et pour l'infrastructure |
| J−2, 22:10 | 4 min | Redémarrage de Loki | Sonde Loki en échec |

S'y ajoutent trois déploiements de routine (J−75, J−40 et J−17, à 11:00). À la fin de l'historique, toutes les catégories tiennent leur SLO ; Applications, où vit demo-flask, touché par la plupart des incidents, a le budget le plus entamé. Le SLO global additionne les défauts de toutes les catégories : son budget est plus entamé que celui de chacune.

### Régénérer l'historique

Le script **supprime définitivement toutes les métriques de Prometheus** avant d'importer la simulation. Il faut donc le relancer seulement sur une VM neuve, ou pour repartir d'un historique propre. Dans la VM :

```bash
sudo bash /opt/pilat/apps/prometheus/historique/historique-simule.sh --oui            # 90 jours
sudo bash /opt/pilat/apps/prometheus/historique/historique-simule.sh --oui --jours 30 # plus court
```

Il dure environ 2 minutes, en cinq étapes :

1. **Capture des séries réelles** : il relève leurs labels exacts et la valeur actuelle des compteurs, pour que l'historique se raccorde au direct.
2. **Génération** : un fichier OpenMetrics par jour, environ 120 Mo chacun, dans `/var/tmp/pilat-historique`.
3. **Conversion en blocs Prometheus** : `promtool tsdb create-blocks-from openmetrics`, lancé dans l'image de Prometheus.
4. **Import** : il arrête Prometheus, vide le volume `prometheus-data`, y dépose les blocs, puis redémarre Prometheus.
5. **Redémarrage de demo-flask** : ses compteurs repartent de zéro, comme après un déploiement.

Les quelques minutes entre la capture et le redémarrage n'ont aucune donnée. Le scénario se modifie dans la liste `INCIDENTS` de [`simuler.py`](../apps/prometheus/historique/simuler.py). Le résultat est reproductible : la graine du générateur aléatoire est fixe. La rétention de Prometheus est de 100 jours (`--storage.tsdb.retention.time` dans [app-prometheus.tf](../terraform/app-prometheus.tf)) : au-delà, les blocs les plus anciens sont supprimés.

## Dépannage

| Symptôme | Cause probable | Vérification |
| --- | --- | --- |
| La page ne s'ouvre pas | Conteneur arrêté | `docker ps --filter name=sre-dashboard`, `docker logs sre-dashboard` |
| Une carte affiche « Données indisponibles » | La source (Prometheus, Alertmanager…) ne répond pas | `curl -s localhost:8090/api/prom/query?query=up` dans la VM |
| Un conteneur est rangé dans « Autres » | Il manque dans la table des catégories des règles | Ajoutez-le dans les `label_replace` de [`slo-infra.yml`](../apps/prometheus/rules/slo-infra.yml) ([méthode](slo.md#modifier-le-slo)) |
| Un conteneur n'apparaît dans aucune catégorie | Pas de sonde ni de job de collecte pour lui, ou label `conteneur` mal extrait | Requête `slo:conteneur:up` dans Prometheus ; ajoutez sa sonde dans [`prometheus.yml`](../apps/prometheus/prometheus.yml) |
| Budget ou SLI 30 j à « — » | Règles `slo-temps-reel.yml` non chargées | Requête `slo_tr:infra_budget_restant:minutes` dans Prometheus ; page Status > Rule health |
| Budget plein alors que Grafana en a consommé | Règles `slo-temps-reel.yml` récentes : elles ne comptent que les défauts survenus depuis leur mise en place | Normal : la carte du budget indique « Mesuré depuis … ». Régénérez l'[historique simulé](#historique-simulé), ou attendez 30 jours |
| Fraîcheur en rouge, « Mesure du SLO interrompue » | Règles `slo-temps-reel.yml` non chargées ou Prometheus arrêté | Requête `slo_tr:infra_mesure:minutes` dans Prometheus ; page Status > Rule health |
| SLI sur 30 jours rouge, budget large | Historique court après un test de panne | Normal : voir [SLO](slo.md#les-slo-par-catégorie) |
| La fenêtre des logs est vide | Rien de journalisé sur la période, ou Loki injoignable | Élargissez la période ; `curl -s "localhost:8090/api/logs?conteneur=demo-flask&limite=3"` dans la VM |
| Onglet Tickets : « GLPI non configuré » | Variables `GLPI_USER` et `GLPI_PASSWORD` absentes du conteneur | Redéployez : `tf apply` les ajoute depuis [`app-sre-dashboard.tf`](../terraform/app-sre-dashboard.tf) |
| Onglet Tickets : « ERROR_API_DISABLED » ou « ERROR_NOT_ALLOWED_IP » | API GLPI non activée, ou client d'API absent (GLPI réinstallé à la main, réseau recréé) | Relancez le script : `tf apply -replace=terraform_data.glpi_admin` dans la VM ; dans GLPI, Configuration > Générale > API |
| Onglet Tickets : « ERROR_GLPI_LOGIN » | Mot de passe du compte changé dans GLPI, plus le même que `admin_password` | Remettez-le, ou relancez le script comme ci-dessus |
| Onglet Tickets vide alors que GLPI a des tickets | Filtre « Mes tickets » : le compte admin n'est ni demandeur ni technicien | Choisissez « Tous les tickets » ; `curl -s "localhost:8090/api/glpi/tickets?portee=tous"` dans la VM |
| Onglet Matériel : « stockage Docker non mesuré » | Timer `pilat-stockage-docker` arrêté, ou node-exporter sans le collecteur textfile | `systemctl status pilat-stockage-docker.timer`, `journalctl -u pilat-stockage-docker` ; `cat /var/lib/pilat/textfile/stockage-docker.prom` ; `curl -s localhost:9100/metrics | grep pilat_stockage` dans la VM |
| Onglet Matériel : prévisions grises « peu sûres » partout | Peu d'historique : conteneurs redémarrés, ou VM neuve | Normal : elles se fiabilisent à mesure que la fenêtre se remplit ; prenez la fenêtre de 24 h en attendant |
| Le bandeau orange ne disparaît pas | Mode panne ou toxique encore actif | `curl -s localhost:5000/chaos`, `toxi list` ; `toxi reset` pour tout retirer |
