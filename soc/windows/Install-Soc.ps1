#Requires -Version 5.1
#Requires -RunAsAdministrator
<#
.SYNOPSIS
Installs or updates the local SOC. It starts in observe mode and blocks nothing.
.PARAMETER NeverBlock
Addresses or ranges that must never be blocked (your office, VPN, monitoring, payment webhooks).
.PARAMETER ConfigureAudit
Enables the Windows audit settings the detections need, including process command lines.
#>
param(
    [string]$IisLogPath = "$env:SystemDrive\inetpub\logs\LogFiles",
    [string[]]$WebRoot = @("$env:SystemDrive\inetpub\wwwroot"),
    [string[]]$NeverBlock = @(),
    [switch]$ConfigureAudit
)
Set-StrictMode -Version 2.0
$ErrorActionPreference = 'Stop'
$taskName = 'SOC Local'
$source = Split-Path -Parent $PSScriptRoot
$app = Join-Path $env:ProgramFiles 'SOC'
$data = Join-Path $env:ProgramData 'SOC'
$config = Join-Path $data 'config.json'

function Invoke-Native([string]$File, [string[]]$Arguments) {
    $output = & $File @Arguments
    if ($LASTEXITCODE -ne 0) { throw "$File failed with code $LASTEXITCODE" }
    $output
}

$node = Get-Command node.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1 | ForEach-Object { $_.Source }
if (-not $node) { throw 'Node.js 22.13 or later was not found. Install the LTS version from https://nodejs.org.' }
# The task runs as SYSTEM: a node.exe that ordinary users can replace would give them full control.
if (-not $node.StartsWith("$env:ProgramFiles\", [StringComparison]::OrdinalIgnoreCase)) { throw "Node.js must be installed under $env:ProgramFiles (found: $node)." }
$version = [version](Invoke-Native $node @('-p', 'process.versions.node'))
if ($version -lt [version]'22.13.0') { throw "Node.js 22.13 or later is required (found: $version)." }

if (Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue) { Stop-ScheduledTask -TaskName $taskName }

New-Item -ItemType Directory -Force -Path $app, $data | Out-Null
foreach ($folder in 'src', 'public', 'windows') {
    $target = Join-Path $app $folder
    if (Test-Path $target) { Remove-Item $target -Recurse -Force }
    Copy-Item (Join-Path $source $folder) $target -Recurse
}
Copy-Item (Join-Path $source 'package.json') $app -Force

# SIDs instead of names, which change with the Windows language. Only SYSTEM and Administrators get access.
$icacls = "$env:SystemRoot\System32\icacls.exe"
Invoke-Native $icacls @($data, '/setowner', '*S-1-5-32-544', '/T', '/Q') | Out-Null
Invoke-Native $icacls @($data, '/inheritance:r', '/grant:r', '*S-1-5-18:(OI)(CI)F', '*S-1-5-32-544:(OI)(CI)F', '/Q') | Out-Null

if (-not (Test-Path $config)) {
    $logs = @()
    if (Test-Path $IisLogPath) { $logs += @{ type = 'iis'; path = $IisLogPath } }
    else { Write-Warning "IIS logs not found at $IisLogPath. Edit webLogs in $config." }
    $roots = @($WebRoot | Where-Object { Test-Path $_ })
    if ($roots.Count -eq 0) { Write-Warning "No site folder found. Edit webRoots in $config." }
    $settings = [ordered]@{
        mode = 'observe'; dataDir = (Join-Path $data 'data')
        dashboard = @{ host = '127.0.0.1'; port = 8787 }
        webLogs = $logs; webRoots = $roots; neverBlock = @($NeverBlock); trustedProxies = @(); loginPaths = @()
        notify = @{ url = ''; format = 'slack'; minSeverity = 'high' }
    }
    [IO.File]::WriteAllText($config, (ConvertTo-Json -InputObject $settings -Depth 5))
}
$main = Join-Path $app 'src\main.js'
Invoke-Native $node @($main, '--config', $config, '--check') | Out-Null

if ($ConfigureAudit) {
    $auditpol = "$env:SystemRoot\System32\auditpol.exe"
    $subcategories = @(
        '{0CCE9215-69AE-11D9-BED3-505054503030}', # Logon
        '{0CCE9217-69AE-11D9-BED3-505054503030}', # Account Lockout
        '{0CCE922B-69AE-11D9-BED3-505054503030}', # Process Creation
        '{0CCE9235-69AE-11D9-BED3-505054503030}', # User Account Management
        '{0CCE9237-69AE-11D9-BED3-505054503030}', # Security Group Management
        '{0CCE9227-69AE-11D9-BED3-505054503030}'  # Other Object Access (scheduled tasks)
    )
    foreach ($id in $subcategories) { Invoke-Native $auditpol @('/set', "/subcategory:$id", '/success:enable', '/failure:enable') | Out-Null }
    $key = 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Policies\System\Audit'
    if (-not (Test-Path $key)) { New-Item $key -Force | Out-Null }
    Set-ItemProperty $key -Name ProcessCreationIncludeCmdLine_Enabled -Value 1 -Type DWord
    if ((Get-WinEvent -ListLog Security).MaximumSizeInBytes -lt 256MB) {
        Invoke-Native "$env:SystemRoot\System32\wevtutil.exe" @('sl', 'Security', '/ms:268435456') | Out-Null
    }
}
else { Write-Warning 'Audit policy was not changed. Without -ConfigureAudit some Windows detections may stay silent.' }

$token = $null
if (-not (Test-Path (Join-Path $data 'data\token.sha256'))) { $token = Invoke-Native $node @($main, '--config', $config, '--new-token') }

$action = New-ScheduledTaskAction -Execute $node -Argument "`"$main`" --config `"$config`"" -WorkingDirectory $app
# The repeating trigger restarts the SOC if it stops; IgnoreNew prevents a second copy.
$triggers = @(
    (New-ScheduledTaskTrigger -AtStartup),
    (New-ScheduledTaskTrigger -Once -At (Get-Date) -RepetitionInterval (New-TimeSpan -Minutes 1))
)
$principal = New-ScheduledTaskPrincipal -UserId 'S-1-5-18' -LogonType ServiceAccount -RunLevel Highest
# Zero disables the default three-day execution limit.
$options = New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -ExecutionTimeLimit ([TimeSpan]::Zero) -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $triggers -Principal $principal -Settings $options -Force | Out-Null
Start-ScheduledTask -TaskName $taskName

$settingsNow = Get-Content $config -Raw -Encoding UTF8 | ConvertFrom-Json
Write-Host "SOC installed. Dashboard (open on this server): http://127.0.0.1:$($settingsNow.dashboard.port)"
Write-Host "Mode: $($settingsNow.mode). Settings: $config"
if ($token) { Write-Host "Dashboard token (shown only once, keep it safe): $token" }
