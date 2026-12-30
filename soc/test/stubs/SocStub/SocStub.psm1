# Imitates the Windows cmdlets used by the SOC, so the scripts can run on Linux. State lives in $env:SOC_STUB_DIR.
$file = Join-Path $env:SOC_STUB_DIR 'firewall.json'
function Read-Rules { if (Test-Path $file) { ConvertFrom-Json (Get-Content $file -Raw) -AsHashtable } else { @{} } }
function Save-Rules($Rules) { Set-Content $file (ConvertTo-Json $Rules -Depth 4) }
function Get-NetFirewallRule { [CmdletBinding()] param($Group) (Read-Rules).Keys | ForEach-Object { [pscustomobject]@{ Name = $_ } } }
function New-NetFirewallRule { [CmdletBinding()] param($Name, $DisplayName, $Group, $Direction, $Action, $Profile, $RemoteAddress) $r = Read-Rules; $r[$Name] = @($RemoteAddress); Save-Rules $r; 'created' }
function Set-NetFirewallRule { [CmdletBinding()] param($Name, $RemoteAddress, $Enabled, $Action, $Direction, $Profile) $r = Read-Rules; $r[$Name] = @($RemoteAddress); Save-Rules $r }
function Remove-NetFirewallRule { [CmdletBinding()] param($Name) $r = Read-Rules; $r.Remove($Name); Save-Rules $r }
function Get-NetFirewallProfile { [CmdletBinding()] param($PolicyStore) [pscustomobject]@{ Name = 'Public'; Enabled = $true; AllowLocalFirewallRules = 'NotConfigured' } }
function Get-WinEvent {
    [CmdletBinding()] param($LogName, $MaxEvents, $FilterXPath, [switch]$Oldest)
    $all = @(Get-ChildItem (Join-Path $env:SOC_STUB_DIR 'events') -Filter *.xml | Sort-Object { [int]$_.BaseName } | ForEach-Object {
        $xml = Get-Content $_ -Raw; $x = ([xml]$xml).Event
        $props = @($x.SelectNodes("//*[local-name()='Data']") | ForEach-Object { [pscustomobject]@{ Value = $_.InnerText } })
        $o = [pscustomobject]@{ RecordId = [long]$_.BaseName; Id = [int]$x.System.EventID; Channel = $x.System.Channel; ProviderName = $x.System.Provider.Name; TimeCreated = [datetime]$x.System.TimeCreated.SystemTime; Properties = $props }
        $o | Add-Member -MemberType ScriptMethod -Name ToXml -Value { $xml }.GetNewClosure() -PassThru
    } | Where-Object Channel -eq $LogName)
    if ($FilterXPath) {
        if ($FilterXPath -notmatch 'EventRecordID > (\d+) and EventRecordID <= (\d+)') { throw 'unexpected xpath' }
        $from = [long]$Matches[1]; $to = [long]$Matches[2]
        $all = @($all | Where-Object { $_.RecordId -gt $from -and $_.RecordId -le $to -and $FilterXPath -match "EventID=$($_.Id)\b" })
    }
    elseif (-not $Oldest) { [array]::Reverse($all) }
    if ($all.Count -eq 0) { Write-Error 'none' -ErrorId NoMatchingEventsFound -ErrorAction $ErrorActionPreference; return }
    $all | Select-Object -First $MaxEvents
}
Export-ModuleMember -Function *-Net*, Get-WinEvent
