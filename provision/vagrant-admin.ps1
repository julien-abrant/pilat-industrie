# Lance une commande vagrant dans le dossier du projet et journalise la sortie (à exécuter en administrateur).
# Exemple : pwsh -File provision\vagrant-admin.ps1 provision --provision-with terraform-install
param([Parameter(ValueFromRemainingArguments = $true)][string[]]$VagrantArgs)
Set-Location (Join-Path $PSScriptRoot "..")
$log = Join-Path (Get-Location) "vagrant-admin.log"
& "C:\Program Files\Vagrant\bin\vagrant.exe" @VagrantArgs *>&1 | Tee-Object -FilePath $log
"EXIT=$LASTEXITCODE" | Tee-Object -FilePath $log -Append
