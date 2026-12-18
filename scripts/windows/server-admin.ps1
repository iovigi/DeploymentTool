# Fixed, parameterized server management actions. The worker calls this only after the locally approved
# server policy allowed the request (src/services/server-admin.service.js). The checks below are a second layer:
# registered site ownership, paths confined to the site directory, no links, no identity changes.
param([switch]$ShowDiagnostic)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
$ProgressPreference = 'SilentlyContinue'
function Fail([string]$message) { throw "DT_ERROR:$message" }
function Has($object, [string]$name) { return $null -ne $object -and $null -ne $object.PSObject.Properties[$name] }
$utf8 = New-Object System.Text.UTF8Encoding($false)

function Get-Sha256([byte[]]$bytes) {
    $sha = [Security.Cryptography.SHA256]::Create()
    try { return [BitConverter]::ToString($sha.ComputeHash($bytes)).Replace('-', '').ToLowerInvariant() } finally { $sha.Dispose() }
}

function Test-Glob([string[]]$patterns, [string]$relative) {
    $name = ($relative -split '/')[-1]
    foreach ($pattern in $patterns) {
        $p = $pattern.Replace('\', '/')
        $parts = ($p -split '(\*\*|\*|\?)') | ForEach-Object {
            switch -CaseSensitive ($_) { '**' { '.*' } '*' { '[^/]*' } '?' { '[^/]' } default { [regex]::Escape($_) } }
        }
        $regex = '^' + ($parts -join '') + '$'
        $subject = if ($p.Contains('/')) { $relative } else { $name }
        if ($subject -match $regex) { return $true }
    }
    return $false
}

# ---- Site ownership and paths ------------------------------------------------------------------------------------

function Get-SiteObjects($manager, $site) {
    $website = $manager.Sites[$site.name]
    if ($null -eq $website) { Fail 'The registered site no longer exists in IIS' }
    $application = $website.Applications['/']
    $directory = if ($application) { $application.VirtualDirectories['/'] }
    if (!$application -or !$directory) { Fail 'The IIS site has no root application' }
    $physical = [IO.Path]::GetFullPath([Environment]::ExpandEnvironmentVariables($directory.PhysicalPath)).TrimEnd('\')
    if ($application.ApplicationPoolName -ne $site.appPoolName -or $physical -ne $site.physicalPath) {
        Fail 'The IIS site no longer matches its registered pool and physical path. Re-import or redeploy it first.'
    }
    $pool = $manager.ApplicationPools[$site.appPoolName]
    if ($null -eq $pool) { Fail 'The IIS application pool could not be found' }
    @{ website = $website; pool = $pool; application = $application }
}

function Assert-PoolExclusive($manager, $website, $pool) {
    foreach ($candidate in $manager.Sites) {
        foreach ($application in $candidate.Applications) {
            if ($candidate.Name -eq $website.Name) { continue }
            if ($application.ApplicationPoolName -eq $pool.Name) {
                Fail "The application pool is shared with IIS site '$($candidate.Name)'; change it locally"
            }
        }
    }
}

function Assert-NoLinks([string]$root, [string]$target) {
    for ($dir = [IO.DirectoryInfo]::new($root); $null -ne $dir; $dir = $dir.Parent) {
        if (!$dir.Exists) { Fail 'The site directory is missing' }
        if ($dir.Attributes -band [IO.FileAttributes]::ReparsePoint) { Fail 'The site directory and its parents cannot be links or junctions' }
    }
    $current = $root
    foreach ($segment in $target.Substring($root.Length).Trim('\').Split([char]'\', [StringSplitOptions]::RemoveEmptyEntries)) {
        $current = Join-Path $current $segment
        if ([IO.Directory]::Exists($current) -or [IO.File]::Exists($current)) {
            $attributes = [IO.File]::GetAttributes($current)
            if ($attributes -band [IO.FileAttributes]::ReparsePoint) { Fail 'Paths inside the site cannot pass through links or junctions' }
        }
    }
}

function Resolve-SitePath($site, [string]$relative) {
    $root = $site.physicalPath
    $full = if ($relative) { [IO.Path]::GetFullPath((Join-Path $root ($relative.Replace('/', '\')))) } else { $root }
    $full = $full.TrimEnd('\')
    if ($full -ne $root -and !$full.StartsWith($root + '\', [StringComparison]::OrdinalIgnoreCase)) { Fail 'The path leaves the site directory' }
    if ($full.IndexOf(':', 2) -ge 0) { Fail 'Alternate data streams are not allowed' }
    Assert-NoLinks $root $full
    return $full
}

function Backup-File([string]$full, [string]$label) {
    $safe = ($label -replace '[^A-Za-z0-9._-]', '_')
    $folder = Join-Path $request.backupRoot ((Get-Date).ToUniversalTime().ToString('yyyyMMdd-HHmmss') + '-' + $request.operation + '\' + $safe)
    $null = [IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($folder))
    [IO.File]::Copy($full, $folder, $true)
    return $folder
}

function Write-Atomic([string]$full, [byte[]]$bytes) {
    $temp = Join-Path ([IO.Path]::GetDirectoryName($full)) ('.dt-' + [guid]::NewGuid().ToString('N') + '.tmp')
    [IO.File]::WriteAllBytes($temp, $bytes)
    try {
        if ([IO.File]::Exists($full)) { [IO.File]::Replace($temp, $full, [NullString]::Value) } else { [IO.File]::Move($temp, $full) }
    } finally { if ([IO.File]::Exists($temp)) { [IO.File]::Delete($temp) } }
}

# ---- IIS ----------------------------------------------------------------------------------------------------------

function Get-PoolSettings($pool) {
    $restart = $pool.Recycling.PeriodicRestart
    @{
        name = $pool.Name; state = [string]$pool.State; identityType = [string]$pool.ProcessModel.IdentityType
        managedRuntimeVersion = $pool.ManagedRuntimeVersion; managedPipelineMode = [string]$pool.ManagedPipelineMode
        enable32BitAppOnWin64 = $pool.Enable32BitAppOnWin64; startMode = [string]$pool.StartMode; autoStart = $pool.AutoStart
        queueLength = [int]$pool.QueueLength; idleTimeoutMinutes = [int]$pool.ProcessModel.IdleTimeout.TotalMinutes
        idleTimeoutAction = [string]$pool.ProcessModel.IdleTimeoutAction; maxProcesses = [int]$pool.ProcessModel.MaxProcesses
        loadUserProfile = $pool.ProcessModel.LoadUserProfile; pingingEnabled = $pool.ProcessModel.PingingEnabled
        startupTimeLimitSeconds = [int]$pool.ProcessModel.StartupTimeLimit.TotalSeconds
        shutdownTimeLimitSeconds = [int]$pool.ProcessModel.ShutdownTimeLimit.TotalSeconds
        periodicRestartMinutes = [int]$restart.Time.TotalMinutes
        periodicRestartSchedule = @($restart.Schedule | ForEach-Object { $_.Time.ToString('hh\:mm') })
        privateMemoryKB = [long]$restart.PrivateMemory; virtualMemoryKB = [long]$restart.Memory; requestsLimit = [long]$restart.Requests
        disallowOverlappingRotation = $pool.Recycling.DisallowOverlappingRotation
        cpuLimit = [long]$pool.Cpu.Limit; cpuAction = [string]$pool.Cpu.Action; rapidFailProtection = $pool.Failure.RapidFailProtection
        environmentVariableNames = @($pool.GetCollection('environmentVariables') | ForEach-Object { $_.GetAttributeValue('name') })
    }
}

function Set-PoolSettings($pool, $settings) {
    foreach ($property in $settings.PSObject.Properties) {
        $v = $property.Value
        switch ($property.Name) {
            'managedRuntimeVersion' { $pool.ManagedRuntimeVersion = [string]$v }
            'managedPipelineMode' { $pool.ManagedPipelineMode = [string]$v }
            'enable32BitAppOnWin64' { $pool.Enable32BitAppOnWin64 = [bool]$v }
            'startMode' { $pool.StartMode = [string]$v }
            'autoStart' { $pool.AutoStart = [bool]$v }
            'queueLength' { $pool.QueueLength = [long]$v }
            'idleTimeoutMinutes' { $pool.ProcessModel.IdleTimeout = [TimeSpan]::FromMinutes($v) }
            'idleTimeoutAction' { $pool.ProcessModel.IdleTimeoutAction = [string]$v }
            'maxProcesses' { $pool.ProcessModel.MaxProcesses = [long]$v }
            'loadUserProfile' { $pool.ProcessModel.LoadUserProfile = [bool]$v }
            'pingingEnabled' { $pool.ProcessModel.PingingEnabled = [bool]$v }
            'startupTimeLimitSeconds' { $pool.ProcessModel.StartupTimeLimit = [TimeSpan]::FromSeconds($v) }
            'shutdownTimeLimitSeconds' { $pool.ProcessModel.ShutdownTimeLimit = [TimeSpan]::FromSeconds($v) }
            'periodicRestartMinutes' { $pool.Recycling.PeriodicRestart.Time = [TimeSpan]::FromMinutes($v) }
            'periodicRestartSchedule' {
                $schedule = $pool.Recycling.PeriodicRestart.Schedule
                $schedule.Clear()
                foreach ($time in @($v)) { $null = $schedule.Add([TimeSpan]::Parse($time)) }
            }
            'privateMemoryKB' { $pool.Recycling.PeriodicRestart.PrivateMemory = [long]$v }
            'virtualMemoryKB' { $pool.Recycling.PeriodicRestart.Memory = [long]$v }
            'requestsLimit' { $pool.Recycling.PeriodicRestart.Requests = [long]$v }
            'disallowOverlappingRotation' { $pool.Recycling.DisallowOverlappingRotation = [bool]$v }
            'cpuLimit' { $pool.Cpu.Limit = [long]$v }
            'cpuAction' { $pool.Cpu.Action = [string]$v }
            'rapidFailProtection' { $pool.Failure.RapidFailProtection = [bool]$v }
            default { Fail "Application pool setting '$($property.Name)' is not managed by the policy" }
        }
    }
}

function Get-EnumText($element, [string]$name) {
    $attribute = $element.GetAttribute($name)
    $value = $attribute.Value
    foreach ($option in $attribute.Schema.GetEnumValues()) { if ($option.Value -eq $value) { return $option.Name } }
    return [string]$value
}

function Get-SiteSettings($manager, $website, $application) {
    $result = @{ effectiveConfigError = $null }
    try {
        $cfg = $manager.GetWebConfiguration($website.Name)
        $dd = $cfg.GetSection('system.webServer/defaultDocument')
        $result.defaultDocument = @{ enabled = $dd['enabled']; files = @($dd.GetCollection('files') | ForEach-Object { $_['value'] }) }
        $uc = $cfg.GetSection('system.webServer/urlCompression')
        $result.urlCompression = @{ doStatic = $uc['doStaticCompression']; doDynamic = $uc['doDynamicCompression'] }
        $cc = $cfg.GetSection('system.webServer/staticContent').GetChildElement('clientCache')
        $result.clientCache = @{ mode = Get-EnumText $cc 'cacheControlMode'; maxAgeSeconds = [long]([TimeSpan]$cc['cacheControlMaxAge']).TotalSeconds
            custom = $cc['cacheControlCustom'] }
        $caching = $cfg.GetSection('system.webServer/caching')
        $result.outputCaching = @{ enabled = $caching['enabled']; enableKernelCache = $caching['enableKernelCache']
            profiles = @($caching.GetCollection('profiles') | ForEach-Object { @{
                extension = $_['extension']; policy = Get-EnumText $_ 'policy'; kernelCachePolicy = Get-EnumText $_ 'kernelCachePolicy'
                durationSeconds = [long]([TimeSpan]$_['duration']).TotalSeconds; varyByQueryString = $_['varyByQueryString']
                varyByHeaders = $_['varyByHeaders']; location = Get-EnumText $_ 'location' } }) }
        $limits = $cfg.GetSection('system.webServer/security/requestFiltering').GetChildElement('requestLimits')
        $result.maxAllowedContentLength = [long]$limits['maxAllowedContentLength']
        $result.handlers = @($cfg.GetSection('system.webServer/handlers').GetCollection() | Select-Object -First 60 | ForEach-Object { @{
            name = $_['name']; path = $_['path']; verb = $_['verb']; modules = $_['modules']; scriptProcessor = $_['scriptProcessor'] } })
        try {
            $result.rewriteRules = @($cfg.GetSection('system.webServer/rewrite/rules').GetCollection() | ForEach-Object { $_['name'] })
        } catch { $result.rewriteRules = $null }
        $result.httpErrors = Get-EnumText $cfg.GetSection('system.webServer/httpErrors') 'errorMode'
    } catch {
        $result.effectiveConfigError = 'The site configuration (web.config) could not be read: ' + $_.Exception.Message
    }
    $result.preloadEnabled = $application.GetAttributeValue('preloadEnabled')
    return $result
}

function Set-SiteSettings($manager, $website, $application, $settings) {
    $apphost = $manager.GetApplicationHostConfiguration()
    foreach ($property in $settings.PSObject.Properties) {
        $v = $property.Value
        switch ($property.Name) {
            'defaultDocuments' {
                $section = $apphost.GetSection('system.webServer/defaultDocument', $website.Name)
                $section['enabled'] = $true
                $files = $section.GetCollection('files')
                $files.Clear()
                foreach ($name in @($v)) { $e = $files.CreateElement('add'); $e['value'] = $name; $null = $files.Add($e) }
            }
            'urlCompression' {
                $section = $apphost.GetSection('system.webServer/urlCompression', $website.Name)
                if (Has $v 'doStatic') { $section['doStaticCompression'] = [bool]$v.doStatic }
                if (Has $v 'doDynamic') { $section['doDynamicCompression'] = [bool]$v.doDynamic }
            }
            'clientCache' {
                $cc = $apphost.GetSection('system.webServer/staticContent', $website.Name).GetChildElement('clientCache')
                $cc['cacheControlMode'] = [string]$v.mode
                if (Has $v 'maxAgeSeconds') { $cc['cacheControlMaxAge'] = [TimeSpan]::FromSeconds($v.maxAgeSeconds) }
            }
            'outputCaching' {
                $section = $apphost.GetSection('system.webServer/caching', $website.Name)
                if (Has $v 'enabled') { $section['enabled'] = [bool]$v.enabled }
                if (Has $v 'enableKernelCache') { $section['enableKernelCache'] = [bool]$v.enableKernelCache }
                if (Has $v 'profiles') {
                    $profiles = $section.GetCollection('profiles')
                    $profiles.Clear()
                    foreach ($p in @($v.profiles)) {
                        $e = $profiles.CreateElement('add')
                        $e['extension'] = $p.extension; $e['policy'] = $p.policy; $e['kernelCachePolicy'] = $p.kernelCachePolicy
                        $e['duration'] = [TimeSpan]::FromSeconds($p.durationSeconds); $e['location'] = $p.location
                        if ($p.varyByQueryString) { $e['varyByQueryString'] = $p.varyByQueryString }
                        if ($p.varyByHeaders) { $e['varyByHeaders'] = $p.varyByHeaders }
                        $null = $profiles.Add($e)
                    }
                }
            }
            'maxAllowedContentLength' {
                $limits = $apphost.GetSection('system.webServer/security/requestFiltering', $website.Name).GetChildElement('requestLimits')
                $limits['maxAllowedContentLength'] = [long]$v
            }
            'preloadEnabled' { $application.SetAttributeValue('preloadEnabled', [bool]$v) }
            default { Fail "Site setting '$($property.Name)' is not managed by the policy" }
        }
    }
}

# ---- PHP ----------------------------------------------------------------------------------------------------------

function Read-Ini([string]$file) {
    $directives = [ordered]@{}; $extensions = @(); $zend = @()
    foreach ($line in [IO.File]::ReadAllLines($file)) {
        if ($line -match '^\s*([A-Za-z0-9_.]+)\s*=\s*(.*?)\s*$') {
            $name = $matches[1]; $value = $matches[2].Trim('"')
            if ($name -eq 'extension') { $extensions += $value }
            elseif ($name -eq 'zend_extension') { $zend += $value }
            else { $directives[$name] = $value }
        }
    }
    @{ directives = $directives; extensions = $extensions; zendExtensions = $zend }
}

function Set-IniLines([string[]]$lines, $directives) {
    $list = New-Object System.Collections.Generic.List[string]
    $list.AddRange([string[]]$lines)
    $changes = @()
    foreach ($property in $directives.PSObject.Properties) {
        $name = $property.Name; $value = $property.Value
        $pattern = '^\s*' + [regex]::Escape($name) + '\s*='
        $before = $null; $first = -1
        for ($i = 0; $i -lt $list.Count; $i++) {
            if ($list[$i] -match $pattern) {
                if ($first -lt 0) { $first = $i; $before = ($list[$i] -split '=', 2)[1].Trim() }
                else { $list[$i] = ';' + $list[$i] + ' ; superseded by DeploymentTool' }
            }
        }
        if ($null -eq $value) {
            if ($first -ge 0) { $list.RemoveAt($first) }
        } elseif ($first -ge 0) {
            $list[$first] = "$name = $value"
        } else {
            $commented = -1
            for ($i = 0; $i -lt $list.Count; $i++) { if ($list[$i] -match ('^\s*;\s*' + [regex]::Escape($name) + '\s*=')) { $commented = $i } }
            if ($commented -ge 0) { $list.Insert($commented + 1, "$name = $value") } else { $list.Add("$name = $value") }
        }
        $changes += @{ directive = $name; before = $before; after = $value }
    }
    return @{ lines = $list.ToArray(); changes = $changes }
}

function Get-PhpStartupProblems([string]$cgi, [string]$ini) {
    $exe = Join-Path ([IO.Path]::GetDirectoryName($cgi)) 'php.exe'
    $ErrorActionPreference = 'Continue' # PHP writes startup warnings to stderr
    $output = @(& $exe -c $ini -r 'echo PHP_EOL, PHP_VERSION;' 2>&1 | ForEach-Object { [string]$_ })
    $version = $null
    foreach ($line in $output) { if ($line -match '(\d+\.\d+\.\d+)\s*$') { $version = $matches[1] } }
    @{ version = $version
       problems = @($output | Where-Object { $_ -match 'Warning|Fatal|Error|Unable to load' } | Select-Object -Unique) }
}

function Get-SitePhpHandler($manager, $website) {
    try {
        foreach ($handler in $manager.GetWebConfiguration($website.Name).GetSection('system.webServer/handlers').GetCollection()) {
            $processor = [string]$handler['scriptProcessor']
            if ($processor -match 'php-cgi\.exe') { return @{ name = $handler['name']; path = $handler['path']; cgi = ($processor -split '\|')[0] } }
        }
    } catch { }
    return $null
}

function Get-FastCgiApp($manager, [string]$cgi) {
    $section = $manager.GetApplicationHostConfiguration().GetSection('system.webServer/fastCgi')
    foreach ($app in $section.GetCollection()) {
        if ([string]::Equals([string]$app['fullPath'], $cgi, [StringComparison]::OrdinalIgnoreCase)) { return $app }
    }
    return $null
}

function Get-FastCgiSettings($app) {
    if (!$app) { return $null }
    $env = @{}
    foreach ($e in $app.GetCollection('environmentVariables')) { $env[$e['name']] = $e['value'] }
    @{ fullPath = $app['fullPath']; arguments = $app['arguments']; maxInstances = $app['maxInstances']
       instanceMaxRequests = $app['instanceMaxRequests']; activityTimeout = $app['activityTimeout']
       requestTimeout = $app['requestTimeout']; idleTimeout = $app['idleTimeout']; queueLength = $app['queueLength']
       rapidFailsPerMinute = $app['rapidFailsPerMinute']; monitorChangesTo = $app['monitorChangesTo']; environmentVariables = $env }
}

function Assert-PhpPaths() {
    $cgi = [IO.Path]::GetFullPath($request.php.cgi); $ini = [IO.Path]::GetFullPath($request.php.iniFile)
    if (![IO.File]::Exists($cgi) -or ![IO.File]::Exists($ini)) { Fail 'The PHP paths in the server policy do not exist' }
    if ([IO.Path]::GetDirectoryName($cgi) -ne [IO.Path]::GetDirectoryName($ini)) { Fail 'php.ini must sit next to php-cgi.exe' }
    foreach ($path in $cgi, $ini, [IO.Path]::GetDirectoryName($cgi)) {
        if ([IO.File]::GetAttributes($path) -band [IO.FileAttributes]::ReparsePoint) { Fail 'PHP paths cannot be links' }
    }
    @{ cgi = $cgi; ini = $ini }
}

function Get-PhpPools($manager, [string]$cgi) {
    $pools = @{}
    foreach ($candidate in $manager.Sites) {
        $handler = Get-SitePhpHandler $manager $candidate
        if ($handler -and [string]::Equals($handler.cgi, $cgi, [StringComparison]::OrdinalIgnoreCase)) {
            $pools[$candidate.Applications['/'].ApplicationPoolName] = $candidate.Name
        }
    }
    return $pools
}

# ---- Main ---------------------------------------------------------------------------------------------------------

$manager = $null
try {
    $request = [Console]::In.ReadToEnd() | ConvertFrom-Json
    $params = $request.params
    $site = $request.site
    $null = Add-Type -Path "$env:SystemRoot\System32\inetsrv\Microsoft.Web.Administration.dll"
    $manager = [Microsoft.Web.Administration.ServerManager]::new()
    $objects = if ($site) { Get-SiteObjects $manager $site } else { $null }
    $result = @{ action = $request.action }

    switch ($request.action) {
        'iis.site.get' {
            $w = $objects.website
            $result.site = @{ id = $w.Id; name = $w.Name; state = [string]$w.State; physicalPath = $site.physicalPath
                appPoolName = $objects.pool.Name
                bindings = @($w.Bindings | ForEach-Object { @{ protocol = $_.Protocol; information = $_.BindingInformation } })
                applications = @($w.Applications | ForEach-Object { @{ path = $_.Path; pool = $_.ApplicationPoolName
                    virtualDirectories = @($_.VirtualDirectories | ForEach-Object { @{ path = $_.Path; physicalPath = $_.PhysicalPath } }) } })
                logDirectory = [Environment]::ExpandEnvironmentVariables($w.LogFile.Directory) }
            $result.settings = Get-SiteSettings $manager $w $objects.application
        }
        'iis.pool.get' {
            $result.pool = Get-PoolSettings $objects.pool
            $result.sharedWith = @(foreach ($s in $manager.Sites) { foreach ($a in $s.Applications) {
                if ($s.Name -ne $objects.website.Name -and $a.ApplicationPoolName -eq $objects.pool.Name) { $s.Name } } })
        }
        'iis.site.set' {
            $before = Get-SiteSettings $manager $objects.website $objects.application
            Set-SiteSettings $manager $objects.website $objects.application $params.settings
            $manager.CommitChanges()
            $manager.Dispose(); $manager = [Microsoft.Web.Administration.ServerManager]::new()
            $objects = Get-SiteObjects $manager $site
            $after = Get-SiteSettings $manager $objects.website $objects.application
            $result.changes = @{ before = $before; after = $after; requested = $params.settings }
            $result.note = 'Values are written to applicationHost.config for this site. A web.config that sets the same section overrides them; compare "after", which is the effective configuration.'
        }
        'iis.pool.set' {
            Assert-PoolExclusive $manager $objects.website $objects.pool
            $before = Get-PoolSettings $objects.pool
            Set-PoolSettings $objects.pool $params.settings
            $manager.CommitChanges()
            $manager.Dispose(); $manager = [Microsoft.Web.Administration.ServerManager]::new()
            $after = Get-PoolSettings $manager.ApplicationPools[$site.appPoolName]
            $result.changes = @{ before = $before; after = $after }
        }
        'iis.control' {
            $w = $objects.website; $p = $objects.pool
            if ($params.target -eq 'pool') { Assert-PoolExclusive $manager $w $p }
            $before = @{ site = [string]$w.State; pool = [string]$p.State }
            switch ("$($params.target):$($params.operation)") {
                'site:start' { $null = $w.Start() }
                'site:stop' { $null = $w.Stop() }
                'site:restart' { $null = $w.Stop(); Start-Sleep -Milliseconds 500; $null = $w.Start() }
                'pool:start' { if ($p.State -ne 'Started') { $null = $p.Start() } }
                'pool:stop' { if ($p.State -ne 'Stopped') { $null = $p.Stop() } }
                'pool:recycle' { if ($p.State -eq 'Started') { $null = $p.Recycle() } else { Fail 'The application pool is not started' } }
                'pool:restart' { if ($p.State -ne 'Stopped') { $null = $p.Stop() }
                    for ($i = 0; $i -lt 40 -and $p.State -ne 'Stopped'; $i++) { Start-Sleep -Milliseconds 250 }
                    $null = $p.Start() }
                default { Fail 'Unknown IIS control operation' }
            }
            Start-Sleep -Milliseconds 500
            $result.changes = @{ before = $before; after = @{ site = [string]$w.State; pool = [string]$p.State } }
        }
        'php.get' {
            $paths = Assert-PhpPaths
            $handler = Get-SitePhpHandler $manager $objects.website
            $ini = Read-Ini $paths.ini
            $extDir = if ($ini.directives['extension_dir']) { $ini.directives['extension_dir'] } else { Join-Path ([IO.Path]::GetDirectoryName($paths.cgi)) 'ext' }
            $missing = @($ini.extensions | Where-Object { !(Test-Path -LiteralPath (Join-Path $extDir "php_$_.dll")) -and !(Test-Path -LiteralPath (Join-Path $extDir $_)) })
            $duplicates = @($ini.extensions | Group-Object | Where-Object Count -gt 1 | ForEach-Object Name)
            $userIniName = if ($ini.directives.Contains('user_ini.filename')) { $ini.directives['user_ini.filename'] } else { '.user.ini' }
            $userIni = if ($userIniName) { Join-Path $site.physicalPath $userIniName }
            $startup = Get-PhpStartupProblems $paths.cgi $paths.ini
            $result.php = @{ sitePhpHandler = $handler; usesPolicyPhp = [bool]($handler -and [string]::Equals($handler.cgi, $paths.cgi, [StringComparison]::OrdinalIgnoreCase))
                version = $startup.version; startupProblems = $startup.problems; iniFile = $paths.ini; directives = $ini.directives
                extensions = $ini.extensions; zendExtensions = $ini.zendExtensions; missingExtensions = $missing; duplicateExtensions = $duplicates
                availableExtensions = @(Get-ChildItem -LiteralPath $extDir -Filter 'php_*.dll' -ErrorAction SilentlyContinue | ForEach-Object { $_.BaseName.Substring(4) })
                userIni = @{ file = $userIni; exists = [bool]($userIni -and [IO.File]::Exists($userIni))
                    directives = if ($userIni -and [IO.File]::Exists($userIni)) { (Read-Ini $userIni).directives } else { @{} } }
                fastCgi = Get-FastCgiSettings (Get-FastCgiApp $manager $paths.cgi) }
        }
        'php.site.set' {
            $paths = Assert-PhpPaths
            $ini = Read-Ini $paths.ini
            $name = if ($ini.directives.Contains('user_ini.filename')) { $ini.directives['user_ini.filename'] } else { '.user.ini' }
            if ($name -notmatch '^\.?[A-Za-z0-9._-]+\.ini$') { Fail 'Per-directory PHP settings are disabled (user_ini.filename) on this server' }
            $file = Resolve-SitePath $site $name
            $exists = [IO.File]::Exists($file)
            $lines = if ($exists) { [IO.File]::ReadAllLines($file) } else { @('; PHP settings managed by DeploymentTool') }
            $updated = Set-IniLines $lines $params.directives
            $backup = if ($exists) { Backup-File $file "$($site.name)\$name" } else { $null }
            Write-Atomic $file ($utf8.GetBytes(($updated.lines -join "`r`n") + "`r`n"))
            $ttl = if ($ini.directives.Contains('user_ini.cache_ttl')) { $ini.directives['user_ini.cache_ttl'] } else { '300' }
            $result.changes = @{ file = $file; backup = $backup; directives = $updated.changes }
            $result.note = "PHP rereads $name within user_ini.cache_ttl ($ttl seconds); recycle the pool to apply now."
        }
        'php.global.set' {
            $paths = Assert-PhpPaths
            $original = [IO.File]::ReadAllBytes($paths.ini)
            $before = Get-PhpStartupProblems $paths.cgi $paths.ini
            $lines = [IO.File]::ReadAllLines($paths.ini)
            $changes = @()
            if (Has $params 'directives') {
                $updated = Set-IniLines $lines $params.directives
                $lines = $updated.lines; $changes += $updated.changes
            }
            if (Has $params 'extensions') {
                $ini = Read-Ini $paths.ini
                $extDir = if ($ini.directives['extension_dir']) { $ini.directives['extension_dir'] } else { Join-Path ([IO.Path]::GetDirectoryName($paths.cgi)) 'ext' }
                $list = New-Object System.Collections.Generic.List[string]; $list.AddRange([string[]]$lines)
                foreach ($name in @($params.extensions.enable)) {
                    if (![IO.File]::Exists((Join-Path $extDir "php_$name.dll"))) { Fail "Extension '$name' is not installed in $extDir" }
                    $active = $list | Where-Object { $_ -match ('^\s*extension\s*=\s*"?(php_)?' + [regex]::Escape($name) + '(\.dll)?"?\s*$') }
                    if ($active) { continue }
                    $index = -1
                    for ($i = 0; $i -lt $list.Count; $i++) { if ($list[$i] -match ('^\s*;\s*extension\s*=\s*"?(php_)?' + [regex]::Escape($name) + '(\.dll)?"?\s*$')) { $index = $i; break } }
                    if ($index -ge 0) { $list[$index] = "extension=$name" } else { $list.Add("extension=$name") }
                    $changes += @{ extension = $name; after = 'enabled' }
                }
                foreach ($name in @($params.extensions.disable)) {
                    for ($i = 0; $i -lt $list.Count; $i++) {
                        if ($list[$i] -match ('^\s*extension\s*=\s*"?(php_)?' + [regex]::Escape($name) + '(\.dll)?"?\s*$')) { $list[$i] = ';' + $list[$i] }
                    }
                    $changes += @{ extension = $name; after = 'disabled' }
                }
                $lines = $list.ToArray()
            }
            $backup = Backup-File $paths.ini 'php.ini'
            Write-Atomic $paths.ini ($utf8.GetBytes(($lines -join "`r`n") + "`r`n"))
            $after = Get-PhpStartupProblems $paths.cgi $paths.ini
            $new = @($after.problems | Where-Object { $before.problems -notcontains $_ })
            if ($new.Count -or !$after.version) {
                [IO.File]::WriteAllBytes($paths.ini, $original)
                Fail ('PHP reported new startup problems, so php.ini was restored: ' + (($new | Select-Object -First 3) -join ' | '))
            }
            $recycled = @()
            if ($params.recyclePhpPools) {
                $pools = Get-PhpPools $manager $paths.cgi
                foreach ($poolName in $pools.Keys) {
                    $p = $manager.ApplicationPools[$poolName]
                    if ($p -and $p.State -eq 'Started') { $null = $p.Recycle(); $recycled += $poolName }
                }
            }
            $result.changes = @{ file = $paths.ini; backup = $backup; items = $changes; recycledPools = $recycled; phpVersion = $after.version }
            if (!$params.recyclePhpPools) { $result.note = 'Running php-cgi processes keep the old settings until their pools recycle or FastCGI restarts them.' }
        }
        'fastcgi.set' {
            $paths = Assert-PhpPaths
            $app = Get-FastCgiApp $manager $paths.cgi
            if (!$app) { Fail 'The policy PHP is not registered as a FastCGI application' }
            $before = Get-FastCgiSettings $app
            foreach ($property in $params.settings.PSObject.Properties) {
                $v = $property.Value
                switch ($property.Name) {
                    'monitorIniChanges' { $app['monitorChangesTo'] = if ($v) { $paths.ini } else { '' } }
                    'phpFcgiMaxRequests' {
                        $vars = $app.GetCollection('environmentVariables')
                        $existing = $vars | Where-Object { $_['name'] -eq 'PHP_FCGI_MAX_REQUESTS' } | Select-Object -First 1
                        if (!$existing) { $existing = $vars.CreateElement('environmentVariable'); $existing['name'] = 'PHP_FCGI_MAX_REQUESTS'; $existing['value'] = [string]$v; $null = $vars.Add($existing) }
                        else { $existing['value'] = [string]$v }
                    }
                    { $_ -in 'maxInstances', 'instanceMaxRequests', 'activityTimeout', 'requestTimeout', 'idleTimeout', 'queueLength', 'rapidFailsPerMinute' } {
                        $app[$property.Name] = [long]$v
                    }
                    default { Fail "FastCGI setting '$($property.Name)' is not managed by the policy" }
                }
            }
            $manager.CommitChanges()
            $manager.Dispose(); $manager = [Microsoft.Web.Administration.ServerManager]::new()
            $result.changes = @{ before = $before; after = Get-FastCgiSettings (Get-FastCgiApp $manager $paths.cgi) }
        }
        'file.list' {
            $start = Resolve-SitePath $site $params.path
            if (![IO.Directory]::Exists($start)) { Fail 'The folder does not exist' }
            $entries = New-Object System.Collections.Generic.List[object]
            $queue = New-Object System.Collections.Generic.Queue[object]
            $queue.Enqueue(@($start, 1))
            $truncated = $false
            while ($queue.Count -and !$truncated) {
                $item = $queue.Dequeue(); $dir = [IO.DirectoryInfo]::new($item[0])
                foreach ($child in $dir.EnumerateFileSystemInfos()) {
                    if ($entries.Count -ge 500) { $truncated = $true; break }
                    $relative = $child.FullName.Substring($site.physicalPath.Length).TrimStart('\').Replace('\', '/')
                    $isDir = $child -is [IO.DirectoryInfo]
                    $link = [bool]($child.Attributes -band [IO.FileAttributes]::ReparsePoint)
                    $entries.Add(@{ path = $relative; type = if ($link) { 'link' } elseif ($isDir) { 'directory' } else { 'file' }
                        size = if ($isDir) { $null } else { $child.Length }; modified = $child.LastWriteTimeUtc.ToString('o')
                        readable = !$isDir -and !(Test-Glob $request.files.denyRead $relative) })
                    if ($isDir -and !$link -and $child.Name -ne '.git' -and $child.Name -ne 'node_modules' -and $item[1] -lt $params.depth) {
                        $queue.Enqueue(@($child.FullName, ($item[1] + 1)))
                    }
                }
            }
            $result.root = $site.physicalPath; $result.entries = $entries; $result.truncated = $truncated
        }
        'file.read' {
            if (Test-Glob $request.files.denyRead $params.path) { Fail 'The server policy does not allow reading this file' }
            $file = Resolve-SitePath $site $params.path
            if (![IO.File]::Exists($file)) { Fail 'The file does not exist' }
            $info = [IO.FileInfo]::new($file)
            $limit = [Math]::Min([long]$request.files.maxReadBytes, $(if (Has $params 'length') { [long]$params.length } else { [long]$request.files.maxReadBytes }))
            $stream = [IO.File]::Open($file, 'Open', 'Read', 'ReadWrite')
            try {
                $sha = [Security.Cryptography.SHA256]::Create()
                $hash = [BitConverter]::ToString($sha.ComputeHash($stream)).Replace('-', '').ToLowerInvariant(); $sha.Dispose()
                $null = $stream.Seek([Math]::Min([long]$params.offset, $info.Length), 'Begin')
                $buffer = New-Object byte[] ([Math]::Max(0, [Math]::Min($limit, $info.Length - $stream.Position)))
                $read = 0
                while ($read -lt $buffer.Length) { $n = $stream.Read($buffer, $read, $buffer.Length - $read); if ($n -le 0) { break }; $read += $n }
            } finally { $stream.Dispose() }
            $strict = New-Object System.Text.UTF8Encoding($false, $true)
            $text = $null
            try { $text = $strict.GetString($buffer, 0, $read) } catch { }
            $result.file = @{ path = $params.path; size = $info.Length; modified = $info.LastWriteTimeUtc.ToString('o'); sha256 = $hash
                offset = [long]$params.offset; length = $read; truncated = ([long]$params.offset + $read) -lt $info.Length
                encoding = if ($null -ne $text) { 'utf8' } else { 'base64' }
                content = if ($null -ne $text) { $text.TrimStart([char]0xFEFF) } else { [Convert]::ToBase64String($buffer, 0, $read) } }
        }
        'file.write' {
            $bytes = if ($params.encoding -eq 'base64') { [Convert]::FromBase64String($params.content) } else { $utf8.GetBytes([string]$params.content) }
            if ($bytes.Length -gt [long]$request.files.maxWriteBytes) { Fail 'The file exceeds the policy size limit' }
            $file = Resolve-SitePath $site $params.path
            if ($file -eq $site.physicalPath) { Fail 'Name a file inside the site' }
            if ([IO.Directory]::Exists($file)) { Fail 'The path is a folder' }
            if ([IO.Path]::GetFileName($file) -ieq 'web.config') {
                try { $null = [xml]$utf8.GetString($bytes).TrimStart([char]0xFEFF) } catch { Fail 'web.config must be well-formed XML' }
            }
            $parent = [IO.Path]::GetDirectoryName($file)
            if (![IO.Directory]::Exists($parent)) {
                if (!$params.createDirectories) { Fail 'The parent folder does not exist; pass createDirectories=true' }
                $null = [IO.Directory]::CreateDirectory($parent)
                Assert-NoLinks $site.physicalPath $file
            }
            $exists = [IO.File]::Exists($file)
            $oldHash = if ($exists) { Get-Sha256 ([IO.File]::ReadAllBytes($file)) } else { $null }
            if (Has $params 'expectedSha256') {
                if ($params.expectedSha256 -eq 'absent' -and $exists) { Fail 'The file already exists' }
                if ($params.expectedSha256 -ne 'absent' -and $params.expectedSha256 -ne $oldHash) { Fail 'The file changed since it was read (SHA-256 mismatch). Read it again.' }
            }
            $backup = if ($exists) { Backup-File $file "$($site.name)\$($params.path)" } else { $null }
            Write-Atomic $file $bytes
            $result.changes = @{ path = $params.path; created = !$exists; previousSha256 = $oldHash; sha256 = Get-Sha256 $bytes
                size = $bytes.Length; backup = $backup }
            if ($site.physicalPath -match '\\releases\\') {
                $result.note = 'This site serves a release folder: the next deployment replaces it. Commit lasting changes to the repository.'
            }
        }
        'service.list' {
            $patterns = @($request.services.read) + @($request.services.control)
            $cim = @{}; Get-CimInstance Win32_Service | ForEach-Object { $cim[$_.Name] = $_ }
            $result.services = @(Get-Service | Where-Object { $n = $_.Name; ($patterns | Where-Object { $n -like $_ }).Count -gt 0 } | ForEach-Object {
                $c = $cim[$_.Name]
                @{ name = $_.Name; displayName = $_.DisplayName; status = [string]$_.Status; startType = [string]$_.StartType
                   processId = if ($c) { $c.ProcessId } else { $null }; account = if ($c) { $c.StartName } else { $null }
                   controllable = (@($request.services.control) | Where-Object { $_ -eq $n }).Count -gt 0 } })
        }
        'service.control' {
            $service = Get-Service -Name $params.name -ErrorAction SilentlyContinue
            if (!$service -or $service.Name -ine $params.name) { Fail 'Service not found' }
            $before = [string]$service.Status
            switch ($params.operation) {
                'start' { if ($service.Status -ne 'Running') { $service.Start() }; $service.WaitForStatus('Running', '00:01:00') }
                'stop' { if ($service.Status -ne 'Stopped') { $service.Stop() }; $service.WaitForStatus('Stopped', '00:01:00') }
                'restart' {
                    if ($service.Status -ne 'Stopped') { $service.Stop(); $service.WaitForStatus('Stopped', '00:01:00') }
                    $service.Start(); $service.WaitForStatus('Running', '00:01:00')
                }
            }
            $service.Refresh()
            $result.changes = @{ service = $service.Name; before = $before; after = [string]$service.Status }
        }
        'diag.events' {
            $levels = if ($params.level -eq 'error') { 1, 2 } else { 1, 2, 3 }
            $providers = 'W3SVC|WAS|IIS|iisnode|ASP\.NET|\.NET Runtime|Application Error|Windows Error Reporting|PHP|FastCGI|HttpEvent|Service Control Manager|MySQL|hMailServer|MongoDB|AspNetCore'
            $events = Get-WinEvent -FilterHashtable @{ LogName = 'Application', 'System'; Level = $levels; StartTime = (Get-Date).AddMinutes(-$params.minutes) } -MaxEvents 2000 -ErrorAction SilentlyContinue |
                Where-Object { $_.ProviderName -match $providers } | Select-Object -First $params.max
            $result.events = @($events | ForEach-Object { $m = [string]$_.Message
                @{ time = $_.TimeCreated.ToUniversalTime().ToString('o'); log = $_.LogName; provider = $_.ProviderName; id = $_.Id
                   level = $_.LevelDisplayName; message = if ($m.Length -gt 1500) { $m.Substring(0, 1500) + '...' } else { $m } } })
        }
        'diag.iislog' {
            $w = $objects.website
            $dir = Join-Path ([Environment]::ExpandEnvironmentVariables($w.LogFile.Directory)) ('W3SVC' + $w.Id)
            $latest = Get-ChildItem -LiteralPath $dir -Filter '*.log' -ErrorAction SilentlyContinue | Sort-Object LastWriteTime -Descending | Select-Object -First 1
            if (!$latest) { $result.log = @{ directory = $dir; lines = @(); note = 'No IIS log file yet' }; break }
            $stream = [IO.File]::Open($latest.FullName, 'Open', 'Read', 'ReadWrite')
            try {
                $take = [Math]::Min($stream.Length, 1048576); $null = $stream.Seek(-$take, 'End')
                $buffer = New-Object byte[] $take; $null = $stream.Read($buffer, 0, $take)
            } finally { $stream.Dispose() }
            $all = $utf8.GetString($buffer) -split "`r?`n" | Where-Object { $_ }
            $fields = $all | Where-Object { $_ -like '#Fields:*' } | Select-Object -Last 1
            $result.log = @{ file = $latest.FullName; fields = $fields; lines = @($all | Where-Object { $_ -notlike '#*' } | Select-Object -Last $params.lines) }
        }
        'diag.processes' {
            $php = @(Get-CimInstance Win32_Process -Filter "Name='php-cgi.exe'" -ErrorAction SilentlyContinue)
            $result.workerProcesses = @(foreach ($wp in $manager.WorkerProcesses) {
                if ($site -and $wp.AppPoolName -ne $site.appPoolName) { continue }
                $proc = Get-Process -Id $wp.ProcessId -ErrorAction SilentlyContinue
                $children = @($php | Where-Object ParentProcessId -eq $wp.ProcessId)
                @{ pid = $wp.ProcessId; appPool = $wp.AppPoolName; state = [string]$wp.State
                   cpuSeconds = if ($proc) { [Math]::Round($proc.CPU, 1) } else { $null }
                   workingSetMB = if ($proc) { [Math]::Round($proc.WorkingSet64 / 1MB, 1) } else { $null }
                   privateMB = if ($proc) { [Math]::Round($proc.PrivateMemorySize64 / 1MB, 1) } else { $null }
                   started = if ($proc) { $proc.StartTime.ToUniversalTime().ToString('o') } else { $null }
                   phpCgiProcesses = $children.Count
                   phpCgiWorkingSetMB = [Math]::Round((($children | Measure-Object WorkingSetSize -Sum).Sum) / 1MB, 1) }
            })
        }
        default { Fail 'Unknown server management action' }
    }
    $result | ConvertTo-Json -Depth 10 -Compress
} catch {
    $message = $_.Exception.Message
    if ($ShowDiagnostic) { [Console]::Error.WriteLine(('{0} at {1}' -f $message, $_.ScriptStackTrace)) }
    if ($message.StartsWith('DT_ERROR:')) { [Console]::Error.WriteLine($message) }
    else { [Console]::Error.WriteLine('DT_ERROR:Server management action failed: ' + ($message -replace '[\r\n]+', ' ').Substring(0, [Math]::Min(300, $message.Length))) }
    exit 1
} finally {
    if ($manager) { $manager.Dispose() }
}
