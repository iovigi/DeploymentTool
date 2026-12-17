param([switch]$ShowDiagnostic)
# Tenant hostnames on one managed IIS site: an exact HTTP binding plus an SNI HTTPS binding with the
# hostname's own Let's Encrypt certificate (win-acme, HTTP-01 self-hosting, renewed by its scheduled task).
# Never touches bindings of other hostnames or other sites, never adds a catch-all binding, never restarts IIS.
#
#   provision    { siteName, hostname, friendlyName, wacs, backupDir, ccsPath }  -> { thumbprint, notAfter, renewalId, issued }
#   deprovision  { siteName, hostname, friendlyName, wacs, backupDir, ccsPath }  -> { removedBindings, renewalCancelled, removedCertificates }
#   inspect      { siteName, hostname, ccsPath }                                 -> { http, https, thumbprint, notAfter, covers }
#
# With ccsPath (IIS Centralized Certificate Store), win-acme writes <hostname>.pfx there and the HTTPS binding uses
# SslFlags Sni|CentralCertStore: the certificate is issued before IIS is touched, both bindings are added in one change
# (one application restart), and renewals replace the file without changing IIS configuration (no restart).
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
$ProgressPreference = 'SilentlyContinue'
function Fail([string]$message) { throw "DT_ERROR:$message" }

function Get-BindingHost($binding) { ($binding.BindingInformation -split ':')[-1].ToLowerInvariant() }

function Get-HostBindings($website, [string]$hostname, [string]$protocol) {
    @($website.Bindings | Where-Object { (Get-BindingHost $_) -eq $hostname -and (!$protocol -or $_.Protocol -eq $protocol) })
}

function Assert-NoOtherSite($manager, $website, [string]$hostname) {
    foreach ($other in $manager.Sites) {
        if ($other.Id -eq $website.Id) { continue }
        foreach ($binding in $other.Bindings) {
            if ((Get-BindingHost $binding) -eq $hostname) { Fail "The hostname is already bound to IIS site '$($other.Name)'" }
        }
    }
}

function Get-CcsCertificate([string]$ccsPath, [string]$hostname) {
    $file = Join-Path $ccsPath "$hostname.pfx"
    if (![IO.File]::Exists($file)) { return $null }
    try { New-Object System.Security.Cryptography.X509Certificates.X509Certificate2($file, [string]$null, 'EphemeralKeySet') }
    catch { $null }
}

function Get-BindingCertificate($binding) {
    if (([int]$binding.SslFlags -band 2) -and $script:ccsPath) { return Get-CcsCertificate $script:ccsPath (Get-BindingHost $binding) }
    if (!$binding.CertificateHash) { return $null }
    $store = if ($binding.CertificateStoreName) { $binding.CertificateStoreName } else { 'My' }
    $thumb = -join ($binding.CertificateHash | ForEach-Object { $_.ToString('X2') })
    Get-Item -LiteralPath "Cert:\LocalMachine\$store\$thumb" -ErrorAction SilentlyContinue
}

function Test-Covers($cert, [string]$hostname) {
    if (!$cert) { return $false }
    foreach ($name in $cert.DnsNameList) {
        $value = $name.Unicode.ToLowerInvariant()
        if ($value -eq $hostname) { return $true }
        if ($value.StartsWith('*.') -and $hostname.Substring($hostname.IndexOf('.') + 1) -eq $value.Substring(2)) { return $true }
    }
    $false
}

function Save-Backup($website, [string]$dir, [string]$action, [string]$hostname) {
    $target = Join-Path $dir ($website.Name -replace '[^A-Za-z0-9._-]', '_')
    $null = [IO.Directory]::CreateDirectory($target)
    $bindings = @($website.Bindings | ForEach-Object {
        [ordered]@{
            protocol = $_.Protocol; bindingInformation = $_.BindingInformation; sslFlags = [int]$_.SslFlags
            certificateHash = $(if ($_.CertificateHash) { -join ($_.CertificateHash | ForEach-Object { $_.ToString('X2') }) } else { $null })
            certificateStoreName = $_.CertificateStoreName
        }
    })
    $file = Join-Path $target ('{0}-{1}-{2}.json' -f (Get-Date -Format 'yyyyMMdd-HHmmss-fff'), $action, $hostname)
    [IO.File]::WriteAllText($file, (ConvertTo-Json @{ site = $website.Name; siteId = $website.Id; bindings = $bindings } -Depth 5),
        (New-Object System.Text.UTF8Encoding($false)))
    $file
}

function Find-Renewal([string]$friendlyName) {
    $root = Join-Path $env:ProgramData 'win-acme'
    if (![IO.Directory]::Exists($root)) { return $null }
    foreach ($file in Get-ChildItem -LiteralPath $root -Recurse -Filter '*.renewal.json' -ErrorAction SilentlyContinue) {
        $json = Get-Content -LiteralPath $file.FullName -Raw | ConvertFrom-Json
        if ($json.FriendlyName -ceq $friendlyName) { return $json.Id }
    }
    $null
}

function Invoke-Wacs([string]$wacs, [string[]]$arguments) {
    if (![IO.File]::Exists($wacs)) { Fail 'win-acme (wacs.exe) was not found at the configured path' }
    $output = & $wacs @arguments 2>&1 | ForEach-Object { "$_" }
    @{ code = $LASTEXITCODE; output = @($output) }
}

function Get-LastError($lines) {
    $line = @($lines | Where-Object { $_ -match '\[EROR\]|error|failed|invalid' }) | Select-Object -Last 1
    if (!$line) { $line = @($lines) | Select-Object -Last 1 }
    $text = ([string]$line -replace '\s+', ' ').Trim()
    $text.Substring(0, [Math]::Min(300, $text.Length))
}

$manager = $null
try {
    $request = [Console]::In.ReadToEnd() | ConvertFrom-Json
    $hostname = [string]$request.hostname
    if ($hostname -notmatch '^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9-]{2,63}$') { Fail 'Invalid hostname' }
    $null = Add-Type -Path "$env:SystemRoot\System32\inetsrv\Microsoft.Web.Administration.dll"
    $manager = [Microsoft.Web.Administration.ServerManager]::new()
    $website = $manager.Sites[[string]$request.siteName]
    if (!$website) { Fail 'IIS site not found' }
    $script:ccsPath = [string]$request.ccsPath
    if ($script:ccsPath -and ![IO.Directory]::Exists($script:ccsPath)) { Fail 'The Centralized Certificate Store folder does not exist' }

    switch ($request.action) {
        'inspect' {
            $https = Get-HostBindings $website $hostname 'https' | Select-Object -First 1
            $cert = if ($https) { Get-BindingCertificate $https }
            ConvertTo-Json -Compress @{
                http = (Get-HostBindings $website $hostname 'http').Count -gt 0; https = [bool]$https
                thumbprint = $(if ($cert) { $cert.Thumbprint } else { $null }); notAfter = $(if ($cert) { $cert.NotAfter.ToUniversalTime().ToString('o') } else { $null })
                covers = Test-Covers $cert $hostname
            }
            return
        }
        'provision' {
            Assert-NoOtherSite $manager $website $hostname
            $backup = Save-Backup $website $request.backupDir 'provision' $hostname
            if ($script:ccsPath) {
                $cert = Get-CcsCertificate $script:ccsPath $hostname
                $issued = $false
                if (!(Test-Covers $cert $hostname) -or $cert.NotAfter -lt (Get-Date).AddDays(20)) {
                    $result = Invoke-Wacs $request.wacs @('--source', 'manual', '--host', $hostname, '--validation', 'selfhosting',
                        '--store', 'centralssl', '--centralsslstore', $script:ccsPath, '--installation', 'none',
                        '--friendlyname', [string]$request.friendlyName, '--accepttos', '--closeonfinish')
                    $cert = Get-CcsCertificate $script:ccsPath $hostname
                    if (!(Test-Covers $cert $hostname)) {
                        Fail ("Certificate issuance failed (win-acme exit {0}): {1}" -f $result.code, (Get-LastError $result.output))
                    }
                    $issued = $true
                }
                $changed = $false
                if ((Get-HostBindings $website $hostname 'http').Count -eq 0) { $null = $website.Bindings.Add("*:80:$hostname", 'http'); $changed = $true }
                $https = Get-HostBindings $website $hostname 'https' | Select-Object -First 1
                if ($https -and !([int]$https.SslFlags -band 2)) { $null = $website.Bindings.Remove($https); $https = $null }
                if (!$https) {
                    $binding = $website.Bindings.CreateElement('binding')
                    $binding['protocol'] = 'https'; $binding['bindingInformation'] = "*:443:$hostname"; $binding['sslFlags'] = 3
                    $null = $website.Bindings.Add($binding); $changed = $true
                }
                if ($changed) { $manager.CommitChanges() }
                ConvertTo-Json -Compress @{
                    thumbprint = $cert.Thumbprint; notAfter = $cert.NotAfter.ToUniversalTime().ToString('o')
                    renewalId = Find-Renewal $request.friendlyName; issued = $issued; addedHttp = $changed; backup = $backup; store = 'ccs'
                }
                return
            }
            $addedHttp = $false
            if ((Get-HostBindings $website $hostname 'http').Count -eq 0) {
                $null = $website.Bindings.Add("*:80:$hostname", 'http')
                $manager.CommitChanges()
                $addedHttp = $true
            }
            $https = Get-HostBindings $website $hostname 'https' | Select-Object -First 1
            $cert = if ($https) { Get-BindingCertificate $https }
            $issued = $false
            if (!(Test-Covers $cert $hostname) -or $cert.NotAfter -lt (Get-Date).AddDays(20)) {
                $result = Invoke-Wacs $request.wacs @('--source', 'manual', '--host', $hostname, '--validation', 'selfhosting',
                    '--store', 'certificatestore', '--installation', 'iis', '--installationsiteid', [string]$website.Id,
                    '--friendlyname', [string]$request.friendlyName, '--accepttos', '--closeonfinish')
                $manager.Dispose(); $manager = [Microsoft.Web.Administration.ServerManager]::new()
                $website = $manager.Sites[[string]$request.siteName]
                $https = Get-HostBindings $website $hostname 'https' | Select-Object -First 1
                $cert = if ($https) { Get-BindingCertificate $https }
                if (!(Test-Covers $cert $hostname)) {
                    if ($addedHttp) {
                        foreach ($binding in Get-HostBindings $website $hostname 'http') { $null = $website.Bindings.Remove($binding) }
                        $manager.CommitChanges()
                    }
                    Fail ("Certificate issuance failed (win-acme exit {0}): {1}" -f $result.code, (Get-LastError $result.output))
                }
                $issued = $true
            }
            ConvertTo-Json -Compress @{
                thumbprint = $cert.Thumbprint; notAfter = $cert.NotAfter.ToUniversalTime().ToString('o')
                renewalId = Find-Renewal $request.friendlyName; issued = $issued; addedHttp = $addedHttp; backup = $backup
            }
            return
        }
        'deprovision' {
            $backup = Save-Backup $website $request.backupDir 'deprovision' $hostname
            $thumbprints = @(Get-HostBindings $website $hostname 'https' | ForEach-Object { (Get-BindingCertificate $_).Thumbprint } | Where-Object { $_ })
            $removed = 0
            foreach ($binding in Get-HostBindings $website $hostname '') { $null = $website.Bindings.Remove($binding); $removed++ }
            if ($removed) { $manager.CommitChanges() }
            # HTTP.sys keeps an SNI mapping unless something removes it; drop it only when no IIS binding uses the name.
            $stillBound = @($manager.Sites | ForEach-Object { $_.Bindings } | Where-Object { (Get-BindingHost $_) -eq $hostname -and $_.Protocol -eq 'https' }).Count
            if (!$stillBound) {
                $mapping = & "$env:SystemRoot\System32\netsh.exe" http show sslcert "hostnameport=${hostname}:443" 2>&1 | Out-String
                if ($mapping -match 'Certificate Hash') { $null = & "$env:SystemRoot\System32\netsh.exe" http delete sslcert "hostnameport=${hostname}:443" }
            }
            $cancelled = $false
            $renewal = Find-Renewal $request.friendlyName
            if ($renewal) {
                $result = Invoke-Wacs $request.wacs @('--cancel', '--id', [string]$renewal, '--closeonfinish')
                if (Find-Renewal $request.friendlyName) { Fail ("Could not cancel the certificate renewal: {0}" -f (Get-LastError $result.output)) }
                $cancelled = $true
            }
            $used = @{}
            foreach ($site in $manager.Sites) { foreach ($binding in $site.Bindings) {
                if ($binding.CertificateHash) { $used[(-join ($binding.CertificateHash | ForEach-Object { $_.ToString('X2') }))] = $true }
            } }
            $removedCerts = 0
            if ($script:ccsPath) {
                $pfx = Join-Path $script:ccsPath "$hostname.pfx"
                if ([IO.File]::Exists($pfx)) { Remove-Item -LiteralPath $pfx; $removedCerts++ }
            }
            foreach ($store in 'WebHosting', 'My') {
                foreach ($cert in Get-ChildItem -LiteralPath "Cert:\LocalMachine\$store" -ErrorAction SilentlyContinue) {
                    $ours = $thumbprints -contains $cert.Thumbprint -or $cert.FriendlyName -like ("{0} @ *" -f $request.friendlyName)
                    if ($ours -and !$used[$cert.Thumbprint] -and (@($cert.DnsNameList | ForEach-Object { $_.Unicode.ToLowerInvariant() }) -join ',') -eq $hostname) {
                        Remove-Item -LiteralPath "Cert:\LocalMachine\$store\$($cert.Thumbprint)"; $removedCerts++
                    }
                }
            }
            ConvertTo-Json -Compress @{ removedBindings = $removed; renewalCancelled = $cancelled; removedCertificates = $removedCerts; backup = $backup }
            return
        }
        default { Fail 'Unknown hostname action' }
    }
} catch {
    $message = $_.Exception.Message
    if ($ShowDiagnostic) { [Console]::Error.WriteLine(('{0} at {1}' -f $message, $_.ScriptStackTrace)) }
    if ($message.StartsWith('DT_ERROR:')) { [Console]::Error.WriteLine($message) }
    else { [Console]::Error.WriteLine('DT_ERROR:IIS hostname operation failed. Check IIS, win-acme and permissions locally.') }
    exit 1
} finally {
    if ($manager) { $manager.Dispose() }
}
