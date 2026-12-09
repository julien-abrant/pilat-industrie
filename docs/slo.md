[Accueil](../README.md) · [Installation](installation.md) · [Architecture](architecture.md) · [Configuration des apps](../apps/README.md) · [Terraform](../terraform/README.md) · [Tests de charge](tests-de-charge.md) · [SLO](slo.md) · [Tableau de bord SRE](sre-dashboard.md)

# SRV-PILAT — SLO de l'infrastructure

Ce guide présente l'engagement de disponibilité (SLO) de SRV-PILAT : le SLO global de l'infrastructure, et son détail par catégorie. Il explique comment ils se mesurent, où les lire, comment ils alertent, et comment les vérifier en cassant volontairement un service.

## Sommaire

- [En une minute (pour un non-technicien)](#en-une-minute-pour-un-non-technicien)
- [Vocabulaire](#vocabulaire)
- [Le SLO global de l'infrastructure](#le-slo-global-de-linfrastructure)
- [Les SLO par catégorie](#les-slo-par-catégorie)
- [Le calcul temps réel](#le-calcul-temps-réel)
- [Les requêtes PromQL](#les-requêtes-promql)
- [Les alertes](#les-alertes)
- [Les tableaux de bord](#les-tableaux-de-bord)
- [Vérifier : casser l'application volontairement](#vérifier--casser-lapplication-volontairement)
- [Modifier le SLO](#modifier-le-slo)
- [Fichiers](#fichiers)

## En une minute (pour un non-technicien)

- **L'engagement** : l'infrastructure doit être complète au moins 99,9 % du temps, c'est-à-dire que **ses 20 conteneurs répondent tous, en moins d'une seconde**. Un seul conteneur injoignable ou trop lent, et toute l'infrastructure est en défaut : un service qui met 5 secondes à répondre n'est pas disponible pour celui qui l'attend. On le mesure sur les 30 derniers jours.
- **Le détail par catégorie** : le même engagement s'applique à chacune des six catégories du portail (Applications, Supervision…). On voit ainsi quelle partie de l'infrastructure consomme le budget, puis quel conteneur, et ses logs.
- **Le budget d'erreur**, c'est la marge qu'on s'autorise : 0,1 % du temps, soit **43 minutes de défaut par mois** pour toute l'infrastructure.
- Ce budget se **dépense** : une panne, une mise à jour ratée ou un redémarrage en consomment une partie. Tant qu'il en reste, l'équipe peut prendre des risques (nouvelles versions, maintenance). Quand il est épuisé, la priorité passe à la fiabilité, avant les nouveautés.
- Le **burn rate** est la vitesse de dépense. À 1, le budget dure exactement le mois. À 14,4, il serait vide en 2 jours.

L'idée centrale : viser 100 % est impossible et coûte très cher. On décide plutôt d'un niveau « assez bon » pour les utilisateurs, et on gère l'écart comme un budget.

## Vocabulaire

| Terme | Définition | Ici |
| --- | --- | --- |
| **SLI** (indicateur) | Une mesure du service vu par l'utilisateur, exprimée en ratio | Part des minutes où les 20 conteneurs répondent tous, en moins de 1 s |
| **SLO** (objectif) | La valeur cible du SLI, sur une période | 99,9 % sur 30 jours glissants |
| **Budget d'erreur** | 1 − SLO : la part d'échecs tolérée | 0,1 %, soit 43,2 min sur 30 jours (0,001 × 43 200 min) |
| **Burn rate** | Taux d'échec observé ÷ taux autorisé | 1 = rythme normal ; 14,4 = 2 % du budget mensuel en 1 h |

## Le SLO global de l'infrastructure

**La règle** : tant que 100 % des conteneurs ne sont pas UP, l'infrastructure est en défaut. UP veut dire : le conteneur répond, **et en moins de 1 s** ([la latence](#la-latence--répondre-à-temps)). Chaque minute, sa disponibilité est celle du conteneur le moins disponible (`min()` sur les 20 conteneurs). Une minute où un seul conteneur échoue à toutes ses sondes coûte une minute de budget, qu'un conteneur ou dix soient tombés.

| | Valeur |
| --- | --- |
| SLI | Part des minutes où les 20 conteneurs répondent tous, en moins de 1 s |
| SLO | 99,9 % sur 30 jours glissants |
| Budget | 43,2 min de défaut sur 30 jours, pour toute l'infrastructure |
| Alertes | `SLOInfraBudgetBrule` (burn rate > 14,4 sur 1 h et sur 5 min), `SLOInfraBudgetEpuise` (budget épuisé) |

Les règles sont dans [apps/prometheus/rules/slo-infra.yml](../apps/prometheus/rules/slo-infra.yml) :

```promql
# Disponibilité de l'infrastructure sur une minute : celle du conteneur le moins disponible.
# Une sonde réussie en plus de 1 s compte comme un échec (« <= bool 1 »).
# DISPO_1M = slo:infra_disponible:ratio_rate1m
min(
  max by (conteneur) (label_replace(avg_over_time((probe_success{job=~"blackbox-http|blackbox-tcp"}
      * (probe_duration_seconds{job=~"blackbox-http|blackbox-tcp"} <= bool 1))[1m:15s]),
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
| `slo:infra_conteneurs:suivis`, `…:injoignables` | Nombre de conteneurs suivis, et de conteneurs dont la dernière sonde ou collecte a échoué, ou dont la sonde a duré plus de 1 s |
| `slo:infra_sli:ratio_rate5m`, `…1h`, `…30d` | SLI sur 5 min, 1 h et 30 jours |
| `slo:infra_burn_rate:5m`, `…1h` | Burn rate |
| `slo:infra_budget_total:minutes`, `…_consomme:…`, `…_restant:…` | Budget : 43,2 min, minutes consommées, minutes restantes (et `slo:infra_budget_restant:ratio`) |

Les fenêtres sont calculées sur les sondes brutes, par sous-requête minute par minute, et non sur les règles d'enregistrement : l'historique existant, y compris l'[historique simulé](sre-dashboard.md#historique-simulé), compte dès le premier calcul. Les séries enregistrées elles-mêmes (courbes de budget et de burn rate) ne remontent qu'à la mise en place des règles : c'est pourquoi l'historique simulé les écrit aussi, avec les mêmes formules. Les calculs sur 30 jours (global et catégories) prennent environ 0,4 s ; ils sont faits toutes les 5 minutes.

**Une approximation** : si deux conteneurs tombent chacun 30 secondes, à des moments différents de la même minute, la minute compte 30 secondes de défaut, pas une minute. À l'échelle de la minute, c'est négligeable.

Le budget global se consomme forcément plus vite que celui de chaque catégorie : il additionne les pannes de tous les conteneurs. Le détail par catégorie ci-dessous sert à trouver qui consomme le budget.

## Les SLO par catégorie

Les 20 conteneurs sont rangés dans les **six catégories du portail** : Applications, Supervision, Collecte, Stockage, Outils IT et Tests ([liste](architecture.md#catalogue-des-applications)). Chaque catégorie a son SLO, sur la même règle que l'infrastructure : **elle est en défaut dès qu'un seul de ses conteneurs ne répond pas, ou en plus de 1 s**. Même objectif (99,9 % sur 30 jours) et même budget (43,2 min) pour chacune.

Les conteneurs, eux, n'ont **pas de SLO propre** : on affiche seulement leur état, leur disponibilité sur la période et leurs logs, pour trouver lequel met sa catégorie en défaut.

La disponibilité d'un conteneur se mesure avec le meilleur signal disponible :

| Signal | Conteneurs | Série |
| --- | --- | --- |
| Sonde HTTP Blackbox, toutes les 15 s | Les 13 applications web (demo-flask, portail, GLPI, Grafana, Loki…) | `probe_success{job="blackbox-http"}` |
| Sonde TCP Blackbox sur le port 3306 | glpi-db (MariaDB, qui ne parle pas HTTP) | `probe_success{job="blackbox-tcp"}` |
| Collecte Prometheus réussie | node-exporter, cadvisor, nginx-exporter, otel-collector, alloy, blackbox-exporter | `up` |

Pourquoi une sonde, et pas les compteurs de l'application : un serveur ne peut compter que les requêtes qu'il reçoit. S'il est arrêté ou figé, il n'enregistre aucune erreur et un SLI calculé de l'intérieur resterait à 100 % pendant toute la panne. La sonde, elle, échoue, et le SLI chute.

### La latence : répondre à temps

Répondre ne suffit pas : un conteneur qui répond en 4 secondes est, pour celui qui l'attend, aussi indisponible qu'un conteneur arrêté. **Une sonde réussie mais plus lente que 1 s compte donc comme un échec** : le conteneur est en défaut, et sa catégorie et l'infrastructure avec lui. C'est la « vraie » disponibilité : le service répond, et à temps.

| | |
| --- | --- |
| Mesure | `probe_duration_seconds` de la sonde Blackbox (HTTP ou TCP), relevée toutes les 15 s |
| Seuil | 1 s, le même que l'alerte `SiteLent`. Il laisse une large marge : en temps normal, les sondes durent de 1 à 5 ms, GLPI environ 20 ms (p95 mesuré sur SRV-PILAT) |
| Calcul | Disponible = `probe_success × (probe_duration_seconds <= 1)` |
| Collecteurs | Pas de seuil pour les six collecteurs suivis par `up` : leur collecte échoue déjà au-delà du délai de Prometheus |
| Sonde en échec | Elle attend le délai de Blackbox (5 s) : déjà comptée injoignable, sa durée n'est pas une latence |

Le seuil s'applique à chaque sonde, pas à une moyenne : une sonde lente sur quatre dans la minute coûte 15 secondes de budget. Le tableau de bord SRE distingue les deux causes de défaut : « injoignable » et « trop lent ».

**Ce que ce n'est pas** : un SLO de latence des utilisateurs (p95 des requêtes de demo-flask, par exemple). La sonde mesure une requête légère (`/health`, `/ready`…) depuis le réseau Docker : elle voit un conteneur figé, saturé ou en file d'attente, pas la lenteur d'une page métier en particulier.

**La catégorie d'un conteneur** est donnée par une table écrite dans les règles (`label_replace` sur le nom du conteneur), qui doit suivre le `category` de chaque `terraform/app-*.tf` (label Docker `pilat.category`, celui que lit le portail). Elle n'est pas lue dans les labels Docker de cAdvisor pour que l'historique, y compris l'historique simulé, soit classé lui aussi. Un conteneur absent de la table tombe dans une catégorie « Autres ».

**Fenêtre de 30 jours** : la rétention de Prometheus est de 100 jours : elle couvre toute la fenêtre, plus les 90 jours d'[historique simulé](sre-dashboard.md#historique-simulé). Sur une VM neuve, la fenêtre ne contient que les données depuis la création : le SLI sur 30 jours porte alors sur cette période plus courte. Juste après un test de panne, il peut donc passer sous 99,9 % alors que le budget reste largement positif. Le budget en minutes, lui, ne dépend pas de la durée d'historique.

**Limites** :

- Une sonde voit le conteneur depuis le réseau, pas la qualité de ses réponses : un conteneur qui répond 200 avec des données fausses reste « disponible ».
- Pour les six collecteurs, le SLI dépend aussi de Prometheus : quand Prometheus est arrêté, rien n'est mesuré, et ces minutes ne comptent ni pour ni contre.
- Un redéploiement qui recrée un conteneur compte comme du défaut, le temps qu'il redémarre.

## Le calcul temps réel

Les règles de [slo-infra.yml](../apps/prometheus/rules/slo-infra.yml) recalculent le budget et le SLI sur 30 jours toutes les 5 minutes, par minutes entières : un défaut n'y apparaît qu'après 1 à 6 minutes, alors que le nombre de conteneurs injoignables, lui, se met à jour toutes les 30 s. Le budget et le burn rate affichés ne suivent donc pas l'incident en cours.

[slo-temps-reel.yml](../apps/prometheus/rules/slo-temps-reel.yml) calcule **le même SLO** (mêmes conteneurs, mêmes catégories, même objectif, même budget) **toutes les 15 s**, au rythme des sondes. C'est lui qu'affiche le [tableau de bord SRE](sre-dashboard.md#fiabilité-des-chiffres) ; `slo-infra.yml` reste pour les alertes et Grafana.

**Le principe** : à chaque évaluation, une règle enregistre la part de défaut de ses 15 secondes : 0,25 min si un conteneur ne répond pas à temps, 0 sinon. Une autre enregistre les minutes mesurées (0,25). Les fenêtres sont des sommes de ces enregistrements, sans sous-requête :

```promql
# SLI sur une fenêtre (5m, 1h, 30d)
1 - sum_over_time(slo_tr:infra_defaut:minutes[1h]) / sum_over_time(slo_tr:infra_mesure:minutes[1h])

# Budget consommé, en minutes de défaut sur 30 jours
sum_over_time(slo_tr:infra_defaut:minutes[30d])
```

| | slo-infra.yml | slo-temps-reel.yml |
| --- | --- | --- |
| Budget, SLI 30 j | Toutes les 5 min, à la minute près | Toutes les 15 s, à 15 s près |
| SLI et burn rate 5 min et 1 h | Toutes les 30 s, à la minute près | Toutes les 15 s, à 15 s près |
| Coût par évaluation | ≈ 0,5 s (sous-requêtes sur 30 jours) | ≈ 3 ms |
| Sonde que Prometheus n'a pas pu relever | Ignorée | Comptée en échec |
| Alertes | `SLOInfraBudgetBrule`, `SLOInfraBudgetEpuise`, `SLOCategorieBudgetEpuise` | Aucune |
| Historique | Calculé sur les sondes brutes : tout l'historique compte dès le premier calcul | Commence à la mise en place des règles, sauf historique simulé |

| Série (`slo_tr:`) | Contenu |
| --- | --- |
| `latence_seuil:secondes` | Le seuil de latence, 1 s |
| `conteneur:up` | État de chaque conteneur à l'instant de l'évaluation, avec sa catégorie : 1 s'il répond en moins de 1 s |
| `conteneur:lent` | 1 si la sonde a réussi mais en plus de 1 s : le conteneur est en défaut parce que lent |
| `infra_conteneurs:injoignables`, `…:lents` | Conteneurs en défaut (injoignables ou trop lents : le nom date d'avant le seuil), et dont trop lents |
| `infra_defaut:minutes`, `infra_mesure:minutes` | Minutes de défaut et minutes mesurées de l'intervalle (0,25 en direct, 1 dans l'historique simulé) |
| `infra_sli:ratio_5m`, `…_1h`, `…_30d` | SLI sur 5 min, 1 h et 30 jours |
| `infra_burn_rate:5m`, `…1h` | Burn rate |
| `budget_total:minutes`, `infra_budget_consomme:minutes`, `infra_budget_restant:minutes`, `…:ratio` | Budget |
| `infra_mesure_30j:minutes` | Minutes mesurées sur 30 jours : 43 200 avec un historique complet |
| `categorie_*` | Les mêmes séries, par catégorie (label `categorie`) |

**L'historique** : les sommes sur 30 jours lisent ces enregistrements, qui n'existent que depuis la mise en place des règles. Juste après, le budget temps réel est donc plein et le SLI « 30 jours » ne porte que sur quelques minutes ; la page le signale (« Mesuré depuis … seulement »). L'[historique simulé](sre-dashboard.md#historique-simulé) écrit ces séries à la minute : après une régénération, les deux calculs donnent le même budget. Sinon, le calcul temps réel rejoint l'autre au bout de 30 jours.

**Une précision de plus** : l'état de chaque conteneur est relevé toutes les 15 s, au lieu d'une moyenne par minute ; l'approximation décrite plus haut (deux pannes de 30 s dans la même minute) ne se pose plus à cette échelle.

## Les requêtes PromQL

Toutes les règles sont dans [apps/prometheus/rules/slo-infra.yml](../apps/prometheus/rules/slo-infra.yml), un fichier généré : les expressions s'y répètent, et se modifient partout à l'identique. Celles du SLO global sont [plus haut](#le-slo-global-de-linfrastructure). Celles des catégories prennent la même disponibilité par conteneur, ajoutent le label `categorie`, puis gardent le minimum de chaque catégorie :

```promql
# DISPO_CAT_1M = slo:categorie_disponible:ratio_rate1m
min by (categorie) (
  label_replace(…label_replace(
    DISPO_PAR_CONTENEUR_1M,          # la même expression que pour le SLO global, avant min()
    "categorie", "Applications", "conteneur", "pilat-web|portail|demo-flask"),
    …
    "categorie", "Autres", "categorie", "")
)

# SLI sur 30 jours (mêmes règles en 5 min et 1 h)
avg_over_time((DISPO_CAT_1M)[30d:1m])

# Budget consommé, en minutes de défaut sur 30 jours
sum_over_time((1 - DISPO_CAT_1M)[30d:1m])

# Budget restant : 0,001 × 43 200 min = 43,2 min, moins le consommé
scalar(slo:infra_budget_total:minutes) - slo:categorie_budget_consomme:minutes
```

| Série | Contenu |
| --- | --- |
| `slo:conteneur:up` | État de chaque conteneur (1 ou 0, dernière sonde), avec ses labels `conteneur` et `categorie` |
| `slo:conteneur_disponible:ratio_rate1m` | Disponibilité de chaque conteneur sur la dernière minute : sert aux frises, pas au SLO |
| `slo:categorie_disponible:ratio_rate1m` | Disponibilité de chaque catégorie sur la dernière minute |
| `slo:categorie_conteneurs:suivis`, `…:injoignables` | Nombre de conteneurs de la catégorie, et de ceux dont la dernière sonde a échoué ou a duré plus de 1 s |
| `slo:categorie_sli:ratio_rate5m`, `…1h`, `…30d` | SLI sur 5 min, 1 h et 30 jours |
| `slo:categorie_burn_rate:5m`, `…1h` | Burn rate |
| `slo:categorie_budget_consomme:minutes`, `…_restant:minutes`, `…_restant:ratio` | Minutes de défaut sur 30 jours, minutes restantes, et part des 43,2 min |

Exemple : une panne totale de 3 minutes coûte 3 minutes, et il reste 43,2 − 3 = **40,2 minutes**. Une valeur négative signifie que le SLO n'est plus tenu sur la période.

`[30d:1m]` est une sous-requête : elle évalue la disponibilité sur une minute toutes les minutes, sur 30 jours. Ce calcul ne porte que sur les données réellement présentes : il reste juste quand l'historique fait moins de 30 jours, par exemple sur une VM neuve. Ce n'est pas le cas d'une formule comme `(SLI 30 j − objectif) × 43 200` : elle suppose 30 jours de données complets et, avec quelques heures d'historique, affiche des minutes négatives pour un seul incident. Les règles sur 30 jours sont plus lourdes : elles sont évaluées toutes les 5 minutes (groupe `slo-infra-30j`, environ 0,4 s), contre 30 s pour les autres.

## Les alertes

| Alerte | Condition | Rôle |
| --- | --- | --- |
| `SLOInfraBudgetBrule` (critical) | Burn rate de l'infrastructure au-dessus de 14,4 sur 1 h **et** sur 5 min, depuis 1 min | L'infrastructure est en défaut et dépense 2 % de son budget mensuel par heure : il faut agir tout de suite |
| `SLOInfraBudgetEpuise` (warning) | Le budget de l'infrastructure est épuisé depuis 5 minutes | Le SLO global n'est plus tenu sur 30 jours : priorité à la fiabilité |
| `SondeHTTPEnEchec` (critical) | Une sonde (HTTP ou TCP) échoue depuis 2 minutes | Panne en cours d'un conteneur sondé : elle dit lequel |
| `CibleInjoignable` (critical) | Prometheus n'arrive plus à collecter une cible | Panne en cours d'un collecteur |
| `SLOCategorieBudgetEpuise` (warning) | Le budget d'une catégorie est épuisé depuis 5 minutes | Le SLO de 30 jours de cette catégorie n'est plus tenu |

Les alertes des SLO (global et par catégorie) sont dans [slo-infra.yml](../apps/prometheus/rules/slo-infra.yml), celles des sondes et de la collecte dans [alerts.yml](../apps/prometheus/rules/alerts.yml).

`SLOInfraBudgetBrule` suit la méthode du chapitre « Alerting on SLOs » du *SRE Workbook* de Google (deux fenêtres) :

- **14,4** : à ce rythme, on dépense 2 % du budget mensuel en une heure (14,4 × 1 h ÷ 720 h = 2 %). Le budget serait épuisé en un peu plus de 2 jours.
- **Fenêtre de 1 h** : la consommation est forte et dure. Pour l'infrastructure, il suffit d'environ 1 minute de défaut dans l'heure (14,4 × 0,1 % × 60 min).
- **Fenêtre de 5 min** : la consommation est encore en cours. Sans elle, l'alerte resterait active près d'une heure après la réparation.

**Le chemin** : les règles vivent dans **Prometheus**. **Alertmanager** reçoit les alertes et les envoie par mail à `dsi@pilat.local`, visible dans **Mailpit** (<http://srv-pilat.mshome.net:8025>). Alertmanager ne fait qu'acheminer et regrouper ([configuration](../apps/README.md#alertmanager-port-9093)).

## Les tableaux de bord

- **Tableau de bord SRE** : en tête de page, la section [Engagement de service](sre-dashboard.md#engagement-de-service) donne le SLO global ; la section [SLO par catégorie](sre-dashboard.md#slo-par-catégorie) en donne le détail : une ligne par catégorie, qui s'ouvre sur ses conteneurs et leurs logs. Ses chiffres de SLO sont recalculés toutes les 15 s, avec le SLI sur 1 h ; les tableaux Grafana lisent `slo-infra.yml`, recalculé toutes les 5 min.
- **Grafana**, dossier **SRE Pilat**, tableau **SLO de l'infrastructure** : <http://srv-pilat.mshome.net:3000/d/sre-slo-infra>

| Panneau Grafana | Ce qu'il montre |
| --- | --- |
| État de l'infrastructure | « Opérationnelle » en vert, ou « En défaut » en rouge dès qu'un conteneur ne répond pas, ou en plus de 1 s |
| Conteneurs UP, SLI sur 30 jours, Budget d'erreur restant, Burn rate sur 1 h | Les chiffres clés d'un coup d'œil |
| Infrastructure disponible | Une frise : verte quand les 20 conteneurs répondent, rouge sinon |
| Budget d'erreur restant, Burn rate, SLI face à l'objectif | Leur évolution : chaque défaut laisse une marche sur le budget |
| Qui met l'infrastructure en défaut | Les conteneurs qui ont manqué une sonde, minute par minute |
| Comment lire ce tableau de bord | Le résumé pour un non-technicien |

- **Grafana**, même dossier, tableau **SLO par catégorie** : <http://srv-pilat.mshome.net:3000/d/sre-slo-categories>. Deux listes en haut filtrent par catégorie et par conteneur.

| Panneau Grafana | Ce qu'il montre |
| --- | --- |
| SLO par catégorie | SLI sur 30 jours, budget restant (jauge), burn rate sur 1 h et conteneurs UP de chaque catégorie |
| Disponibilité par catégorie | Une frise par catégorie : verte quand tous ses conteneurs répondent, rouge sinon |
| Budget restant, Burn rate sur 1 h par catégorie | Leur évolution : chaque incident laisse une marche sur le budget |
| Conteneurs | État, disponibilité sur la période, CPU et mémoire de chaque conteneur (pas de SLO par conteneur) |
| Disponibilité par conteneur | Une frise par conteneur |
| Logs des conteneurs | Les logs Loki des conteneurs choisis en haut |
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
| 15 s | La première sonde échoue : le bandeau du tableau de bord SRE passe à « Infrastructure en défaut », la tuile « Conteneurs UP » à 19 / 20, et sa catégorie passe en rouge, avec le conteneur en défaut |
| 1 à 2 min | Le burn rate sur 5 min de l'infrastructure et de la catégorie dépasse 100 (environ 1 000 en panne totale) |
| 2 min | `SondeHTTPEnEchec` passe en *firing* (ou `CibleInjoignable` pour un collecteur), et le mail part vers Mailpit |
| 2 à 3 min | `SLOInfraBudgetBrule` passe en *firing* : le burn rate dépasse 14,4 sur 5 min et sur 1 h |
| Pendant la panne | Le budget de l'infrastructure et celui de la catégorie perdent environ une minute par minute de panne : en continu sur le tableau de bord SRE (toutes les 15 s), par paliers de 5 min dans Grafana |

Le budget consommé ne revient pas : il ne se « rembourse » qu'en sortant de la fenêtre de 30 jours. Ce coût réel d'un incident est tout l'intérêt du budget.

Avec un `TAUX` partiel, les sondes échouent dans la même proportion : le burn rate de la catégorie Applications vaut environ `TAUX × 1 000` (taux d'échec ÷ 0,1 %).

Le mode panne se pilote aussi directement : `curl http://localhost:5000/chaos` donne son état, `curl -X POST "http://localhost:5000/chaos?minutes=2&taux=0.5"` le déclenche, `curl -X POST "http://localhost:5000/chaos?minutes=0"` l'arrête. Le scénario est dans [apps/k6/scenarios/panne.js](../apps/k6/scenarios/panne.js), et le [guide des tests de charge](tests-de-charge.md) détaille la commande `charge`.

Toxiproxy ne sert pas à ce test : ses pannes sont réseau, côté client, et les sondes Blackbox joignent les conteneurs directement, sans passer par Toxiproxy : le SLI ne bouge pas.

## Modifier le SLO

| Changement | Où |
| --- | --- |
| Objectif (ex. 99,5 %) | `slo:infra:objectif` dans [slo-infra.yml](../apps/prometheus/rules/slo-infra.yml) (il vaut aussi pour les catégories) et `slo_tr:objectif` dans [slo-temps-reel.yml](../apps/prometheus/rules/slo-temps-reel.yml), `SLO_TARGET` dans [app.js](../apps/sre-dashboard/static/app.js), et les seuils des tableaux Grafana |
| Ajouter un conteneur | Son URL dans le job `blackbox-http` (ou `blackbox-tcp`) de [prometheus.yml](../apps/prometheus/prometheus.yml) : il entre tout seul dans le SLO global. Sa catégorie (le `category` de son `terraform/app-*.tf`) va dans la table `label_replace` de [slo-infra.yml](../apps/prometheus/rules/slo-infra.yml), sinon il tombe dans « Autres » ; même table dans [slo-temps-reel.yml](../apps/prometheus/rules/slo-temps-reel.yml). Son nom lisible va dans la table `NOMS` d'`app.js` |
| Ajouter une catégorie | Une ligne `label_replace` dans chaque expression de [slo-infra.yml](../apps/prometheus/rules/slo-infra.yml) et dans `slo_tr:conteneur:up` de [slo-temps-reel.yml](../apps/prometheus/rules/slo-temps-reel.yml), et son rang dans `CATEGORIES` d'`app.js` |
| Seuil de latence (1 s) | `slo_tr:latence_seuil:secondes` dans [slo-temps-reel.yml](../apps/prometheus/rules/slo-temps-reel.yml) (le tableau de bord SRE le lit), les `<= bool 1` de [slo-infra.yml](../apps/prometheus/rules/slo-infra.yml) et des deux panneaux de disponibilité de [slo-infra.json](../apps/grafana/dashboards/sre-pilat/slo-infra.json), `LATENCE_SEUIL` dans [simuler.py](../apps/prometheus/historique/simuler.py), et les textes « 1 s » d'[index.html](../apps/sre-dashboard/static/index.html) |
| Seuils d'alerte | Règle `SLOInfraBudgetBrule` (14,4 sur 1 h et 5 min). Le *SRE Workbook* ajoute souvent une alerte plus lente : burn rate > 6 sur 6 h et 30 min |
| Fenêtre de 30 jours | Règles `ratio_rate30d` et budget (`[30d]`, 43 200 = minutes en 30 jours), rétention `--storage.tsdb.retention.time` dans [app-prometheus.tf](../terraform/app-prometheus.tf) |

Puis redéployez ([méthode](architecture.md#modifier-une-application)). Prometheus et Grafana sont recréés avec leur nouvelle configuration, sans perdre leurs données.

## Fichiers

| Fichier | Rôle |
| --- | --- |
| [apps/prometheus/rules/slo-infra.yml](../apps/prometheus/rules/slo-infra.yml) | SLO global et par catégorie : objectif, table des catégories, SLI, burn rate, budget, alertes `SLOInfraBudgetBrule`, `SLOInfraBudgetEpuise` et `SLOCategorieBudgetEpuise` |
| [apps/prometheus/rules/slo-temps-reel.yml](../apps/prometheus/rules/slo-temps-reel.yml) | Le même SLO calculé toutes les 15 s (séries `slo_tr:*`), lu par le tableau de bord SRE |
| [apps/prometheus/prometheus.yml](../apps/prometheus/prometheus.yml) | Cibles des sondes (jobs `blackbox-http` et `blackbox-tcp`) |
| [apps/grafana/dashboards/sre-pilat/slo-infra.json](../apps/grafana/dashboards/sre-pilat/slo-infra.json) | Tableau de bord « SLO de l'infrastructure » |
| [apps/grafana/dashboards/sre-pilat/slo-categories.json](../apps/grafana/dashboards/sre-pilat/slo-categories.json) | Tableau de bord « SLO par catégorie » |
| [apps/grafana/provisioning/dashboards/dashboards.yaml](../apps/grafana/provisioning/dashboards/dashboards.yaml) | Dossiers SRV-PILAT et SRE Pilat |
| [apps/demo-flask/app.py](../apps/demo-flask/app.py) | Mode panne (`/chaos`) |
| [apps/k6/scenarios/panne.js](../apps/k6/scenarios/panne.js) | Scénario qui active le mode panne : `charge panne api` |
| [terraform/app-prometheus.tf](../terraform/app-prometheus.tf) | Rétention de 100 jours |

---

[Accueil](../README.md) · [Installation](installation.md) · [Architecture](architecture.md) · [Configuration des apps](../apps/README.md) · [Terraform](../terraform/README.md) · [Tests de charge](tests-de-charge.md) · **SLO**
