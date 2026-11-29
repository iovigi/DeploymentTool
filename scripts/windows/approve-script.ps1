# Run locally as an administrator after reviewing the complete script.
param(
    [Parameter(Mandatory)][string]$ScriptPath,
    [Parameter(Mandatory)][string]$ApprovalDirectory,
    [Parameter(Mandatory)][string]$RunAs
)
$ErrorActionPreference = 'Stop'
$account = [Security.Principal.NTAccount]::new($RunAs)
$sid = $account.Translate([Security.Principal.SecurityIdentifier]).Value
$localUser = Get-LocalUser -SID $sid
if (!$localUser.Enabled) { throw 'Use an enabled dedicated local standard user' }
$admins = Get-LocalGroupMember -SID 'S-1-5-32-544'
if ($admins.SID.Value -contains $sid) { throw 'Use a standard user outside the Administrators group' }

$source = [IO.File]::ReadAllText((Resolve-Path -LiteralPath $ScriptPath).Path)
$content = $source.Replace("`r`n", "`n")
if ([string]::IsNullOrWhiteSpace($content) -or $content.Length -gt 32000) {
    throw 'Use a nonempty script up to 32000 characters'
}
$sha = [Security.Cryptography.SHA256]::Create()
try { $hash = [BitConverter]::ToString($sha.ComputeHash([Text.Encoding]::UTF8.GetBytes($content))).Replace('-', '').ToLowerInvariant() }
finally { $sha.Dispose() }
$directory = (Resolve-Path -LiteralPath $ApprovalDirectory).Path
if ($directory -notmatch '^[A-Za-z]:\\[^"\r\n]+$') { throw 'Use a secured local approval directory' }
$file = Join-Path $directory "$hash.ps1"
[IO.File]::WriteAllText($file, $content, [Text.UTF8Encoding]::new($true))
$powerShell = "$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe"
$arguments = '-NoLogo -NoProfile -NonInteractive -File "' + $file + '"'
$action = New-ScheduledTaskAction -Execute $powerShell -Argument $arguments -WorkingDirectory $directory
$principal = New-ScheduledTaskPrincipal -UserId $RunAs -LogonType S4U -RunLevel Limited
$settings = New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Seconds 45)
Register-ScheduledTask -TaskName "DeploymentTool-$hash" -Action $action -Principal $principal -Settings $settings -Force | Out-Null
Write-Output $hash
