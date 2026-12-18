param([switch]$ShowDiagnostic)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
function Fail([string]$message) { throw "DT_ERROR:$message" }
function Trace-Stage([string]$message) {
    if ($ShowDiagnostic) { [Console]::Error.WriteLine($message) }
}

try {
    Trace-Stage 'Reading the approved task request'
    $request = [Console]::In.ReadLine() | ConvertFrom-Json
    Trace-Stage 'Checking the approved file and its parent directories'
    if ($request.hash -cnotmatch '^[0-9a-f]{64}$') { Fail 'Invalid script hash' }
    $directory = (Resolve-Path -LiteralPath $request.directory).Path
    $file = Join-Path $directory ($request.hash + '.ps1')
    if (!(Test-Path -LiteralPath $file -PathType Leaf)) { Fail 'Script hash has not been approved locally' }
    for ($item = [IO.FileInfo]::new($file); $null -ne $item;) {
        if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { Fail 'Approved scripts cannot use links or junctions' }
        if ($item -is [IO.FileInfo]) { $item = $item.Directory } else { $item = $item.Parent }
    }
    $text = [IO.File]::ReadAllText($file).Replace("`r`n", "`n")
    $sha = [Security.Cryptography.SHA256]::Create()
    try { $hash = [BitConverter]::ToString($sha.ComputeHash([Text.Encoding]::UTF8.GetBytes($text))).Replace('-', '').ToLowerInvariant() }
    finally { $sha.Dispose() }
    if ($hash -cne $request.hash) { Fail 'Approved script file has changed' }

    Trace-Stage 'Checking the local account and scheduled task policy'
    $account = [Security.Principal.NTAccount]::new($request.runAs)
    $sid = $account.Translate([Security.Principal.SecurityIdentifier]).Value
    $localUser = Get-LocalUser -SID $sid
    $admins = Get-LocalGroupMember -SID 'S-1-5-32-544'
    if (!$localUser.Enabled -or ($admins.SID.Value -contains $sid)) { Fail 'The configured script user must be a local standard user' }
    $taskName = "DeploymentTool-$hash"
    $task = Get-ScheduledTask -TaskPath '\' -TaskName $taskName -ErrorAction SilentlyContinue
    if (!$task) { Fail 'Script task has not been registered locally' }
    $taskSid = $task.Principal.UserId
    if ($taskSid -notmatch '^S-1-') {
        $taskSid = [Security.Principal.NTAccount]::new($taskSid).Translate([Security.Principal.SecurityIdentifier]).Value
    }
    $action = @($task.Actions)
    $arguments = '-NoLogo -NoProfile -NonInteractive -File "' + $file + '"'
    if ($task.Principal.RunLevel -ne 'Limited' -or $task.Principal.LogonType -ne 'S4U' -or $taskSid -ne $sid -or
        $action.Count -ne 1 -or $action[0].Execute -ne "$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe" -or
        $action[0].Arguments -cne $arguments -or $action[0].WorkingDirectory -ne $directory -or
        $task.Settings.ExecutionTimeLimit -ne 'PT45S' -or $task.Settings.MultipleInstances -ne 'IgnoreNew' -or $task.State -ne 'Ready') {
        Fail 'Task action, identity, execution limit or current state does not match the local policy'
    }

    Trace-Stage 'Reading the previous Task Scheduler run'
    # Read run state through the Task Scheduler COM API. Get-ScheduledTaskInfo can report a stale LastRunTime
    # (seen up to a minute behind on Windows Server 2022), which hid completed runs until the deadline.
    $scheduler = New-Object -ComObject 'Schedule.Service'
    $scheduler.Connect()
    $registered = $scheduler.GetFolder('\').GetTask($taskName)
    $previousRun = $registered.LastRunTime
    if ($previousRun -ge (Get-Date).AddSeconds(-1)) { Start-Sleep -Seconds 1 }
    $started = Get-Date
    Trace-Stage 'Requesting an on-demand task run'
    Start-ScheduledTask -TaskPath '\' -TaskName $taskName
    Trace-Stage 'Waiting for the task result'
    $elapsed = [Diagnostics.Stopwatch]::StartNew()
    do {
        Start-Sleep -Milliseconds 500
        $info = $scheduler.GetFolder('\').GetTask($taskName)
        $ready = 3 # TASK_STATE_READY
        if ($info.LastRunTime -gt $previousRun -and $info.LastRunTime -ge $started.AddSeconds(-1) -and
            $info.LastTaskResult -ne 267009 -and $info.State -eq $ready) {
            $code = $info.LastTaskResult
            Trace-Stage "Task Scheduler reported completion with result $code"
            if ($code -ne 0) { Fail "Approved task failed with Task Scheduler result $code" }
            @{ hash = $hash; exitCode = 0 } | ConvertTo-Json -Compress
            exit 0
        }
    } while ($elapsed.Elapsed.TotalSeconds -lt 55)
    try { Stop-ScheduledTask -TaskPath '\' -TaskName $taskName } catch {}
    Fail 'Approved task exceeded its execution deadline'
} catch {
    $message = $_.Exception.Message
    Trace-Stage ('{0} at {1}' -f $message, $_.ScriptStackTrace)
    if ($message.StartsWith('DT_ERROR:')) { [Console]::Error.WriteLine($message) }
    else { [Console]::Error.WriteLine('DT_ERROR:Approved script could not run. Check Task Scheduler and the approval directory locally.') }
    exit 1
}
