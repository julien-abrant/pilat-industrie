# Passe SRV-PILAT à 8 Go / 4 vCPU puis redéploie toutes les apps (à lancer en administrateur).
Set-Location (Join-Path $PSScriptRoot "..")
$log = Join-Path (Get-Location) "vagrant-admin.log"
$vagrant = "C:\Program Files\Vagrant\bin\vagrant.exe"
Start-Transcript -Path $log -Force | Out-Null

& $vagrant halt
Set-VMProcessor -VMName "SRV-PILAT" -Count 4
Set-VMMemory -VMName "SRV-PILAT" -DynamicMemoryEnabled $false -StartupBytes 8GB
Get-VM "SRV-PILAT" | Format-Table Name, ProcessorCount, @{n = "RAM Go"; e = { $_.MemoryStartup / 1GB } } -AutoSize
& $vagrant up --provision
Write-Host "EXIT=$LASTEXITCODE"

Stop-Transcript | Out-Null
