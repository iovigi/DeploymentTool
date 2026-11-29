# Run on a disposable Windows test machine. This test restarts its IIS instance.
$ErrorActionPreference = 'Stop'
$scripts = Join-Path $PSScriptRoot '..\scripts\windows'
$powershell = "$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe"
function Invoke-Helper($script, $request) {
    $json = $request | ConvertTo-Json -Depth 10 -Compress
    $output = $json | & $powershell -NoProfile -NonInteractive -File (Join-Path $scripts $script)
    if ($LASTEXITCODE -ne 0) { throw "$script failed with code $LASTEXITCODE" }
    return $output | ConvertFrom-Json
}

function Assert-Http($hostname, $port, $scheme) {
    $arguments = @('--silent', '--noproxy', '*', '--insecure', '--max-time', '2',
        '--resolve', "${hostname}:${port}:127.0.0.1", '--output', 'NUL', '--write-out', '%{http_code}',
        "${scheme}://${hostname}:${port}/fixture.html")
    for ($i = 0; $i -lt 10; $i++) {
        $actual = & curl.exe @arguments
        if ($LASTEXITCODE -eq 0 -and $actual -eq '200') { return }
        Start-Sleep -Seconds 2
    }
    throw "Expected HTTP 200 from ${scheme}://${hostname}:${port}, got $actual"
}

$suffix = [Guid]::NewGuid().ToString('N').Substring(0, 10)
$root = Join-Path $env:SystemDrive "DeploymentToolSmoke-$suffix"
$hostname = "fixture-$suffix.example.test"
$username = "dt-smoke-$suffix"
$runAs = "$env:COMPUTERNAME\$username"
$site = @{
    name = "Fixture-$suffix"
    appPoolName = "Pool-$suffix"
    siteRoot = $root
    physicalPath = Join-Path $root 'site'
    runtime = 'unmanaged'
    bindings = @(@{ protocol = 'http'; port = 49161; hostname = $hostname })
}
$null = New-Item -ItemType Directory -Path $root
$cert = $null
$hash = $null

try {
    Write-Host 'Provisioning an IIS site and checking HTTP'
    $null = Invoke-Helper 'iis.ps1' ($site + @{ action = 'provision' })
    Set-Content -LiteralPath (Join-Path $site.physicalPath 'fixture.html') -Value 'IIS fixture'
    Assert-Http $hostname 49161 http

    Write-Host 'Adding HTTPS with an installed certificate'
    $cert = New-SelfSignedCertificate -DnsName $hostname -CertStoreLocation 'Cert:\LocalMachine\My'
    $site.bindings += @{ protocol = 'https'; port = 49162; hostname = $hostname; certificateThumbprint = $cert.Thumbprint }
    $null = Invoke-Helper 'iis.ps1' ($site + @{ action = 'update'; applyBindings = $true })
    Assert-Http $hostname 49162 https

    Write-Host 'Binding and inspecting an IIS pool environment variable'
    $null = Invoke-Helper 'iis.ps1' ($site + @{
        action = 'environment'
        changes = @(@{ name = 'FIXTURE_SECRET'; value = '<local>& fixture'; managed = $false })
    })
    $null = Add-Type -Path "$env:SystemRoot\System32\inetsrv\Microsoft.Web.Administration.dll"
    $manager = [Microsoft.Web.Administration.ServerManager]::new()
    try {
        $variables = $manager.ApplicationPools[$site.appPoolName].GetCollection('environmentVariables')
        if ($variables[0].GetAttributeValue('value') -ne '<local>& fixture') { throw 'IIS did not save the fixture secret' }
    } finally { $manager.Dispose() }

    Write-Host 'Sampling and restarting IIS on the isolated runner'
    $sample = Invoke-Helper 'monitor.ps1' @{}
    if ($sample.iis.sites.name -notcontains $site.name -or $sample.iis.services.name -notcontains 'WAS') {
        throw 'IIS monitor did not detect the fixture or services'
    }
    if (!$sample.metrics.memoryBytes -or !$sample.metrics.disks -or !$sample.metrics.memoryBytesLeaders) {
        throw ('Server metrics were unavailable. Collector status: ' + ($sample.sampleErrors -join ', '))
    }
    $null = Invoke-Helper 'iis.ps1' @{ action = 'restart' }
    Assert-Http $hostname 49161 http

    Write-Host 'Executing a locally approved task as a non-admin account'
    $password = ConvertTo-SecureString ([Guid]::NewGuid().ToString() + '!Aa0') -AsPlainText -Force
    $null = New-LocalUser -Name $username -Password $password
    $scriptPath = Join-Path $root 'fixture.ps1'
    Set-Content -LiteralPath $scriptPath -Encoding UTF8 -Value @'
$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
$principal = [Security.Principal.WindowsPrincipal]::new($identity)
if ($principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator) -or
    $identity.Name -notlike '*\dt-smoke-*') { exit 4 }
exit 0
'@
    $hash = & (Join-Path $scripts 'approve-script.ps1') -ScriptPath $scriptPath -ApprovalDirectory $root -RunAs $runAs
    $result = Invoke-Helper 'run-approved.ps1' @{ hash = $hash; directory = $root; runAs = $runAs }
    if ($result.exitCode -ne 0) { throw 'Approved fixture task did not succeed' }

    Write-Host 'Removing IIS configuration while preserving site files'
    $null = Invoke-Helper 'iis.ps1' ($site + @{ action = 'delete' })
    if (!(Test-Path -LiteralPath (Join-Path $site.physicalPath 'fixture.html'))) { throw 'Site files were removed' }
} finally {
    try { $null = Invoke-Helper 'iis.ps1' ($site + @{ action = 'delete' }) } catch { Write-Warning $_ }
    if ($hash) { Unregister-ScheduledTask -TaskName "DeploymentTool-$hash" -Confirm:$false -ErrorAction SilentlyContinue }
    Remove-LocalUser -Name $username -ErrorAction SilentlyContinue
    if ($cert) { Remove-Item -LiteralPath ('Cert:\LocalMachine\My\' + $cert.Thumbprint) }
    Remove-Item -LiteralPath $root -Recurse -Force
}
