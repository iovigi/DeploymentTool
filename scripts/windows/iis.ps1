param([switch]$ShowDiagnostic)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
$ProgressPreference = 'SilentlyContinue'
function Fail([string]$message) { throw "DT_ERROR:$message" }

function Assert-PlainDirectory([string]$path, [bool]$create) {
    $dir = [IO.DirectoryInfo]::new($path)
    for ($parent = $dir.Parent; $null -ne $parent; $parent = $parent.Parent) {
        if (!$parent.Exists -or ($parent.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
            Fail 'Managed root and its ancestors must exist as local directories without junctions or links'
        }
    }
    if ([IO.File]::Exists($path)) { Fail 'Site path is a file' }
    if (!$dir.Exists -and $create) { $dir.Create(); $dir.Refresh() }
    if ($dir.Exists -and ($dir.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
        Fail 'Site directory must not be a junction or link'
    }
}

function New-BindingDescription($manager, $website, $binding) {
    foreach ($other in $manager.Sites) {
        if ($other.Name -eq $website.Name) { continue }
        foreach ($present in $other.Bindings) {
            $parts = $present.BindingInformation -split ':'
            if ($present.Protocol -eq $binding.protocol -and $parts.Count -ge 3 -and
                $parts[$parts.Count - 2] -eq [string]$binding.port -and $parts[-1] -eq $binding.hostname) {
                Fail "Requested binding conflicts with IIS site '$($other.Name)'"
            }
        }
    }
    $info = '*:{0}:{1}' -f $binding.port, $binding.hostname
    $hash = $null
    if ($binding.protocol -eq 'https') {
        $cert = Get-Item -LiteralPath ("Cert:\LocalMachine\My\" + $binding.certificateThumbprint) -ErrorAction SilentlyContinue
        if (!$cert -or !$cert.HasPrivateKey -or $cert.NotAfter -le (Get-Date) -or $cert.NotBefore -gt (Get-Date)) {
            Fail 'Installing a valid HTTPS certificate with its private key in LocalMachine\My is required'
        }
        $hash = $cert.GetCertHash()
    }
    @{ info = $info; hash = $hash }
}

function Write-SiteBinding($website, $binding) {
    if ($binding.hash) {
        $null = $website.Bindings.Add($binding.info, [byte[]]$binding.hash, 'My', [Microsoft.Web.Administration.SslFlags]::Sni)
    } else {
        $null = $website.Bindings.Add($binding.info, 'http')
    }
}

function Set-SiteBindings($manager, $website, $bindings) {
    $keys = @{}
    $newBindings = @(foreach ($binding in $bindings) {
        $key = '{0}:{1}:{2}' -f $binding.protocol, $binding.port, $binding.hostname
        if ($keys.ContainsKey($key)) { Fail 'Duplicate binding' }
        $keys[$key] = $true
        New-BindingDescription $manager $website $binding
    })
    $null = $website.Bindings.Clear()
    foreach ($item in $newBindings) { Write-SiteBinding $website $item }
}

function Add-SiteBinding($manager, $website, $binding) {
    $new = New-BindingDescription $manager $website $binding
    foreach ($present in $website.Bindings) {
        if ($present.Protocol -ne $binding.protocol) { continue }
        $parts = $present.BindingInformation -split ':'
        if ($parts.Count -lt 3 -or $parts[$parts.Count - 2] -ne [string]$binding.port -or $parts[-1] -ne $binding.hostname) { continue }
        if ($present.BindingInformation -ne $new.info) { Fail 'An existing binding uses a specific IP. Edit it in IIS.' }
        if ($binding.protocol -eq 'https' -and
            (!$present.CertificateHash -or [BitConverter]::ToString($present.CertificateHash) -ne [BitConverter]::ToString($new.hash))) {
            Fail 'This existing HTTPS binding uses a different certificate'
        }
        return
    }
    Write-SiteBinding $website $new
    $manager.CommitChanges()
}

function Assert-Ownership($manager, $website, $pool, $request) {
    if ($null -eq $website -or $null -eq $pool -or
        $website.Applications['/'].ApplicationPoolName -ne $request.appPoolName -or
        [Environment]::ExpandEnvironmentVariables($website.Applications['/'].VirtualDirectories['/'].PhysicalPath).TrimEnd('\') -ne $request.physicalPath) {
        Fail 'Existing IIS site does not match the registered pool and physical path'
    }
    if ($pool.ProcessModel.IdentityType -ne [Microsoft.Web.Administration.ProcessModelIdentityType]::ApplicationPoolIdentity) {
        Fail 'The site pool must use ApplicationPoolIdentity'
    }
    foreach ($candidate in $manager.Sites) {
        foreach ($application in $candidate.Applications) {
            if ($candidate.Name -eq $website.Name -and $application.Path -eq '/') { continue }
            if ($application.ApplicationPoolName -eq $pool.Name) { Fail 'The IIS pool is shared with another application' }
        }
    }
}

function Assert-PathAvailable($manager, $request) {
    $target = $request.physicalPath
    foreach ($candidate in $manager.Sites) {
        foreach ($application in $candidate.Applications) {
            foreach ($directory in $application.VirtualDirectories) {
                if ($candidate.Name -eq $request.name -and $application.Path -eq '/' -and $directory.Path -eq '/') { continue }
                $configured = [Environment]::ExpandEnvironmentVariables($directory.PhysicalPath)
                if (![IO.Path]::IsPathRooted($configured)) { continue }
                $other = [IO.Path]::GetFullPath($configured).TrimEnd('\')
                if ($target -eq $other -or $target.StartsWith($other + '\', [StringComparison]::OrdinalIgnoreCase) -or
                    $other.StartsWith($target + '\', [StringComparison]::OrdinalIgnoreCase)) {
                    Fail "Site directory overlaps with IIS site '$($candidate.Name)'"
                }
            }
        }
    }
}

function Assert-LocalServer([string]$server) {
    $name = [Environment]::MachineName
    if (@('localhost', $name) -contains $server) { return }
    [Net.IPAddress]$target = $null
    if ([Net.IPAddress]::TryParse($server, [ref]$target)) {
        if ([Net.IPAddress]::IsLoopback($target)) { return }
        foreach ($adapter in [Net.NetworkInformation.NetworkInterface]::GetAllNetworkInterfaces()) {
            foreach ($address in $adapter.GetIPProperties().UnicastAddresses) {
                if ($target.Equals($address.Address)) { return }
            }
        }
    } elseif ($server.Contains('.')) {
        $network = [Net.NetworkInformation.IPGlobalProperties]::GetIPGlobalProperties()
        if ($network.DomainName -and "$($network.HostName).$($network.DomainName)" -eq $server) { return }
    }
    Fail "The selected IIS server does not match this worker ($name)"
}

function Get-ImportRestriction($website, $application, $directory) {
    if (!$application -or !$directory) { return 'The IIS site has no root application or virtual directory' }
    if ($website.Applications.Count -ne 1 -or $application.VirtualDirectories.Count -ne 1) {
        return 'The site has additional applications or virtual directories'
    }
    if ($directory.UserName) { return 'The site uses explicit virtual directory credentials' }
    return $null
}

function Read-NativeBindings($website) {
    foreach ($binding in $website.Bindings) {
        $value = @{
            protocol = $binding.Protocol
            information = $binding.BindingInformation
        }
        if ($binding.Protocol -eq 'https') {
            try {
                $value.sslFlags = [int]$binding.SslFlags
                $value.certificateStore = $binding.CertificateStoreName
                if ($binding.CertificateHash) {
                    $value.certificateThumbprint = [BitConverter]::ToString($binding.CertificateHash).Replace('-', '')
                }
            } catch { }
        }
        $value
    }
}

function Read-IisInventory($manager, $request) {
    Assert-LocalServer $request.server
    $limit = 25
    $ordered = @($manager.Sites | Sort-Object Name)
    $selected = if ($request.ids) {
        @($ordered | Where-Object { $request.ids -contains $_.Id })
    } else {
        @($ordered | Select-Object -Skip ([int]$request.offset) -First $limit)
    }
    $sites = @(foreach ($website in $selected) {
        $application = $website.Applications['/']
        $directory = if ($application) { $application.VirtualDirectories['/'] }
        $physicalPath = if ($directory) { [Environment]::ExpandEnvironmentVariables($directory.PhysicalPath) } else { '' }
        $poolName = if ($application) { [string]$application.ApplicationPoolName } else { '' }
        $pool = if ($poolName) { $manager.ApplicationPools[$poolName] }
        $restriction = Get-ImportRestriction $website $application $directory
        if (!$restriction -and !$pool) { $restriction = 'The IIS application pool could not be found' }
        if (!$restriction -and $physicalPath -match '^[a-zA-Z]:\\') {
            try {
                $physicalPath = [IO.Path]::GetFullPath($physicalPath).TrimEnd('\')
                $parent = [IO.Path]::GetDirectoryName($physicalPath)
                if ($request.anyPath -or $request.roots -contains $parent) {
                    Assert-PlainDirectory $physicalPath $false
                    if (![IO.Directory]::Exists($physicalPath)) { Fail 'The site directory is missing or inaccessible' }
                    $ownership = @{ name = $website.Name; physicalPath = $physicalPath; appPoolName = $poolName }
                    Assert-Ownership $manager $website $pool $ownership
                    Assert-PathAvailable $manager $ownership
                }
            } catch {
                $restriction = $_.Exception.Message
                if ($restriction.StartsWith('DT_ERROR:')) { $restriction = $restriction.Substring(9) }
                else { $restriction = 'The site path or pool could not be validated' }
            }
        }
        $state = try { $website.State.ToString() } catch { 'Unknown' }
        @{
            id = $website.Id; name = $website.Name; physicalPath = $physicalPath; appPoolName = $poolName
            managedRuntime = if ($pool) { $pool.ManagedRuntimeVersion } else { $null }
            state = $state; restriction = $restriction; bindings = @(Read-NativeBindings $website)
        }
    })
    @{ server = [Environment]::MachineName.ToLowerInvariant(); total = $ordered.Count; limit = $limit; sites = $sites }
}

function Assert-ImportedConfiguration($website, $request) {
    if ($website.Id -ne $request.importedSiteId) { Fail 'The imported IIS site was replaced. Scan and register it again.' }
    $application = $website.Applications['/']
    $reason = Get-ImportRestriction $website $application ($application.VirtualDirectories['/'])
    if ($reason) { Fail $reason }
    # Binding shape matters only to actions that rewrite bindings. Environment, recycle and checks leave them alone,
    # so sites with win-acme certificates (WebHosting store, Centralized Certificate Store) still get those.
    if ($request.action -notin 'provision', 'update', 'addBinding') { return }
    $bindings = @(Read-NativeBindings $website)
    if ($bindings.Count -lt 1 -or $bindings.Count -gt 10) { Fail 'The imported IIS bindings changed outside DeploymentTool' }
    foreach ($binding in $bindings) {
        if ($binding.information -notmatch '^\*:\d+:.*$' -or $binding.protocol -notin 'http','https' -or
            ($binding.protocol -eq 'https' -and ($binding.sslFlags -ne 1 -or
                $binding.certificateStore -ne 'My' -or !$binding.certificateThumbprint))) {
            Fail 'The imported IIS site has bindings that must be managed directly in IIS'
        }
    }
}

function Protect-GitMetadata($manager, $siteName) {
    $section = $manager.GetApplicationHostConfiguration().GetSection('system.webServer/security/requestFiltering', $siteName)
    $segments = $section.GetCollection('hiddenSegments')
    foreach ($segment in $segments) {
        if ($segment.GetAttributeValue('segment') -eq '.git') { return }
    }
    $entry = $segments.CreateElement('add')
    $entry.SetAttributeValue('segment', '.git')
    $null = $segments.Add($entry)
}

function Use-PoolIdentityForAnonymousRequests($manager, $siteName) {
    $section = $manager.GetApplicationHostConfiguration().GetSection(
        'system.webServer/security/authentication/anonymousAuthentication', $siteName)
    $section.SetAttributeValue('userName', '')
    $section.SetAttributeValue('password', '')
}

function Grant-SiteRead($request) {
    $identity = [Security.Principal.NTAccount]::new('IIS AppPool', $request.appPoolName)
    $rule = [Security.AccessControl.FileSystemAccessRule]::new($identity, 'ReadAndExecute', 'ContainerInherit,ObjectInherit', 'None', 'Allow')
    $acl = Get-Acl -LiteralPath $request.physicalPath
    $acl.SetAccessRule($rule)
    Set-Acl -LiteralPath $request.physicalPath -AclObject $acl
}

function Set-PoolRuntime($pool, [string]$runtime) {
    $pool.ManagedRuntimeVersion = switch ($runtime) { 'net-v4' { 'v4.0' } 'net-v2' { 'v2.0' } default { '' } }
}

$manager = $null
try {
    $request = [Console]::In.ReadToEnd() | ConvertFrom-Json
    if ($request.action -eq 'restart') {
        $null = & "$env:SystemRoot\System32\iisreset.exe" /restart /noforce /timeout:55 2>&1
        $status = $LASTEXITCODE
        $services = @(Get-Service WAS,W3SVC | Where-Object { $_.Status -ne 'Running' })
        if ($status -ne 0 -or $services.Count) { Fail 'IIS restart did not complete successfully. Check WAS and W3SVC locally.' }
        '{"ok":true}'
        exit 0
    }

    $null = Add-Type -Path "$env:SystemRoot\System32\inetsrv\Microsoft.Web.Administration.dll"
    $manager = [Microsoft.Web.Administration.ServerManager]::new()
    if ($request.action -eq 'inventory') {
        Read-IisInventory $manager $request | ConvertTo-Json -Depth 6 -Compress
        exit 0
    }
    if ($request.importedServer) { Assert-LocalServer $request.importedServer }
    $website = $manager.Sites[$request.name]
    $pool = $manager.ApplicationPools[$request.appPoolName]
    $path = [IO.Path]::GetFullPath($request.physicalPath)
    if ([IO.Path]::GetDirectoryName($path) -ne $request.siteRoot -or $path -ne $request.physicalPath) { Fail 'Invalid managed site path' }
    Assert-PlainDirectory $path $false
    if ($request.action -eq 'provision' -and $null -eq $website) {
        if ($null -ne $pool) { Fail 'An IIS pool with the generated name already exists' }
        Assert-PathAvailable $manager $request
        Assert-PlainDirectory $path $true
        $pool = $manager.ApplicationPools.Add($request.appPoolName)
        $pool.ProcessModel.IdentityType = [Microsoft.Web.Administration.ProcessModelIdentityType]::ApplicationPoolIdentity
        Set-PoolRuntime $pool $request.runtime
        $website = $manager.Sites.Add($request.name, 'http', '*:80:deploymenttool.invalid', $path)
        $website.Applications['/'].ApplicationPoolName = $pool.Name
        Set-SiteBindings $manager $website $request.bindings
        Protect-GitMetadata $manager $website.Name
        Use-PoolIdentityForAnonymousRequests $manager $website.Name
        $manager.CommitChanges()
        Grant-SiteRead $request
    } elseif ($request.action -eq 'delete' -and $null -eq $pool -and ($null -eq $website -or $request.provisioning)) {
        # No worker-owned IIS objects were created, or a previous attempt removed them.
    } else {
        Assert-Ownership $manager $website $pool $request
        if ($request.importedServer) { Assert-ImportedConfiguration $website $request }
        if ($request.action -ne 'delete') { Assert-PathAvailable $manager $request }
        switch ($request.action) {
            'provision' {
                Assert-PlainDirectory $path $true
                Set-PoolRuntime $pool $request.runtime
                Set-SiteBindings $manager $website $request.bindings
                Protect-GitMetadata $manager $website.Name
                Use-PoolIdentityForAnonymousRequests $manager $website.Name
                $manager.CommitChanges()
                Grant-SiteRead $request
            }
            'update' {
                if ($request.applyRuntime) { Set-PoolRuntime $pool $request.runtime }
                if ($request.applyBindings) { Set-SiteBindings $manager $website $request.bindings }
                Protect-GitMetadata $manager $website.Name
                $manager.CommitChanges()
            }
            'addBinding' { Add-SiteBinding $manager $website $request.binding }
            'delete' {
                $null = $manager.Sites.Remove($website)
                $null = $manager.ApplicationPools.Remove($pool)
                $config = $manager.GetApplicationHostConfiguration()
                $config.RemoveLocationPath($request.name)
                $manager.CommitChanges()
            }
            'environment' {
                $variables = $pool.GetCollection('environmentVariables')
                foreach ($change in $request.changes) {
                    $existing = $null
                    foreach ($variable in $variables) {
                        if ($variable.GetAttributeValue('name') -eq $change.name) { $existing = $variable; break }
                    }
                    if ($null -ne $existing -and !$change.managed -and
                        $existing.GetAttributeValue('value') -cne $change.value) {
                        Fail 'The environment variable already exists outside DeploymentTool'
                    }
                    if ($null -eq $change.value) {
                        if ($null -ne $existing) { $null = $variables.Remove($existing) }
                    } elseif ($null -eq $existing) {
                        $entry = $variables.CreateElement('add')
                        $entry.SetAttributeValue('name', $change.name)
                        $entry.SetAttributeValue('value', $change.value)
                        $null = $variables.Add($entry)
                    } else {
                        $existing.SetAttributeValue('value', $change.value)
                    }
                }
                $manager.CommitChanges()
                if ($pool.State -eq 'Started') { $null = $pool.Recycle() }
            }
            'verify' {
                if (![IO.Directory]::Exists($path)) { Fail 'Site directory is missing' }
                Protect-GitMetadata $manager $website.Name
                $manager.CommitChanges()
            }
            'probeBinding' {
                if ($website.State -ne 'Started') { Fail 'IIS site is not started' }
                $expected = '*:{0}:{1}' -f $request.binding.port, $request.binding.hostname
                $binding = $website.Bindings | Where-Object {
                    $_.Protocol -eq $request.binding.protocol -and $_.BindingInformation -eq $expected
                }
                if (!$binding) { Fail 'The configured hostname binding is no longer available on this IIS site' }
            }
            'recycle' {
                if ($pool.State -eq 'Started') { $null = $pool.Recycle() }
            }
            default { Fail 'Unknown IIS action' }
        }
    }
    '{"ok":true}'
} catch {
    $message = $_.Exception.Message
    if ($ShowDiagnostic) { [Console]::Error.WriteLine(('{0} at {1}' -f $message, $_.ScriptStackTrace)) }
    if ($message.StartsWith('DT_ERROR:')) { [Console]::Error.WriteLine($message) }
    else { [Console]::Error.WriteLine('DT_ERROR:IIS configuration failed. Check binding conflicts, prerequisites and IIS permissions locally.') }
    exit 1
} finally {
    if ($manager) { $manager.Dispose() }
}
