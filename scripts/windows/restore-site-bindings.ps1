<#
.SYNOPSIS
Rollback: restore one IIS site's bindings from a backup written by hostnames.ps1
(C:\ProgramData\DeploymentTool\backups\hostnames\<site>\<timestamp>-<action>-<hostname>.json).

Only the named site changes. Bindings missing from the backup are removed, missing ones are added back with
their recorded certificate and SNI flags. IIS is not restarted. Run as Administrator; -WhatIf shows the plan.
Certificates and win-acme renewals are not recreated: re-run hostname activation for a removed hostname.
#>
[CmdletBinding(SupportsShouldProcess)]
param([Parameter(Mandatory)][string]$Backup)
$ErrorActionPreference = 'Stop'
$data = Get-Content -LiteralPath $Backup -Raw | ConvertFrom-Json
$null = Add-Type -Path "$env:SystemRoot\System32\inetsrv\Microsoft.Web.Administration.dll"
$manager = [Microsoft.Web.Administration.ServerManager]::new()
try {
    $site = $manager.Sites[[string]$data.site]
    if (!$site -or $site.Id -ne [long]$data.siteId) { throw "Site '$($data.site)' (id $($data.siteId)) not found" }
    $key = { param($protocol, $info) "$protocol|$($info.ToLowerInvariant())" }
    $wanted = @{}
    foreach ($b in $data.bindings) { $wanted[(& $key $b.protocol $b.bindingInformation)] = $b }
    $current = @{}
    foreach ($b in @($site.Bindings)) {
        $k = & $key $b.Protocol $b.BindingInformation
        $current[$k] = $true
        if (!$wanted.ContainsKey($k) -and $PSCmdlet.ShouldProcess("$($site.Name) $k", 'Remove binding')) { $null = $site.Bindings.Remove($b) }
    }
    foreach ($k in $wanted.Keys) {
        if ($current.ContainsKey($k)) { continue }
        $b = $wanted[$k]
        foreach ($other in $manager.Sites) {
            if ($other.Id -ne $site.Id -and @($other.Bindings | Where-Object { (& $key $_.Protocol $_.BindingInformation) -eq $k }).Count) {
                throw "Binding $k now belongs to site '$($other.Name)'; not restoring it"
            }
        }
        if (!$PSCmdlet.ShouldProcess("$($site.Name) $k", 'Add binding')) { continue }
        if ($b.protocol -eq 'https' -and $b.certificateHash) {
            $hash = [byte[]]($b.certificateHash -split '(..)' | Where-Object { $_ } | ForEach-Object { [Convert]::ToByte($_, 16) })
            $store = if ($b.certificateStoreName) { $b.certificateStoreName } else { 'My' }
            if (!(Test-Path "Cert:\LocalMachine\$store\$($b.certificateHash)")) { throw "Certificate $($b.certificateHash) is no longer in $store" }
            $null = $site.Bindings.Add($b.bindingInformation, $hash, $store, [Microsoft.Web.Administration.SslFlags]$b.sslFlags)
        } else {
            $null = $site.Bindings.Add($b.bindingInformation, $b.protocol)
        }
    }
    if (!$WhatIfPreference) { $manager.CommitChanges(); "Restored bindings of '$($site.Name)' from $Backup" }
} finally { $manager.Dispose() }
