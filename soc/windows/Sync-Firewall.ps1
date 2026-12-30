#Requires -Version 5.1
# Makes the SOC firewall rules match exactly the address list received on stdin.
# Only rules in the group below are ever changed.
Set-StrictMode -Version 2.0
$ErrorActionPreference = 'Stop'
$group = 'SOC-Local'
$chunk = 500

try {
    $utf8 = New-Object System.Text.UTF8Encoding $false
    $reader = New-Object System.IO.StreamReader ([Console]::OpenStandardInput()), $utf8
    $request = ConvertFrom-Json $reader.ReadToEnd()
    $addresses = @($request.addresses | Where-Object { $_ })

    # Second check: a bad address here could cut off every client.
    foreach ($address in $addresses) {
        $parts = ([string]$address).Split('/')
        $ip = $null
        if ($parts.Count -gt 2 -or -not [System.Net.IPAddress]::TryParse($parts[0], [ref]$ip)) { throw "invalid address: $address" }
        $isV4 = $ip.AddressFamily -eq [System.Net.Sockets.AddressFamily]::InterNetwork
        $minimum = if ($isV4) { 24 } else { 48 }
        if ($parts.Count -eq 2 -and ($parts[1] -notmatch '^\d{1,3}$' -or [int]$parts[1] -lt $minimum)) { throw "range too wide: $address" }
        if ($ip.Equals([System.Net.IPAddress]::Any) -or $ip.Equals([System.Net.IPAddress]::IPv6Any)) { throw "invalid address: $address" }
    }

    $existing = @{}
    Get-NetFirewallRule -Group $group -ErrorAction SilentlyContinue | ForEach-Object { $existing[$_.Name] = $_ }

    # An empty RemoteAddress means "any", so a rule is only written with at least one address.
    $wanted = @{}
    for ($i = 0; $i -lt $addresses.Count; $i += $chunk) {
        $slice = [string[]]@($addresses[$i..([Math]::Min($i + $chunk, $addresses.Count) - 1)])
        $name = "$group-Block-$([int]($i / $chunk))"
        $wanted[$name] = $true
        if ($existing.ContainsKey($name)) {
            Set-NetFirewallRule -Name $name -RemoteAddress $slice -Enabled True -Action Block -Direction Inbound -Profile Any
        }
        else {
            New-NetFirewallRule -Name $name -DisplayName $name -Group $group -Direction Inbound -Action Block -Profile Any -RemoteAddress $slice | Out-Null
        }
    }
    foreach ($name in $existing.Keys) {
        if (-not $wanted.ContainsKey($name)) { Remove-NetFirewallRule -Name $name }
    }

    $disabled = @(Get-NetFirewallProfile -PolicyStore ActiveStore | ForEach-Object {
        if ("$($_.Enabled)" -ne 'True') { "$($_.Name)" }
        elseif ("$($_.AllowLocalFirewallRules)" -eq 'False') { "$($_.Name) (GPO)" }
    })
    ConvertTo-Json -InputObject @{ count = $addresses.Count; disabledProfiles = $disabled } -Compress
}
catch {
    [Console]::Error.WriteLine($_.Exception.Message)
    exit 1
}
