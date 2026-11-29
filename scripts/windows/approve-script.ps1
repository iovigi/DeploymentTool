# Run locally as an administrator after reviewing the complete script.
param(
    [Parameter(Mandatory)][string]$ScriptPath,
    [Parameter(Mandatory)][string]$ApprovalDirectory,
    [Parameter(Mandatory)][string]$RunAs,
    [PSCredential]$Credential
)
$ErrorActionPreference = 'Stop'
$account = [Security.Principal.NTAccount]::new($RunAs)
$sid = $account.Translate([Security.Principal.SecurityIdentifier]).Value
$localUser = Get-LocalUser -SID $sid
if (!$localUser.Enabled) { throw 'Use an enabled dedicated local standard user' }
$admins = Get-LocalGroupMember -SID 'S-1-5-32-544'
if ($admins.SID.Value -contains $sid) { throw 'Use a standard user outside the Administrators group' }

if (!$Credential) {
    $Credential = Get-Credential -UserName $RunAs -Message 'Provide the local script account password for task registration'
}
if (!$Credential -or [Security.Principal.NTAccount]::new($Credential.UserName).Translate([Security.Principal.SecurityIdentifier]).Value -ne $sid) {
    throw 'The registration credential must match the script account'
}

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
$scheduler = New-Object -ComObject 'Schedule.Service'
$scheduler.Connect()
$folder = $scheduler.GetFolder('\')
$definition = $scheduler.NewTask(0)
$s4u = 2
$definition.Principal.UserId = $RunAs
$definition.Principal.LogonType = $s4u
$definition.Principal.RunLevel = 0 # Limited user token
$definition.Settings.MultipleInstances = 2 # Ignore new instances
$definition.Settings.ExecutionTimeLimit = 'PT45S'
$action = $definition.Actions.Create(0) # Execute a program
$action.Path = "$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe"
$action.Arguments = '-NoLogo -NoProfile -NonInteractive -File "' + $file + '"'
$action.WorkingDirectory = $directory

# Create or update without granting the run-as account access to modify the task.
$flags = 6 -bor 16
$security = 'D:P(A;;FA;;;SY)(A;;FA;;;BA)'
$null = $folder.RegisterTaskDefinition("DeploymentTool-$hash", $definition, $flags,
    $RunAs, $Credential.GetNetworkCredential().Password, $s4u, $security)
Write-Output $hash
