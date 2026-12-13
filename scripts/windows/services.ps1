# Windows service operations for release pipelines. Reads one JSON request from stdin and writes one JSON result.
# Only NSSM-hosted services are supported: the program and working directory live in the service's Parameters key,
# so a release switch changes those two values and nothing else (arguments, environment, logs and account stay).
# Actions:
#   inspect   { services[] }                               -> account, state, program and directory of each service
#   stop      { services[{name,timeoutSeconds}] }          -> stops them in order and waits until they are stopped
#   configure { services[{name,application,directory}], baseDir?, restore } -> points them at a release
#   start     { services[{name,timeoutSeconds}] }          -> starts them in order and waits until they run
param([switch]$ShowDiagnostic)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
$ProgressPreference = 'SilentlyContinue'
function Fail([string]$message) { throw "DT_ERROR:$message" }

function Assert-Name([string]$name) {
    if ($name -notmatch '^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$') { Fail 'Invalid service name' }
}

function Get-FullPath([string]$value) {
    if ($value -notmatch '^[a-zA-Z]:\\') { Fail 'Service paths must be absolute local paths' }
    [IO.Path]::GetFullPath($value).TrimEnd('\')
}

function Get-ServiceInfo([string]$name) {
    Assert-Name $name
    $service = Get-CimInstance Win32_Service -Filter "Name='$name'"
    if ($null -eq $service) { Fail "Windows service '$name' was not found" }
    $image = ([string]$service.PathName).Trim().Trim('"')
    if ([IO.Path]::GetFileName($image) -ine 'nssm.exe') { Fail "Service '$name' is not hosted by NSSM; only NSSM services can follow releases" }
    $account = [string]$service.StartName
    if (!$account -or $account -ieq 'LocalSystem' -or $account -ieq 'NT AUTHORITY\SYSTEM' -or $account -ieq '.\LocalSystem') {
        Fail "Service '$name' runs as LocalSystem; give it its own account (for example NT SERVICE\$name) first"
    }
    $key = "HKLM:\SYSTEM\CurrentControlSet\Services\$name\Parameters"
    if (!(Test-Path -LiteralPath $key)) { Fail "Service '$name' has no NSSM parameters" }
    $parameters = Get-ItemProperty -LiteralPath $key
    @{
        name = $name; account = $account; state = [string]$service.State; startMode = [string]$service.StartMode
        application = [string]$parameters.Application; directory = [string]$parameters.AppDirectory
    }
}

function Wait-State([string]$name, [string]$state, [int]$seconds) {
    $until = (Get-Date).AddSeconds([Math]::Max(5, $seconds))
    do {
        $current = (Get-Service -Name $name).Status.ToString()
        if ($current -eq $state) { return }
        Start-Sleep -Milliseconds 500
    } while ((Get-Date) -lt $until)
    Fail "Service '$name' did not reach $state within $seconds s (it is $current)"
}

try {
    $request = [Console]::In.ReadToEnd() | ConvertFrom-Json
    switch ($request.action) {
        'inspect' {
            $result = @(foreach ($name in @($request.services)) { Get-ServiceInfo ([string]$name) })
            ConvertTo-Json -InputObject @{ services = $result } -Depth 4 -Compress
            exit 0
        }
        'stop' {
            foreach ($item in @($request.services)) {
                $info = Get-ServiceInfo ([string]$item.name)
                if ($info.state -ne 'Stopped') {
                    Stop-Service -Name $info.name -Force -NoWait
                    Wait-State $info.name 'Stopped' ([int]$item.timeoutSeconds)
                }
            }
            '{"ok":true}'
            exit 0
        }
        'configure' {
            $base = if ($request.baseDir) { Get-FullPath ([string]$request.baseDir) } else { $null }
            foreach ($item in @($request.services)) {
                $info = Get-ServiceInfo ([string]$item.name)
                if ($info.state -ne 'Stopped') { Fail "Service '$($info.name)' must be stopped before it is reconfigured" }
                $application = Get-FullPath ([string]$item.application)
                $directory = Get-FullPath ([string]$item.directory)
                if (!$request.restore) {
                    # A new release: both paths must be inside the pipeline's releases folder.
                    $releases = $base + '\releases\'
                    if (!$base -or !$application.StartsWith($releases, [StringComparison]::OrdinalIgnoreCase) -or
                        !$directory.StartsWith($releases, [StringComparison]::OrdinalIgnoreCase)) {
                        Fail 'Service paths must be inside the pipeline releases folder'
                    }
                }
                if (![IO.File]::Exists($application)) { Fail "Service program is missing: $application" }
                if (![IO.Directory]::Exists($directory)) { Fail "Service directory is missing: $directory" }
                $key = "HKLM:\SYSTEM\CurrentControlSet\Services\$($info.name)\Parameters"
                Set-ItemProperty -LiteralPath $key -Name Application -Value $application -Type ExpandString
                Set-ItemProperty -LiteralPath $key -Name AppDirectory -Value $directory -Type ExpandString
            }
            '{"ok":true}'
            exit 0
        }
        'start' {
            foreach ($item in @($request.services)) {
                $info = Get-ServiceInfo ([string]$item.name)
                if ($info.state -ne 'Running') {
                    Start-Service -Name $info.name
                    Wait-State $info.name 'Running' ([int]$item.timeoutSeconds)
                }
            }
            # NSSM reports Running as soon as it launches the program; give a crashing program time to show it.
            Start-Sleep -Seconds 5
            foreach ($item in @($request.services)) {
                $state = (Get-Service -Name ([string]$item.name)).Status.ToString()
                if ($state -ne 'Running') { Fail "Service '$($item.name)' stopped right after starting ($state); check its log" }
            }
            '{"ok":true}'
            exit 0
        }
        default { Fail 'Unknown service action' }
    }
} catch {
    $message = $_.Exception.Message
    if ($ShowDiagnostic) { [Console]::Error.WriteLine(('{0} at {1}' -f $message, $_.ScriptStackTrace)) }
    if ($message.StartsWith('DT_ERROR:')) { [Console]::Error.WriteLine($message) }
    else { [Console]::Error.WriteLine('DT_ERROR:Service operation failed. Check the service and its permissions locally.') }
    exit 1
}
