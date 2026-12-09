[Accueil](../README.md) · **Installation** · [Architecture](architecture.md) · [Configuration des apps](../apps/README.md) · [Terraform](../terraform/README.md) · [Tests de charge](tests-de-charge.md) · [SLO](slo.md) · [Tableau de bord SRE](sre-dashboard.md)

# Installer Vagrant avec Hyper-V sous Windows 11

Ce guide prépare le poste. Une fois Hyper-V et Vagrant en place, SRV-PILAT se crée avec `vagrant up` depuis `C:\Users\Julien\Vagrant` : voir l'[architecture](architecture.md#hôte-et-vm).

## Sommaire

- [Prérequis](#prérequis)
- [Étape 1 — Activer Hyper-V](#étape-1--activer-hyper-v)
- [Étape 2 — Installer Vagrant](#étape-2--installer-vagrant)
- [Étape 3 — Choisir le réseau des VMs](#étape-3--choisir-le-réseau-des-vms)
- [Étape 4 — Déployer une première VM](#étape-4--déployer-une-première-vm)
- [Étape 5 — Commandes du quotidien](#étape-5--commandes-du-quotidien)
- [Dépannage](#dépannage)

## Prérequis

Hyper-V ne fonctionne que sur Windows 11 Pro, Entreprise ou Éducation, avec la virtualisation activée dans le BIOS/UEFI. Vérifiez chaque point avant de commencer.

| Exigence | Comment vérifier |
| --- | --- |
| Windows 11 Pro / Entreprise / Éducation | `winver` (Famille = Hyper-V indisponible) |
| CPU 64 bits avec SLAT (Intel VT-x + EPT, AMD-V + RVI) | `systeminfo`, section « Configuration requise pour Hyper-V » |
| Virtualisation activée dans le BIOS/UEFI | Gestionnaire des tâches > Performances > Processeur : « Virtualisation : Activé » |
| Compte administrateur local | Nécessaire pour activer Hyper-V et lancer Vagrant |
| RAM : 16 Go conseillés | 2 à 4 Go par VM Linux, plus pour Windows (SRV-PILAT en prend 8) |
| Disque : 20 Go libres minimum | Une box Linux pèse 1 à 3 Go, une box Windows 10 à 20 Go |

Toutes les commandes de ce guide se lancent dans **PowerShell en tant qu'administrateur** (clic droit sur Terminal > Exécuter en tant qu'administrateur).

## Étape 1 — Activer Hyper-V

Une seule commande active Hyper-V et ses outils PowerShell, puis un redémarrage est obligatoire.

1. Activez la fonctionnalité (inclut le module PowerShell Hyper-V et la console de gestion) :

   ```powershell
   Enable-WindowsOptionalFeature -Online -FeatureName Microsoft-Hyper-V -All
   ```

2. Répondez `Y` pour redémarrer (ou lancez `Restart-Computer`).
3. Après le redémarrage, vérifiez que l'état est `Enabled` :

   ```powershell
   Get-WindowsOptionalFeature -Online -FeatureName Microsoft-Hyper-V
   ```

4. Vérifiez que le commutateur réseau par défaut existe (il doit afficher `Default Switch`) :

   ```powershell
   Get-VMSwitch
   ```

Alternative graphique : `optionalfeatures.exe` > cocher **Hyper-V** (avec ses deux sous-dossiers) > OK > redémarrer.

## Étape 2 — Installer Vagrant

Vagrant s'installe avec winget, puis on fixe Hyper-V comme fournisseur par défaut pour ne pas avoir à le préciser à chaque commande.

1. Installez Vagrant :

   ```powershell
   winget install --id Hashicorp.Vagrant -e
   ```

   Sans winget : téléchargez le MSI AMD64 sur [developer.hashicorp.com/vagrant/install](https://developer.hashicorp.com/vagrant/install) et lancez-le.

2. Redémarrez Windows (l'installeur le demande pour mettre à jour le PATH).
3. Ouvrez un nouveau PowerShell administrateur et vérifiez :

   ```powershell
   vagrant --version
   ```

4. Définissez Hyper-V comme fournisseur par défaut pour votre utilisateur :

   ```powershell
   [Environment]::SetEnvironmentVariable("VAGRANT_DEFAULT_PROVIDER", "hyperv", "User")
   ```

5. Facultatif, pour lancer Vagrant sans terminal administrateur : ajoutez votre compte au groupe « Administrateurs Hyper-V » (SID universel, fonctionne en français comme en anglais), puis déconnectez-vous et reconnectez-vous :

   ```powershell
   Add-LocalGroupMember -SID "S-1-5-32-578" -Member $env:USERNAME
   ```

   Certaines opérations (dossiers partagés SMB) demandent quand même un terminal administrateur. Ce poste n'utilise pas cette option : Vagrant s'y lance depuis un terminal administrateur.

## Étape 3 — Choisir le réseau des VMs

Le fournisseur Hyper-V de Vagrant ignore les IP fixes du Vagrantfile : il branche la VM sur un commutateur Hyper-V, choisi par l'option `bridge`. Le `Default Switch` suffit pour débuter, et c'est celui qu'utilise SRV-PILAT.

| Commutateur | Accès Internet | VM joignable depuis | IP | Quand l'utiliser |
| --- | --- | --- | --- | --- |
| Default Switch (NAT, déjà présent) | Oui | Votre PC uniquement | DHCP, change après redémarrage de Windows | Labo local, tests |
| Commutateur externe (pont) | Oui | Tout le réseau local | DHCP de votre box/entreprise | VM accessible par d'autres postes |

Pour créer un commutateur externe :

1. Repérez le nom de votre carte réseau active :

   ```powershell
   Get-NetAdapter | Where-Object Status -eq 'Up'
   ```

2. Créez le commutateur (remplacez `Ethernet` par le nom trouvé) :

   ```powershell
   New-VMSwitch -Name "ExternalSwitch" -NetAdapterName "Ethernet" -AllowManagementOS $true
   ```

3. Utilisez ensuite `bridge: "ExternalSwitch"` dans le Vagrantfile.

La création coupe le réseau du PC quelques secondes. Sur Wi-Fi le pont fonctionne mal ; préférez une carte Ethernet. Sur un poste d'entreprise, le pont peut être bloqué par la politique réseau (802.1X, filtrage MAC).

## Étape 4 — Déployer une première VM

Un dossier, un Vagrantfile et `vagrant up` suffisent ; la première fois, Vagrant télécharge la box (1 à 3 Go). Cet exemple crée une VM de test ; le [`Vagrantfile`](../Vagrantfile) de SRV-PILAT suit le même modèle avec Debian 12 et des provisioners.

1. Créez un dossier de projet :

   ```powershell
   mkdir C:\vagrant\vm-test; cd C:\vagrant\vm-test
   ```

2. Créez un fichier nommé `Vagrantfile` (sans extension) avec ce contenu :

   ```ruby
   Vagrant.configure("2") do |config|
     config.vm.box      = "generic/ubuntu2204"   # box compatible Hyper-V
     config.vm.hostname = "vm-test"
     config.vm.network "public_network", bridge: "Default Switch"
     config.vm.synced_folder ".", "/vagrant", disabled: true

     config.vm.provider "hyperv" do |h|
       h.vmname       = "vm-test"
       h.cpus         = 2
       h.memory       = 2048   # Mo au démarrage
       h.maxmemory    = 4096   # Mo max (mémoire dynamique)
       h.linked_clone = true   # disque différentiel : création rapide
     end
   end
   ```

3. Lancez la VM :

   ```powershell
   vagrant up --provider=hyperv
   ```

4. Connectez-vous en SSH :

   ```powershell
   vagrant ssh
   ```

5. Vérifiez dans le Gestionnaire Hyper-V (`virtmgmt.msc`) que la VM `vm-test` tourne.

N'utilisez que des boxes publiées pour le fournisseur `hyperv` : filtrez par fournisseur sur [le catalogue HashiCorp](https://portal.cloud.hashicorp.com/vagrant/discover). Exemples : `generic/ubuntu2204`, `generic/debian12`, `gusztavvargadr/windows-11`. Le dossier partagé est désactivé ici car, sur Hyper-V, il passe par SMB et demande vos identifiants Windows.

## Étape 5 — Commandes du quotidien

Ces commandes se lancent depuis le dossier qui contient le Vagrantfile, sauf `vagrant global-status`. Les commandes propres à SRV-PILAT (redéploiement, Terraform, kuma-sync) sont dans l'[architecture](architecture.md#commandes-courantes).

| Commande | Effet |
| --- | --- |
| `vagrant up` | Crée ou démarre la VM |
| `vagrant ssh` | Ouvre un shell dans la VM |
| `vagrant status` | État de la VM du dossier |
| `vagrant global-status --prune` | Toutes les VMs Vagrant du PC |
| `vagrant halt` | Arrête la VM proprement |
| `vagrant suspend` / `vagrant resume` | Met en pause / reprend |
| `vagrant reload --provision` | Redémarre et réapplique la config |
| `vagrant snapshot save avant-test` | Crée un point de restauration |
| `vagrant snapshot restore avant-test` | Revient au point de restauration |
| `vagrant destroy -f` | Supprime la VM et ses disques |
| `vagrant box list` / `vagrant box update` | Liste / met à jour les boxes téléchargées |
| `vagrant box prune` | Supprime les anciennes versions de boxes |

## Dépannage

La plupart des échecs viennent des droits administrateur, d'une box non compatible Hyper-V ou du réseau.

| Symptôme | Cause probable | Solution |
| --- | --- | --- |
| « requires administrator privileges » | Terminal non élevé | Relancer PowerShell en administrateur, ou ajouter le compte au groupe Administrateurs Hyper-V (étape 2) |
| « Hyper-V cmdlets for PowerShell are not available » | Module PowerShell Hyper-V absent | Relancer la commande de l'étape 1 avec `-All`, puis redémarrer |
| « The box … doesn't support the provider » | Box publiée pour VirtualBox seulement | Choisir une box listée pour `hyperv` |
| Bloqué sur « Waiting for the machine to report its IP address » | Mauvais commutateur, ou démon Hyper-V absent dans la VM | Vérifier `bridge:` ; sur Linux, installer `linux-cloud-tools` (Ubuntu) ou `hyperv-daemons` (RHEL) |
| « Hyper-V n'est pas en cours d'exécution » au démarrage de la VM | Hyperviseur désactivé au boot | `bcdedit /set hypervisorlaunchtype auto`, puis redémarrer |
| Option Hyper-V grisée ou absente | Windows Famille, ou virtualisation coupée dans le BIOS | Activer VT-x/AMD-V dans l'UEFI ; passer en édition Pro |
| VirtualBox ou VMware lent ou en échec | Cohabitation avec l'hyperviseur Windows | Utiliser des versions récentes (VirtualBox 7, VMware 17) ou rester sur Hyper-V |
| Demande d'identifiants SMB à `vagrant up` | Dossier partagé activé | Le désactiver (étape 4) ou utiliser `type: "rsync"` |
| `vagrant ssh` demande un mot de passe | Droits de la clé privée trop ouverts | Géré par le trigger `fix_key` du Vagrantfile (voir [Clé SSH](architecture.md#clé-ssh)) |
| Le site ou un outil met une vingtaine de secondes à s'ouvrir (ou n'aboutit pas), alors que la VM répond vite | `srv-pilat.mshome.net` pointe vers deux adresses : celle de la VM et une ancienne (bail DHCP d'avant un `vagrant destroy` ou un redémarrage). Le navigateur essaie d'abord l'ancienne, attend, puis passe à la bonne | `Resolve-DnsName srv-pilat.mshome.net` montre deux adresses ; la bonne est celle de `ip -4 -br addr show eth0` dans la VM. Dans un PowerShell administrateur, retirer l'ancienne ligne de `C:\Windows\System32\drivers\etc\hosts.ics` (DNS du commutateur Hyper-V), puis `ipconfig /flushdns` |

---

[Accueil](../README.md) · **Installation** · [Architecture](architecture.md) · [Configuration des apps](../apps/README.md) · [Terraform](../terraform/README.md) · [Tests de charge](tests-de-charge.md) · [SLO](slo.md)
