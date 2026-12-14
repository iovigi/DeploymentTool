# Run on a disposable Windows test machine. The IIS test restarts its IIS instance.
param([ValidateSet('all', 'scripts', 'iis')][string]$Scope = 'all')
$ErrorActionPreference = 'Stop'
$scripts = Join-Path $PSScriptRoot '..\scripts\windows'
$powershell = "$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe"
function Invoke-Helper($script, $request, [string[]]$arguments = @()) {
    $json = $request | ConvertTo-Json -Depth 10 -Compress
    $output = $json | & $powershell -NoProfile -NonInteractive -File (Join-Path $scripts $script) @arguments
    if ($LASTEXITCODE -ne 0) { throw "$script failed with code $LASTEXITCODE" }
    return $output | ConvertFrom-Json
}

function Invoke-ApprovedFixture($root, $request) {
    $inputPath = Join-Path $root 'run-input.json'
    $outputPath = Join-Path $root 'run-output.json'
    $diagnosticPath = Join-Path $root 'run-diagnostics.log'
    $request | ConvertTo-Json -Compress | Set-Content -LiteralPath $inputPath -Encoding ASCII
    $scriptPath = Join-Path $scripts 'run-approved.ps1'
    $child = Start-Process -FilePath $powershell -ArgumentList "-NoProfile -NonInteractive -File `"$scriptPath`" -ShowDiagnostic" `
        -RedirectStandardInput $inputPath -RedirectStandardOutput $outputPath -RedirectStandardError $diagnosticPath -PassThru
    try {
        $null = $child.Handle
        $finished = $child.WaitForExit(75000)
        if (!$finished) { $child.Kill(); $null = $child.WaitForExit(5000) }
        Get-Content -LiteralPath $diagnosticPath | ForEach-Object { Write-Host $_ }
        if (!$finished) { throw 'run-approved.ps1 exceeded the worker deadline (75 seconds)' }
        if ($child.ExitCode -ne 0) { throw "run-approved.ps1 failed with code $($child.ExitCode)" }
        return Get-Content -LiteralPath $outputPath -Raw | ConvertFrom-Json
    } finally { $child.Dispose() }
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

function Set-BatchLogonRight([string]$principals, [string]$root) {
    $config = Join-Path $root 'batch-right.inf'
    $database = Join-Path $root 'batch-right.sdb'
    @('[Unicode]', 'Unicode=yes', '[Version]', 'signature="$CHICAGO$"', 'Revision=1',
      '[Privilege Rights]', "SeBatchLogonRight = $principals") | Set-Content -LiteralPath $config -Encoding Unicode
    & secedit.exe /configure /db $database /cfg $config /overwrite /areas USER_RIGHTS /quiet | Out-Null
    if ($LASTEXITCODE -ne 0) { throw 'Could not configure Log on as a batch job on the test runner' }
}

function Test-ApprovedTask {
    $suffix = [Guid]::NewGuid().ToString('N').Substring(0, 10)
    $root = Join-Path $env:SystemDrive "DeploymentToolTasks-$suffix"
    $username = "dt-smoke-$suffix"
    $runAs = "$env:COMPUTERNAME\$username"
    $null = New-Item -ItemType Directory -Path $root
    $hash = $null
    $policyChanged = $false
    try {
        Write-Host 'Executing a locally approved task as a non-admin account'
        $password = ConvertTo-SecureString ([Guid]::NewGuid().ToString() + '!Aa0') -AsPlainText -Force
        $user = New-LocalUser -Name $username -Password $password
        $sid = $user.SID.Value
        $policy = Join-Path $root 'original.inf'
        & secedit.exe /export /cfg $policy /areas USER_RIGHTS /quiet | Out-Null
        if ($LASTEXITCODE -ne 0) { throw 'Could not export the runner user rights' }
        $original = (Get-Content -LiteralPath $policy | Where-Object { $_ -match '^SeBatchLogonRight\s*=' }) -replace '^SeBatchLogonRight\s*=\s*', ''
        $grants = @($original, "*$sid") | Where-Object { $_ }
        Set-BatchLogonRight ($grants -join ',') $root
        $policyChanged = $true
        $acl = Get-Acl -LiteralPath $root
        $access = [Security.AccessControl.FileSystemAccessRule]::new($runAs, 'ReadAndExecute', 'ContainerInherit,ObjectInherit', 'None', 'Allow')
        $acl.SetAccessRule($access)
        Set-Acl -LiteralPath $root -AclObject $acl
        $scriptPath = Join-Path $root 'fixture.ps1'
        Set-Content -LiteralPath $scriptPath -Encoding UTF8 -Value @'
$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
$principal = [Security.Principal.WindowsPrincipal]::new($identity)
if ($principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator) -or
    $identity.Name -notlike '*\dt-smoke-*') { exit 4 }
exit 0
'@
        $credential = [PSCredential]::new($runAs, $password)
        $approval = @{ ScriptPath = $scriptPath; ApprovalDirectory = $root; RunAs = $runAs; Credential = $credential }
        Write-Host 'Registering the task with protected permissions'
        $hash = & (Join-Path $scripts 'approve-script.ps1') @approval
        Write-Host 'Starting and waiting for the registered task'
        $result = Invoke-ApprovedFixture $root @{ hash = $hash; directory = $root; runAs = $runAs }
        if ($result.hash -cne $hash -or $result.exitCode -ne 0) { throw 'Approved fixture task did not succeed' }
    } finally {
        Write-Host 'Cleaning up the local task fixture'
        if ($hash) { Unregister-ScheduledTask -TaskName "DeploymentTool-$hash" -Confirm:$false -ErrorAction SilentlyContinue }
        if ($policyChanged) { Set-BatchLogonRight $original $root }
        Remove-LocalUser -Name $username -ErrorAction SilentlyContinue
        Remove-Item -LiteralPath $root -Recurse -Force
    }
}

if ($Scope -ne 'iis') { Test-ApprovedTask }
if ($Scope -eq 'scripts') { return }

$suffix = [Guid]::NewGuid().ToString('N').Substring(0, 10)
$root = Join-Path $env:SystemDrive "DeploymentToolSmoke-$suffix"
$hostname = "fixture-$suffix.example.test"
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
    $null = Invoke-Helper 'iis.ps1' ($site + @{ action = 'probeBinding'; binding = $site.bindings[1] }) @('-ShowDiagnostic')

    Write-Host 'Appending an IIS hostname while preserving HTTP and HTTPS bindings'
    $otherHostname = 'other-' + $hostname
    $addition = $site + @{
        action = 'addBinding'
        binding = @{ protocol = 'http'; port = 49163; hostname = $otherHostname }
    }
    $null = Invoke-Helper 'iis.ps1' $addition
    $null = Invoke-Helper 'iis.ps1' $addition
    Assert-Http $otherHostname 49163 http
    Assert-Http $hostname 49161 http
    Assert-Http $hostname 49162 https

    Write-Host 'Scanning this IIS server and checking the existing site ID and bindings'
    $inventory = Invoke-Helper 'iis.ps1' @{
        action = 'inventory'; server = '127.0.0.1'; roots = @($root); offset = 0
    } @('-ShowDiagnostic')
    $discovered = $inventory.sites | Where-Object name -eq $site.name
    if ($inventory.server -ne [Environment]::MachineName -or !$discovered -or $discovered.restriction -or
        $discovered.physicalPath -ne $site.physicalPath -or $discovered.appPoolName -ne $site.appPoolName -or
        $discovered.bindings.Count -ne 3 -or ($discovered.bindings | Where-Object protocol -eq 'https').certificateThumbprint -ne $cert.Thumbprint) {
        throw 'The IIS inventory did not report the existing IIS configuration'
    }
    $target = Invoke-Helper 'iis.ps1' @{
        action = 'inventory'; server = $inventory.server; roots = @($root); ids = @($discovered.id)
    } @('-ShowDiagnostic')
    if ($target.sites.Count -ne 1 -or $target.sites[0].id -ne $discovered.id) { throw 'IIS site ID selection failed' }
    $null = Invoke-Helper 'iis.ps1' ($addition + @{ importedServer = $inventory.server; importedSiteId = $discovered.id }) @('-ShowDiagnostic')
    $rejected = $false
    try {
        $null = Invoke-Helper 'iis.ps1' @{ action = 'inventory'; server = '192.0.2.254'; roots = @($root) }
    } catch { $rejected = $true }
    if (!$rejected) { throw 'The worker accepted a different IIS server' }

    Write-Host 'Replacing an isolated Windows hosts fixture and retaining a backup'
    $hostsPath = Join-Path $root 'hosts-fixture'
    $utf8 = [Text.UTF8Encoding]::new($false)
    $before = "# Manual entry`r`n192.0.2.50 manual.example.test`r`n"
    $after = $before + "127.0.0.1 app.example.test`r`n"
    [IO.File]::WriteAllText($hostsPath, $before, $utf8)
    $read = Invoke-Helper 'hosts.ps1' @{ action = 'read' } @('-TestPath', $hostsPath)
    if ($utf8.GetString([Convert]::FromBase64String($read.bytes)) -cne $before) { throw 'Hosts helper read unexpected bytes' }
    $null = Invoke-Helper 'hosts.ps1' @{
        action = 'write'; bytes = [Convert]::ToBase64String($utf8.GetBytes($after))
        revision = (Get-FileHash -LiteralPath $hostsPath -Algorithm SHA256).Hash.ToLowerInvariant()
    } @('-TestPath', $hostsPath)
    if ([IO.File]::ReadAllText($hostsPath) -cne $after -or [IO.File]::ReadAllText($hostsPath + '.deploymenttool.bak') -cne $before) {
        throw 'Hosts atomic replacement or backup was incorrect'
    }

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

    Write-Host 'Activating a release with a release link and rolling it back'
    $base = Join-Path $root 'app'
    $releaseA = Join-Path $base 'releases\20260101-000000-aaaaaaa'
    $releaseB = Join-Path $base 'releases\20260102-000000-bbbbbbb'
    foreach ($release in $releaseA, $releaseB) {
        $null = New-Item -ItemType Directory -Path (Join-Path $release 'serve') -Force
        Set-Content -LiteralPath (Join-Path $release 'serve\fixture.html') -Value (Split-Path $release -Leaf)
    }
    $link = @{ path = (Join-Path $base 'current'); baseDir = $base }
    $inspected = Invoke-Helper 'pipeline.ps1' @{ action = 'inspect'; site = $site.name; link = $link } @('-ShowDiagnostic')
    if ($inspected.linkTarget) { throw 'A missing release link was reported as pointing somewhere' }
    $null = Invoke-Helper 'pipeline.ps1' @{
        action = 'activate'; site = $site.name; appPoolName = $site.appPoolName; expected = $site.physicalPath
        path = (Join-Path $releaseA 'serve'); link = $link + @{ expected = ''; target = $releaseA }
    } @('-ShowDiagnostic')
    $null = Invoke-Helper 'pipeline.ps1' @{
        action = 'activate'; site = $site.name; appPoolName = $site.appPoolName; expected = (Join-Path $releaseA 'serve')
        path = (Join-Path $releaseB 'serve'); link = $link + @{ expected = $releaseA; target = $releaseB }
    } @('-ShowDiagnostic')
    $inspected = Invoke-Helper 'pipeline.ps1' @{ action = 'inspect'; site = $site.name; link = $link }
    if ($inspected.linkTarget -ne $releaseB -or $inspected.physicalPath -ne (Join-Path $releaseB 'serve')) { throw 'The release link or IIS path did not move to release B' }
    if ((Get-Content -LiteralPath (Join-Path $link.path 'serve\fixture.html')) -ne (Split-Path $releaseB -Leaf)) { throw 'The release link does not serve release B' }
    Assert-Http $hostname 49161 http
    $stale = $false
    try {
        $null = Invoke-Helper 'pipeline.ps1' @{
            action = 'activate'; site = $site.name; appPoolName = $site.appPoolName; expected = (Join-Path $releaseB 'serve')
            path = (Join-Path $releaseA 'serve'); link = $link + @{ expected = $releaseA; target = $releaseA }
        }
    } catch { $stale = $true }
    if (!$stale) { throw 'Activation accepted a release link that changed outside DeploymentTool' }
    $null = Invoke-Helper 'pipeline.ps1' @{
        action = 'activate'; site = $site.name; appPoolName = $site.appPoolName; expected = (Join-Path $releaseB 'serve')
        path = $site.physicalPath; link = $link + @{ expected = $releaseB; target = '' }
    } @('-ShowDiagnostic')
    if (Test-Path -LiteralPath $link.path) { throw 'Rolling back to a site without a release link left the link in place' }
    if (!(Test-Path -LiteralPath (Join-Path $releaseB 'serve\fixture.html'))) { throw 'Removing the release link removed release files' }
    Assert-Http $hostname 49161 http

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

    Write-Host 'Removing IIS configuration while preserving site files'
    $null = Invoke-Helper 'iis.ps1' ($site + @{ action = 'delete' })
    if (!(Test-Path -LiteralPath (Join-Path $site.physicalPath 'fixture.html'))) { throw 'Site files were removed' }
} finally {
    try { $null = Invoke-Helper 'iis.ps1' ($site + @{ action = 'delete' }) } catch { Write-Warning $_ }
    if ($cert) { Remove-Item -LiteralPath ('Cert:\LocalMachine\My\' + $cert.Thumbprint) }
    Remove-Item -LiteralPath $root -Recurse -Force
}
