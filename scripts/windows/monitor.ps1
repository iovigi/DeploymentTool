$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
$ProgressPreference = 'SilentlyContinue'
$requests = [Console]::In.ReadToEnd()
$result = @{
    sampleErrors = @()
    events = @()
    metrics = @{}
    iis = @{ server = [Environment]::MachineName.ToLowerInvariant(); services = @(); sites = @() }
    technologies = @{ modules = @(); handlers = @(); runtimeVersions = @() }
}
try {
    $result.iis.services = @(Get-Service WAS,W3SVC | ForEach-Object {
        @{ name = $_.Name; status = $_.Status.ToString() }
    })
} catch { $result.sampleErrors += 'IIS services unavailable' }

try {
    $null = Add-Type -Path "$env:SystemRoot\System32\inetsrv\Microsoft.Web.Administration.dll"
    $manager = [Microsoft.Web.Administration.ServerManager]::new()
    try {
        $result.iis.sites = @($manager.Sites | ForEach-Object {
            try { $state = $_.State.ToString() } catch { $state = 'Unknown' }
            @{ name = $_.Name; state = $state; pool = $_.Applications['/'].ApplicationPoolName }
        })
        $result.technologies.iisVersion = (Get-ItemProperty -LiteralPath 'HKLM:\SOFTWARE\Microsoft\InetStp').VersionString
        $result.technologies.runtimeVersions = @($manager.ApplicationPools | ForEach-Object {
            if ($_.ManagedRuntimeVersion) { $_.ManagedRuntimeVersion } else { 'unmanaged' }
        } | Sort-Object -Unique)
        $config = $manager.GetApplicationHostConfiguration()
        $result.technologies.modules = @($config.GetSection('system.webServer/globalModules').GetCollection() |
            ForEach-Object { $_.GetAttributeValue('name') })
        $result.technologies.handlers = @($config.GetSection('system.webServer/handlers').GetCollection() |
            Where-Object { $_.GetAttributeValue('modules') -match 'FastCgi|Isapi|iisnode|AspNetCore|CgiModule' } |
            ForEach-Object { $_.GetAttributeValue('name') })
    } finally { $manager.Dispose() }
} catch { $result.sampleErrors += 'IIS inventory unavailable' }

try {
    $result.technologies.localServices = @(Get-Service | Where-Object {
        $_.Name -match '^(MSSQL(?:SERVER|\$.*)?|MySQL.*|MariaDB.*|postgresql.*|MongoDB.*|Redis.*|SMTPSVC|hMailServer|MESMTPCS)$'
    } | ForEach-Object { @{ name = $_.DisplayName; status = $_.Status.ToString() } })
} catch { $result.sampleErrors += 'Local database and mail service inventory unavailable' }

try {
    $os = Get-CimInstance Win32_OperatingSystem
    $result.metrics.os = $os.Caption
    $result.metrics.memoryBytes = [long]$os.TotalVisibleMemorySize * 1024
    $result.metrics.freeMemoryBytes = [long]$os.FreePhysicalMemory * 1024
    $cpu = Get-CimInstance Win32_PerfFormattedData_PerfOS_Processor -Filter "Name='_Total'"
    $result.metrics.cpuPercent = [int]$cpu.PercentProcessorTime
} catch { $result.sampleErrors += 'CPU or RAM metrics unavailable' }

try {
    $result.metrics.disks = @(Get-CimInstance Win32_LogicalDisk -Filter 'DriveType=3' |
        ForEach-Object { @{ drive = $_.DeviceID; bytes = [long]$_.Size; freeBytes = [long]$_.FreeSpace } })
} catch { $result.sampleErrors += 'Disk metrics unavailable' }

try {
    $cores = [Environment]::ProcessorCount
    $processes = @(Get-CimInstance Win32_PerfFormattedData_PerfProc_Process |
        Where-Object { $_.IDProcess -gt 0 -and $_.Name -ne '_Total' } |
        ForEach-Object {
            @{
                id = [int]$_.IDProcess; name = $_.Name
                cpuPercent = [Math]::Round([Math]::Min(100, [double]$_.PercentProcessorTime / $cores), 1)
                memoryBytes = [long]$_.WorkingSet
                ioBytesPerSecond = [long]$_.IODataBytesPersec
            }
        })
    foreach ($metric in 'cpuPercent','memoryBytes','ioBytesPerSecond') {
        $result.metrics[$metric + 'Leaders'] = @($processes | Sort-Object { $_[$metric] } -Descending | Select-Object -First 10)
    }
} catch { $result.sampleErrors += 'Per-process counters unavailable' }

foreach ($log in 'System','Application') {
    try {
        $events = Get-WinEvent -FilterHashtable @{ LogName = $log; Level = @(1,2,3) } -MaxEvents 20
        $result.events += @($events | ForEach-Object {
            $message = $_.Message
            if ($message -and $message.Length -gt 1200) { $message = $message.Substring(0, 1200) }
            @{
                log = $log; id = $_.Id; source = $_.ProviderName; level = $_.LevelDisplayName
                time = $_.TimeCreated.ToUniversalTime().ToString('o'); message = $message
            }
        })
    } catch {
        if ($_.FullyQualifiedErrorId -notlike 'NoMatchingEventsFound*') { $result.sampleErrors += "$log events unavailable" }
    }
}
$result | ConvertTo-Json -Depth 8 -Compress
