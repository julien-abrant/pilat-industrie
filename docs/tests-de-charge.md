[Accueil](../README.md) · [Installation](installation.md) · [Architecture](architecture.md) · [Configuration des apps](../apps/README.md) · [Terraform](../terraform/README.md) · **Tests de charge** · [SLO](slo.md) · [Tableau de bord SRE](sre-dashboard.md)

# SRV-PILAT — Tests de charge et de pannes

Ce guide explique comment lancer à la main des tests de charge, de stress et de pannes sur les applications de SRV-PILAT, puis comment lire les résultats.

## Sommaire

- [Principe](#principe)
- [Les outils](#les-outils)
- [Avant de commencer](#avant-de-commencer)
- [Lancer un test de charge](#lancer-un-test-de-charge)
- [Injecter des pannes](#injecter-des-pannes)
- [Recettes pas à pas](#recettes-pas-à-pas)
- [Lire les résultats](#lire-les-résultats)
- [Lancer k6 depuis Windows](#lancer-k6-depuis-windows)
- [Précautions](#précautions)
- [Ajouter une cible ou un scénario](#ajouter-une-cible-ou-un-scénario)

## Principe

```text
            charge (k6)                     toxi (toxiproxy-cli)
                 │                                   │ ajoute / retire des toxiques
                 ▼                                   ▼
        ┌──────────────────────────────────────────────────┐
        │ toxiproxy                                        │
        │  :18080 site-pilat ──► pilat-web:80              │
        │  :15000 demo-flask ──► demo-flask:5000           │
        │  :18090 glpi       ──► glpi:80                   │
        │  :13000 grafana    ──► grafana:3000              │
        └──────────────────────────────────────────────────┘
                 │ métriques                         │ métriques
                 ▼                                   ▼
          Prometheus (remote write)          Prometheus (scrape :8474)
                          └──────► Grafana « Tests de charge »
```

- **k6** génère la charge : des utilisateurs virtuels (VU) qui visitent la cible en boucle.
- **Toxiproxy** se place entre k6 et l'application. Sans toxique il relaie le trafic tel quel. Avec un toxique il dégrade le réseau : latence, débit limité, coupures, connexions qui ne répondent plus.
- Les pannes ne touchent **que le trafic qui passe par un proxy** (ports 1xxxx). Les utilisateurs du site sur le port 80, le portail et les sondes de supervision ne sont pas concernés.
- La charge, en revanche, est bien réelle : un test de stress fait travailler les conteneurs visés et toute la VM.

## Les outils

| Outil | Rôle | Où | Doc de configuration |
| --- | --- | --- | --- |
| Toxiproxy | Proxys et injection de pannes | conteneur `toxiproxy`, API sur le port 8474 | [apps/README.md — toxiproxy](../apps/README.md#toxiproxy-api-8474-proxys-18080-15000-18090-13000) |
| k6 | Générateur de charge | conteneur éphémère lancé par `charge` | [apps/README.md — k6](../apps/README.md#k6-commande-charge) |
| `charge` | Lance un scénario k6 | `/usr/local/bin/charge` ([source](../apps/k6/charge.sh)) | — |
| `toxi` | Pilote Toxiproxy | `/usr/local/bin/toxi` ([source](../apps/toxiproxy/toxi.sh)) | — |
| Grafana | Tableau de bord « SRV-PILAT — Tests de charge » | <http://srv-pilat.mshome.net:3000/d/pilat-charge> | [tests-de-charge.json](../apps/grafana/dashboards/srv-pilat/tests-de-charge.json) |

Les cibles disponibles :

| Cible (`charge … <cible>`) | Proxy Toxiproxy | Application | Pages visitées |
| --- | --- | --- | --- |
| `site` (défaut) | `site-pilat`, port 18080 | pilat-web | `/`, `/styles.css` |
| `api` | `demo-flask`, port 15000 | demo-flask | `/`, `/health`, `/slow` (0,5 à 2 s, exclu du seuil de latence) |
| `glpi` | `glpi`, port 18090 | GLPI | `/` (page de connexion) |
| `grafana` | `grafana`, port 13000 | Grafana | `/api/health`, `/login` |

## Avant de commencer

1. Ouvrez une session dans la VM, depuis le dossier du projet (PowerShell administrateur) :

   ```powershell
   vagrant ssh
   ```

2. Vérifiez que les proxys sont actifs et sans toxique (dernière colonne à 0) :

   ```bash
   toxi list
   ```

3. Ouvrez le tableau de bord Grafana **SRV-PILAT — Tests de charge** dans un navigateur, pour suivre le test en direct.

4. Lancez un test de fumée : il vérifie en 30 s que la cible répond.

   ```bash
   charge fumee site
   ```

## Lancer un test de charge

```bash
charge <scénario> [cible] [options k6...]
```

| Scénario | Profil | Durée | Question à laquelle il répond |
| --- | --- | --- | --- |
| `fumee` | 1 VU | 30 s | La cible répond-elle ? |
| `charge` | montée à 20 VU, palier de 3 min | 5 min | Tient-elle la charge normale ? |
| `stress` | paliers de 50, 100 puis 200 VU | 17 min | À partir de quand se dégrade-t-elle ? |
| `pic` | 10 VU, rafale de 300 VU pendant 1 min | 3 min | Encaisse-t-elle une rafale, revient-elle à la normale ? |
| `endurance` | 30 VU | 34 min | Se dégrade-t-elle avec le temps (mémoire, disque) ? |
| `panne` | Mode panne de demo-flask (503), cible `api` uniquement ; `-e DUREE=… -e TAUX=…` | 5 min | Le SLO de l'infrastructure, celui de la catégorie Applications et leurs alertes réagissent-ils ? (voir [SLO](slo.md#vérifier--casser-lapplication-volontairement)) |

Chaque VU fait une requête puis attend 1 s : 20 VU représentent environ 20 requêtes par seconde.

Exemples :

```bash
charge charge site                          # charge normale sur le site
charge stress api                           # stress de l'API demo-flask
charge pic glpi                             # rafale sur GLPI
charge charge grafana --vus 5 --duration 2m # profil imposé : 5 VU pendant 2 min
DIRECT=1 charge charge site                 # même test sans passer par Toxiproxy
```

- Les options après la cible sont passées à `k6 run` : `--vus`, `--duration`, `--iterations`, `--quiet`… Elles remplacent le profil du scénario.
- **Ctrl+C** arrête le test proprement, avec le résumé.
- Chaque test reçoit un identifiant `<scénario>-<cible>-<date>`, par exemple `stress-api-20261207-143012`. Il sert à filtrer le tableau de bord, et c'est aussi le nom du résumé JSON dans `/var/lib/pilat/k6/`.

**Seuils de réussite.** Ils sont communs à tous les scénarios et définis dans [apps/k6/lib/cibles.js](../apps/k6/lib/cibles.js) :

- 95 % des requêtes (hors `/slow`) en moins de 800 ms ;
- moins de 1 % d'erreurs ;
- plus de 99 % de réponses 2xx/3xx.

Un seuil dépassé n'arrête pas le test : il est marqué ✗ dans le résumé et `charge` sort avec le code 99.

## Injecter des pannes

Un **toxique** est une dégradation appliquée à un proxy. On peut en cumuler plusieurs.

- Le sens `downstream` (par défaut) agit sur les réponses (application → k6), `upstream` (option `-u`) sur les requêtes.
- `--tox 0.3` applique le toxique à 30 % des connexions seulement.

| Panne simulée | Commande |
| --- | --- |
| Latence de 500 ms (± 100 ms) | `toxi toxic add -t latency -a latency=500 -a jitter=100 site-pilat` |
| Lien lent : 100 Ko/s | `toxi toxic add -t bandwidth -a rate=100 site-pilat` |
| Application qui ne répond plus (connexion gardée ouverte) | `toxi toxic add -t timeout -a timeout=0 demo-flask` |
| Connexion coupée après 2 s, sur 20 % des connexions | `toxi toxic add -t timeout -a timeout=2000 --tox 0.2 demo-flask` |
| Connexion réinitialisée (RST) | `toxi toxic add -t reset_peer -a timeout=0 glpi` |
| Réponses découpées en petits paquets | `toxi toxic add -t slicer -a average_size=64 -a delay=10 site-pilat` |
| Connexion fermée après 2 Ko | `toxi toxic add -t limit_data -a bytes=2048 site-pilat` |
| Service totalement coupé | `toxi toggle grafana` (relancer pour rétablir) |

Pour suivre et nettoyer :

```bash
toxi list                                        # proxys, état, nombre de toxiques
toxi inspect site-pilat                          # toxiques d'un proxy, avec leur nom
toxi toxic update -n latency_downstream -a latency=1000 site-pilat   # modifier
toxi toxic remove -n latency_downstream site-pilat                   # retirer
toxi reset                                       # tout retirer, tout réactiver
```

Un toxique sans `-n` est nommé `<type>_<sens>`, par exemple `latency_downstream`.

Vous pouvez ajouter ou retirer des toxiques **pendant** un test, depuis un second terminal (`vagrant ssh` dans une autre fenêtre). On voit alors l'effet en direct dans Grafana.

## Recettes pas à pas

### 1. Mesurer la capacité du site

1. `toxi reset`
2. `charge stress site`
3. Dans Grafana, repérez le palier (50, 100 ou 200 VU) où la latence p95 dépasse 800 ms, ou bien où les erreurs apparaissent. Regardez aussi quel conteneur sature le CPU.
4. Comparez avec `DIRECT=1 charge stress site` pour mesurer le coût du proxy lui-même (normalement négligeable).

### 2. Comportement sous un réseau lent

1. `toxi toxic add -t latency -a latency=300 -a jitter=50 site-pilat`
2. `charge charge site`
3. Attendu : la latence p95 monte d'environ 300 ms, le débit de requêtes par VU baisse et il n'y a pas d'erreurs. Mesure faite sur SRV-PILAT : p95 = 302 ms, 0 erreur.
4. `toxi reset`

### 3. Panne franche pendant une charge

1. Premier terminal : `charge charge api`
2. Second terminal, après une minute : `toxi toggle demo-flask`. Le service devient injoignable.
3. Attendez 30 s, puis `toxi toggle demo-flask` pour rétablir.
4. Attendu : un trou net dans « Requêtes par seconde », un pic d'erreurs, puis un retour à la normale. Le seuil `http_req_failed` est franchi dans le résumé.

### 4. Pannes intermittentes

1. `toxi toxic add -t timeout -a timeout=2000 --tox 0.2 -n coupures site-pilat`
2. `charge charge site`
3. Attendu : des erreurs alors que seules 20 % des connexions sont coupées. k6 réutilise ses connexions (keep-alive) : une connexion coupée fait échouer toutes les requêtes qui l'empruntent. Mesure faite : 43 % d'erreurs en test de fumée.
4. `toxi reset`

### 5. Rafale et retour à la normale

1. `charge pic site`
2. Attendu : la latence monte pendant la minute à 300 VU, puis revient à son niveau initial dans la phase à 10 VU. Si elle ne redescend pas, l'application garde des séquelles (files d'attente, mémoire).

### 6. Endurance

1. `charge endurance api`
2. Suivez la courbe « Mémoire des conteneurs visés » : elle doit se stabiliser. Si elle monte sans cesse, c'est une fuite mémoire.

## Lire les résultats

**Le résumé de fin de test** (dans le terminal) donne pour chaque métrique la moyenne, la médiane, p90/p95 et le maximum, puis l'état des seuils (✓ / ✗). Les plus utiles :

| Métrique | Sens |
| --- | --- |
| `http_req_duration` | Temps de réponse complet d'une requête |
| `http_req_failed` | Part des requêtes en erreur (statut ≥ 400 ou échec réseau) |
| `http_reqs` | Nombre total de requêtes et débit moyen |
| `checks` | Part des vérifications réussies (statut 2xx/3xx) |
| `vus` | Utilisateurs virtuels actifs |

**Le résumé JSON** est gardé dans `/var/lib/pilat/k6/<identifiant>.json`, par exemple pour comparer deux tests :

```bash
ls -lt /var/lib/pilat/k6/
jq '.metrics.http_req_duration["p(95)"]' /var/lib/pilat/k6/charge-site-*.json   # jq : sudo apt install jq
```

**Le tableau de bord Grafana** [SRV-PILAT — Tests de charge](http://srv-pilat.mshome.net:3000/d/pilat-charge) (dossier SRV-PILAT) se rafraîchit toutes les 10 s :

| Panneau | Ce qu'il montre |
| --- | --- |
| Utilisateurs virtuels, Requêtes par seconde, Latence p95, Taux d'erreurs | État instantané du test |
| Utilisateurs virtuels et requêtes par seconde | Le profil de charge et ce que la cible absorbe |
| Latence par route (p95, p99) | Temps de réponse par page |
| Réponses par statut HTTP | Apparition des 4xx/5xx |
| Toxiproxy : débit par proxy | Trafic réellement relayé, effet des toxiques de débit |
| CPU / Mémoire des conteneurs visés | Le conteneur qui sature |
| SRV-PILAT : CPU et charge | La VM elle-même |

La liste **Test** en haut filtre sur un ou plusieurs identifiants de test. Les métriques k6 n'existent que pendant les tests : choisissez une période qui les couvre.

Les autres tableaux de bord restent utiles pendant un test : **Infrastructure** pour la VM, et **Applications** pour les traces et les logs de demo-flask (Tempo, Loki).

## Lancer k6 depuis Windows

Les proxys sont publiés sur la VM. On peut donc charger SRV-PILAT depuis le poste Windows, par exemple pour inclure le réseau Hyper-V dans la mesure :

```powershell
winget install GrafanaLabs.k6
```

```powershell
k6 run -e BASE=http://srv-pilat.mshome.net:18080 --vus 10 --duration 1m script.js
```

Les scénarios du dossier [apps/k6/](../apps/k6/) visent les noms internes (`toxiproxy:18080`) : depuis Windows, écrivez un script qui utilise vos propres URL. Les toxiques se pilotent alors par l'API, par exemple `curl.exe -X POST http://srv-pilat.mshome.net:8474/reset`.

## Précautions

- **La VM a 4 vCPU et 8 Go.** k6 tourne sur la même machine que les applications : au-delà de quelques centaines de VU, c'est la VM entière qui sature, k6 compris. Le stress de 200 VU est un bon maximum.
- **Les alertes peuvent se déclencher** pendant un stress : `CPUElevee`, `SiteLent`, et des mails dans Mailpit. C'est attendu : c'est aussi une façon de vérifier la chaîne d'alerte.
- **Toujours finir par `toxi reset`.** Un toxique oublié fausse les tests suivants. Les toxiques ne survivent pas au redémarrage du conteneur toxiproxy.
- **GLPI et Grafana** sont plus lourds que le site : commencez par `charge fumee`, puis `charge charge`, avant un stress.
- Le test `endurance` remplit Prometheus et Loki plus que d'habitude (Prometheus garde 100 jours, Loki 7 jours).

## Ajouter une cible ou un scénario

**Une nouvelle cible**, par exemple Uptime Kuma :

1. Ajoutez un proxy dans [apps/toxiproxy/config/toxiproxy.json](../apps/toxiproxy/config/toxiproxy.json) : `{ "name": "uptime-kuma", "listen": "0.0.0.0:13001", "upstream": "uptime-kuma:3001", "enabled": true }`.
2. Publiez le port dans [terraform/app-toxiproxy.tf](../terraform/app-toxiproxy.tf) (`ports`).
3. Ajoutez la cible dans `CIBLES`, dans [apps/k6/lib/cibles.js](../apps/k6/lib/cibles.js).
4. Redéployez (voir [Architecture — Modifier une application](architecture.md#modifier-une-application)).

**Un nouveau scénario** : copiez un fichier de [apps/k6/scenarios/](../apps/k6/scenarios/) sous un nouveau nom, puis adaptez `stages`. Il est aussitôt disponible sous ce nom : `charge <nom> <cible>`. La [documentation de k6](https://grafana.com/docs/k6/latest/) décrit les autres options (`scenarios`, `thresholds`, exécuteurs à débit constant…).

---

[Accueil](../README.md) · [Installation](installation.md) · [Architecture](architecture.md) · [Configuration des apps](../apps/README.md) · [Terraform](../terraform/README.md) · **Tests de charge** · [SLO](slo.md)
