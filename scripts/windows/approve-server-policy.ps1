# Run locally as an administrator after reviewing the complete policy file.
# Copies the reviewed policy to the protected policy folder, restricts it to SYSTEM and Administrators,
# and records its SHA-256. The worker refuses the policy if it changes afterwards or becomes writable by others.
param(
    [Parameter(Mandatory)][string]$PolicyPath,
    [string]$Destination = (Join-Path $env:ProgramData 'DeploymentTool\policy\server-admin.json')
)
$ErrorActionPreference = 'Stop'
$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
if (!([Security.Principal.WindowsPrincipal]$identity).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    throw 'Run this script from an elevated administrator session'
}
$source = (Resolve-Path -LiteralPath $PolicyPath).Path
$bytes = [IO.File]::ReadAllBytes($source)
if ($bytes.Length -eq 0 -or $bytes.Length -gt 65536) { throw 'Use a nonempty policy up to 64 KB' }
$text = [Text.Encoding]::UTF8.GetString($bytes).TrimStart([char]0xFEFF)
$policy = $text | ConvertFrom-Json
if ($policy.version -ne 1 -or $null -eq $policy.grants) { throw 'The policy needs "version": 1 and a "grants" list' }
$known = 'iis.read', 'iis.write', 'iis.control', 'php.read', 'php.write', 'php.global.write', 'fastcgi.write',
    'file.read', 'file.write', 'service.read', 'service.control', 'diag.read'
foreach ($grant in @($policy.grants)) { if ($known -notcontains $grant) { throw "Unknown grant '$grant'" } }

$folder = [IO.Path]::GetDirectoryName([IO.Path]::GetFullPath($Destination))
if (![IO.Directory]::Exists($folder)) { $null = [IO.Directory]::CreateDirectory($folder) }
$protected = 'O:BAG:SYD:PAI(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)'
$dirAcl = New-Object Security.AccessControl.DirectorySecurity
$dirAcl.SetSecurityDescriptorSddlForm($protected)
Set-Acl -LiteralPath $folder -AclObject $dirAcl

$sha = [Security.Cryptography.SHA256]::Create()
try { $hash = [BitConverter]::ToString($sha.ComputeHash($bytes)).Replace('-', '').ToLowerInvariant() } finally { $sha.Dispose() }
[IO.File]::WriteAllBytes($Destination, $bytes)
$record = @{ sha256 = $hash; approvedAt = (Get-Date).ToUniversalTime().ToString('o'); approvedBy = $identity.Name; source = $source }
[IO.File]::WriteAllText("$Destination.approved", ($record | ConvertTo-Json -Compress), [Text.UTF8Encoding]::new($false))
foreach ($file in $Destination, "$Destination.approved") {
    $fileAcl = New-Object Security.AccessControl.FileSecurity
    $fileAcl.SetSecurityDescriptorSddlForm('O:BAG:SYD:PAI(A;;FA;;;SY)(A;;FA;;;BA)')
    Set-Acl -LiteralPath $file -AclObject $fileAcl
}
Write-Output "Approved server policy $hash"
Write-Output "Grants: $(@($policy.grants) -join ', ')"
