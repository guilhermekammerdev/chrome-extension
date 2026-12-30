#Requires -Version 5.1
#Requires -RunAsAdministrator
# Stops the SOC and lifts every block it created. History and settings stay unless -RemoveData is given.
param([switch]$RemoveData)
$ErrorActionPreference = 'Stop'
$taskName = 'SOC Local'
if (Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue) {
    Stop-ScheduledTask -TaskName $taskName
    Unregister-ScheduledTask -TaskName $taskName -Confirm:$false
}
Get-NetFirewallRule -Group 'SOC-Local' -ErrorAction SilentlyContinue | Remove-NetFirewallRule
$app = Join-Path $env:ProgramFiles 'SOC'
if (Test-Path $app) { Remove-Item $app -Recurse -Force }
$data = Join-Path $env:ProgramData 'SOC'
if ($RemoveData -and (Test-Path $data)) { Remove-Item $data -Recurse -Force }
Write-Host 'SOC removed and its firewall rules deleted.'
