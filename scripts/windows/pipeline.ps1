# IIS operations for release pipelines. Reads one JSON request from stdin and writes one JSON result.
# Actions:
#   inspect  { site, withEnvironment }            -> pool, current root path, identity, optional pool variables
#   prepare  { release, baseDir, appPoolName, shared[{link,target}], writable[], serveDir, readers[], privateFiles[] }
#            -> junctions + ACLs; readers (service accounts) get read access to the release and its private files
#   activate { site, appPoolName, expected, path } -> switch the root virtual directory and recycle the pool
param([switch]$ShowDiagnostic)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
$ProgressPreference = 'SilentlyContinue'
function Fail([string]$message) { throw "DT_ERROR:$message" }

function Get-FullPath([string]$value) {
    if ($value -notmatch '^[a-zA-Z]:\\') { Fail 'Paths must be absolute local paths' }
    [IO.Path]::GetFullPath($value).TrimEnd('\')
}

function Assert-Inside([string]$child, [string]$parent) {
    if (!$child.StartsWith($parent + '\', [StringComparison]::OrdinalIgnoreCase)) { Fail 'Path is outside the pipeline base directory' }
}

function Assert-NoReparseAncestors([string]$path) {
    for ($dir = [IO.DirectoryInfo]::new($path); $null -ne $dir; $dir = $dir.Parent) {
        if ($dir.Exists -and ($dir.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
            Fail "Pipeline directories must not be junctions or links: $($dir.FullName)"
        }
    }
}

function Get-RootApplication($manager, [string]$siteName) {
    $website = $manager.Sites[$siteName]
    if ($null -eq $website) { Fail "IIS site '$siteName' was not found" }
    $application = $website.Applications['/']
    $directory = $application.VirtualDirectories['/']
    if ($null -eq $application -or $null -eq $directory) { Fail 'The IIS site has no root application' }
    @{ website = $website; application = $application; directory = $directory }
}

function Get-PoolAccount($pool) {
    switch ($pool.ProcessModel.IdentityType.ToString()) {
        'ApplicationPoolIdentity' { return "IIS AppPool\$($pool.Name)" }
        'NetworkService' { return 'NT AUTHORITY\NETWORK SERVICE' }
        'LocalService' { return 'NT AUTHORITY\LOCAL SERVICE' }
        'SpecificUser' { return $pool.ProcessModel.UserName }
        default { Fail 'Release pipelines do not run sites under LocalSystem' }
    }
}

function Grant-Access([string]$path, [string]$account, [string]$rights) {
    $output = & "$env:SystemRoot\System32\icacls.exe" ("\\?\" + $path) /grant ("{0}:(OI)(CI){1}" -f $account, $rights) /C /Q 2>&1
    if ($LASTEXITCODE -ne 0) { Fail "Could not grant $rights on $path ($($output | Select-Object -Last 1))" }
}

$manager = $null
try {
    $request = [Console]::In.ReadToEnd() | ConvertFrom-Json
    $null = Add-Type -Path "$env:SystemRoot\System32\inetsrv\Microsoft.Web.Administration.dll"
    $manager = [Microsoft.Web.Administration.ServerManager]::new()

    switch ($request.action) {
        'inspect' {
            $root = Get-RootApplication $manager $request.site
            $poolName = [string]$root.application.ApplicationPoolName
            $pool = $manager.ApplicationPools[$poolName]
            if ($null -eq $pool) { Fail 'The IIS application pool was not found' }
            foreach ($candidate in $manager.Sites) {
                foreach ($application in $candidate.Applications) {
                    if ($candidate.Name -eq $root.website.Name -and $application.Path -eq '/') { continue }
                    if ($application.ApplicationPoolName -eq $poolName) { Fail 'The IIS pool is shared with another application' }
                }
            }
            $environment = @{}
            if ($request.withEnvironment) {
                foreach ($variable in $pool.GetCollection('environmentVariables')) {
                    $environment[[string]$variable.GetAttributeValue('name')] = [string]$variable.GetAttributeValue('value')
                }
            }
            $state = try { $root.website.State.ToString() } catch { 'Unknown' }
            @{
                site = $root.website.Name; siteId = $root.website.Id; appPoolName = $poolName; state = $state
                physicalPath = [Environment]::ExpandEnvironmentVariables($root.directory.PhysicalPath).TrimEnd('\')
                identityType = $pool.ProcessModel.IdentityType.ToString(); environment = $environment
            } | ConvertTo-Json -Depth 4 -Compress
            exit 0
        }
        'prepare' {
            $base = Get-FullPath $request.baseDir
            $release = Get-FullPath $request.release
            Assert-Inside $release ($base + '\releases')
            Assert-NoReparseAncestors $release
            if (![IO.Directory]::Exists($release)) { Fail 'The release directory is missing' }
            $pool = $manager.ApplicationPools[$request.appPoolName]
            if ($null -eq $pool) { Fail 'The IIS application pool was not found' }
            $account = Get-PoolAccount $pool
            foreach ($item in @($request.shared)) {
                if ($null -eq $item) { continue }
                $link = Get-FullPath (Join-Path $release $item.link)
                $target = Get-FullPath (Join-Path $base $item.target)
                Assert-Inside $link $release
                Assert-Inside $target $base
                if ($target.StartsWith($base + '\releases\', [StringComparison]::OrdinalIgnoreCase)) { Fail 'Shared targets must be outside the releases directory' }
                if (![IO.Directory]::Exists($target)) { $null = [IO.Directory]::CreateDirectory($target) }
                $existing = Get-Item -LiteralPath $link -Force -ErrorAction SilentlyContinue
                if ($existing) {
                    if ($existing.Attributes -band [IO.FileAttributes]::ReparsePoint) { Fail "Shared path already is a link: $($item.link)" }
                    if (!$existing.PSIsContainer) { Fail "Shared path is a file in the repository: $($item.link)" }
                    if (@(Get-ChildItem -LiteralPath $link -Force).Count -gt 0) {
                        # Files the repository ships in a shared folder are added to shared storage when missing.
                        # Existing shared files always win; nothing in shared storage is overwritten or removed.
                        & "$env:SystemRoot\System32\robocopy.exe" $link $target /E /XC /XN /XO /XJ /R:1 /W:1 /NFL /NDL /NJH /NJS /NP | Out-Null
                        if ($LASTEXITCODE -ge 8) { Fail "Could not merge repository files into shared $($item.target) (robocopy $LASTEXITCODE)" }
                        Remove-Item -LiteralPath $link -Recurse -Force
                    } else {
                        Remove-Item -LiteralPath $link -Force
                    }
                }
                $parent = Split-Path -Parent $link
                if (![IO.Directory]::Exists($parent)) { $null = [IO.Directory]::CreateDirectory($parent) }
                $null = New-Item -ItemType Junction -Path $link -Target $target
                Grant-Access $target $account 'M'
            }
            Grant-Access $release $account 'RX'
            foreach ($reader in @($request.readers)) {
                if (!$reader) { continue }
                if ($reader -notmatch '^[A-Za-z0-9 ._-]{1,64}\\[A-Za-z0-9 ._$-]{1,80}$') { Fail 'Invalid service account name' }
                Grant-Access $release $reader 'RX'
                foreach ($relative in @($request.privateFiles)) {
                    if (!$relative) { continue }
                    $file = Get-FullPath (Join-Path $release $relative)
                    Assert-Inside $file $release
                    $output = & "$env:SystemRoot\System32\icacls.exe" $file /grant ("{0}:(R)" -f $reader) /C /Q 2>&1
                    if ($LASTEXITCODE -ne 0) { Fail "Could not grant read access on $relative ($($output | Select-Object -Last 1))" }
                }
            }
            foreach ($relative in @($request.writable)) {
                if (!$relative) { continue }
                $dir = Get-FullPath (Join-Path $release $relative)
                Assert-Inside $dir $release
                if (![IO.Directory]::Exists($dir)) { $null = [IO.Directory]::CreateDirectory($dir) }
                Grant-Access $dir $account 'M'
            }
            if ($request.serveDir) {
                $serve = Get-FullPath $request.serveDir
                if ($serve -ne $release) { Assert-Inside $serve $release }
                if (![IO.Directory]::Exists($serve)) { Fail 'The configured serve directory does not exist in the release' }
            }
            '{"ok":true}'
            exit 0
        }
        'activate' {
            $root = Get-RootApplication $manager $request.site
            if ($root.application.ApplicationPoolName -ne $request.appPoolName) { Fail 'The IIS site pool changed outside DeploymentTool' }
            $current = [Environment]::ExpandEnvironmentVariables($root.directory.PhysicalPath).TrimEnd('\')
            if ($current -ne $request.expected) { Fail 'The IIS physical path changed outside DeploymentTool; inspect the site before retrying' }
            $target = Get-FullPath $request.path
            if (![IO.Directory]::Exists($target)) { Fail 'The target directory is missing' }
            $root.directory.PhysicalPath = $target
            $manager.CommitChanges()
            $pool = $manager.ApplicationPools[$request.appPoolName]
            if ($pool.State -eq 'Started') { $null = $pool.Recycle() } else { $null = $pool.Start() }
            '{"ok":true}'
            exit 0
        }
        default { Fail 'Unknown pipeline action' }
    }
} catch {
    $message = $_.Exception.Message
    if ($ShowDiagnostic) { [Console]::Error.WriteLine(('{0} at {1}' -f $message, $_.ScriptStackTrace)) }
    if ($message.StartsWith('DT_ERROR:')) { [Console]::Error.WriteLine($message) }
    else { [Console]::Error.WriteLine('DT_ERROR:IIS pipeline operation failed. Check IIS permissions and paths locally.') }
    exit 1
} finally {
    if ($manager) { $manager.Dispose() }
}
