#Requires -Version 5.1
# Reads selected Windows events and writes one JSON object per line to stdout.
# stdin: JSON object with the last RecordId per channel. ASCII only: PowerShell 5.1 misreads UTF-8 without BOM.
param([int]$IntervalSeconds = 5, [switch]$FlushHttpLog, [switch]$Once)

Set-StrictMode -Version 2.0
$ErrorActionPreference = 'Stop'
$utf8 = New-Object System.Text.UTF8Encoding $false
# Raw streams: a SYSTEM task has no console, so [Console]::OutputEncoding may fail.
$stdout = New-Object System.IO.StreamWriter ([Console]::OpenStandardOutput()), $utf8
$stdout.AutoFlush = $true
$stdin = New-Object System.IO.StreamReader ([Console]::OpenStandardInput()), $utf8

function Send-Message($Object) {
    # Throws when the parent process is gone, which ends this script.
    $stdout.WriteLine((ConvertTo-Json -InputObject $Object -Compress -Depth 4))
}

function Get-EventRecords([hashtable]$Arguments) {
    try { @(Get-WinEvent @Arguments -ErrorAction Stop) }
    catch {
        if ($_.FullyQualifiedErrorId -like 'NoMatchingEventsFound*') { return }
        throw
    }
}

function Get-EventFields($Record) {
    $fields = @{}
    $xml = [xml]$Record.ToXml()
    foreach ($node in $xml.SelectNodes("/*/*[local-name()='EventData']/*[local-name()='Data']")) {
        $name = $node.GetAttribute('Name')
        if ($name) { $fields[$name] = $node.InnerText }
    }
    foreach ($node in $xml.SelectNodes("/*/*[local-name()='UserData']/*/*")) { $fields[$node.LocalName] = $node.InnerText }
    $fields
}

function Test-Relevant($Record) {
    if ($Record.Id -ne 4688) { return $true }
    # ParentProcessName is the 14th field. Filter here to avoid parsing every process creation.
    if ($Record.Properties.Count -lt 14) { return $false }
    [string]$Record.Properties[13].Value -match '\\(w3wp|httpd|nginx|php|php-cgi|dotnet|java|tomcat\d*)\.exe$'
}

$channels = [ordered]@{
    'Security' = 1102, 4624, 4625, 4688, 4698, 4720, 4728, 4732, 4740, 4756
    'System' = 104, 7045
    'Microsoft-Windows-Windows Defender/Operational' = 1116, 1117, 5001, 5010, 5012
}
$optional = 'Microsoft-Windows-Windows Defender/Operational'

$cursors = @{}
$saved = $stdin.ReadToEnd()
if ($saved) { (ConvertFrom-Json $saved).PSObject.Properties | ForEach-Object { $cursors[$_.Name] = [long]$_.Value } }

$batch = 500
do {
    $problems = @()
    if ($FlushHttpLog) {
        # IIS buffers its log for up to a minute; this shortens detection time.
        try { & "$env:SystemRoot\System32\netsh.exe" http flush logbuffer | Out-Null } catch { $problems += "netsh: $($_.Exception.Message)" }
    }
    foreach ($channel in $channels.Keys) {
        try {
            $newest = @(Get-EventRecords @{ LogName = $channel; MaxEvents = 1 })
            if ($newest.Count -eq 0) { continue }
            $head = [long]$newest[0].RecordId
            if (-not $cursors.ContainsKey($channel)) {
                $cursors[$channel] = $head # first run: start from now
                Send-Message @{ type = 'cursor'; channel = $channel; recordId = $head }
                continue
            }
            if ($head -lt $cursors[$channel]) { $cursors[$channel] = [long]0 } # log was recreated
            $ids = ($channels[$channel] | ForEach-Object { "EventID=$_" }) -join ' or '
            while ($cursors[$channel] -lt $head) {
                $xpath = "*[System[($ids) and EventRecordID > $($cursors[$channel]) and EventRecordID <= $head]]"
                $records = @(Get-EventRecords @{ LogName = $channel; FilterXPath = $xpath; MaxEvents = $batch; Oldest = $true })
                foreach ($record in $records) {
                    if (-not (Test-Relevant $record)) { continue }
                    Send-Message @{
                        type = 'event'; channel = $channel; id = $record.Id; provider = $record.ProviderName
                        time = $record.TimeCreated.ToUniversalTime().ToString('o'); data = (Get-EventFields $record)
                    }
                }
                if ($records.Count -lt $batch) { $cursors[$channel] = $head }
                else { $cursors[$channel] = [long]$records[-1].RecordId }
                Send-Message @{ type = 'cursor'; channel = $channel; recordId = $cursors[$channel] }
            }
        }
        catch [System.IO.IOException] { throw }
        catch {
            if ($channel -ne $optional) { $problems += "${channel}: $($_.Exception.Message)" }
        }
    }
    Send-Message @{ type = 'heartbeat'; errors = @($problems) }
    if (-not $Once) { Start-Sleep -Seconds $IntervalSeconds }
} until ($Once)
