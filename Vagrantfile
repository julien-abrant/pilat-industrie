# -*- mode: ruby -*-
# SRV-PILAT : VM Debian 12 (Bookworm) sur Hyper-V, Docker + Terraform.
# Terraform, dans la VM, déploie les applications (apps/) décrites dans terraform/.
# Lancer depuis un PowerShell administrateur :  vagrant up
# Redéployer les applications :  vagrant provision --provision-with apps-clean,apps-upload,apps-upload-tf,apps-deploy

VM_NAME   = "SRV-PILAT"
VM_HOST   = "srv-pilat"
VM_CPUS   = 4
VM_RAM    = 8192   # Mo, mémoire fixe (pile d'observabilité + GLPI)
VM_SWITCH = "Default Switch"   # ou le nom d'un commutateur externe

Vagrant.configure("2") do |config|
  config.vm.box      = "generic/debian12"   # seule box Debian publiée pour Hyper-V
  config.vm.hostname = VM_HOST

  # Sur Hyper-V, le réseau se choisit par commutateur (les IP fixes sont ignorées)
  config.vm.network "public_network", bridge: VM_SWITCH

  # Dossier partagé désactivé : sur Hyper-V il passe par SMB et demande vos identifiants Windows
  config.vm.synced_folder ".", "/vagrant", disabled: true

  config.vm.provider "hyperv" do |h|
    h.vmname       = VM_NAME
    h.cpus         = VM_CPUS
    h.memory       = VM_RAM
    h.maxmemory    = VM_RAM
    h.linked_clone = true
    h.enable_virtualization_extensions = false
  end

  # Clé SSH : sous Windows elle hérite de droits trop larges et OpenSSH l'ignore
  # (demande de mot de passe). On les restreint à chaque démarrage et avant chaque ssh.
  fix_key = 'icacls .vagrant\machines\default\hyperv\private_key /inheritance:r /grant:r "${env:USERNAME}:F" "*S-1-5-18:F" "*S-1-5-32-544:F"'
  config.trigger.after [:up, :reload, :provision] do |t|
    t.name = "Droits de la clé SSH"
    t.run  = { inline: fix_key }
  end
  config.trigger.before :ssh do |t|
    t.name = "Droits de la clé SSH"
    t.run  = { inline: fix_key }
  end

  # 1. Socle : Docker Engine, puis Terraform (dépôts officiels)
  config.vm.provision "docker-install",    type: "shell", path: "provision/install-docker.sh"
  config.vm.provision "terraform-install", type: "shell", path: "provision/install-terraform.sh"

  # 2. Applications : sources copiées par SSH, puis déployées par Terraform dans la VM
  config.vm.provision "apps-clean",      type: "shell", inline: "rm -rf /tmp/pilat && install -d -o vagrant -g vagrant /tmp/pilat"
  config.vm.provision "apps-upload",     type: "file",  source: "apps",      destination: "/tmp/pilat/apps"
  config.vm.provision "apps-upload-tf",  type: "file",  source: "terraform", destination: "/tmp/pilat/terraform"
  config.vm.provision "apps-deploy",     type: "shell", path: "provision/deploy-apps.sh"
end
