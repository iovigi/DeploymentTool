# Returns the locally approved server management policy. Refuses it unless the file, its approval record and their
# folder are plain local files that only SYSTEM, Administrators or TrustedInstaller can change, and the file's SHA-256
# matches the approval record written by approve-server-policy.ps1.
param([switch]$ShowDiagnostic)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
function Fail([string]$message) { throw "DT_ERROR:$message" }

$trusted = @('S-1-5-18', 'S-1-5-32-544', 'S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464')
$writeRights = [Security.AccessControl.FileSystemRights]'WriteData, AppendData, WriteExtendedAttributes, WriteAttributes, Delete, DeleteSubdirectoriesAndFiles, ChangePermissions, TakeOwnership'

function Assert-Protected([string]$path) {
    $item = Get-Item -LiteralPath $path -Force
    if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { Fail 'The server policy cannot use links or junctions' }
    $acl = Get-Acl -LiteralPath $path
    $owner = ([Security.Principal.NTAccount]$acl.Owner).Translate([Security.Principal.SecurityIdentifier]).Value
    if ($trusted -notcontains $owner) { Fail "The server policy item $path must be owned by Administrators or SYSTEM" }
    foreach ($rule in $acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])) {
        if ($rule.AccessControlType -ne 'Allow' -or ($rule.FileSystemRights -band $writeRights) -eq 0) { continue }
        if ($trusted -notcontains $rule.IdentityReference.Value) {
            Fail "The server policy item $path is writable by $($rule.IdentityReference.Value). Re-run approve-server-policy.ps1."
        }
    }
}

try {
    $request = [Console]::In.ReadToEnd() | ConvertFrom-Json
    $file = [IO.Path]::GetFullPath([string]$request.file)
    if ($file -notmatch '^[A-Za-z]:\\.+\.json$') { Fail 'Configure SERVER_POLICY_FILE as a local .json path' }
    if (![IO.File]::Exists($file)) { Fail 'Server management policy has not been approved locally (run approve-server-policy.ps1)' }
    $approval = $file + '.approved'
    if (![IO.File]::Exists($approval)) { Fail 'The server policy has no approval record. Re-run approve-server-policy.ps1.' }
    for ($dir = [IO.DirectoryInfo]::new([IO.Path]::GetDirectoryName($file)); $null -ne $dir.Parent; $dir = $dir.Parent) {
        if ($dir.Attributes -band [IO.FileAttributes]::ReparsePoint) { Fail 'The server policy folder cannot use links or junctions' }
    }
    Assert-Protected ([IO.Path]::GetDirectoryName($file))
    Assert-Protected $file
    Assert-Protected $approval

    $bytes = [IO.File]::ReadAllBytes($file)
    if ($bytes.Length -gt 65536) { Fail 'The server policy exceeds 64 KB' }
    $sha = [Security.Cryptography.SHA256]::Create()
    try { $hash = [BitConverter]::ToString($sha.ComputeHash($bytes)).Replace('-', '').ToLowerInvariant() } finally { $sha.Dispose() }
    $record = [IO.File]::ReadAllText($approval) | ConvertFrom-Json
    if ($record.sha256 -cne $hash) { Fail 'The server policy changed after approval. Review it and re-run approve-server-policy.ps1.' }
    $text = [Text.Encoding]::UTF8.GetString($bytes).TrimStart([char]0xFEFF)
    $null = $text | ConvertFrom-Json # must parse; Node reads the original text to keep arrays intact
    @{ policyText = $text; sha256 = $hash; approvedAt = $record.approvedAt; approvedBy = $record.approvedBy } | ConvertTo-Json -Depth 8 -Compress
} catch {
    $message = $_.Exception.Message
    if ($ShowDiagnostic) { [Console]::Error.WriteLine(('{0} at {1}' -f $message, $_.ScriptStackTrace)) }
    if ($message.StartsWith('DT_ERROR:')) { [Console]::Error.WriteLine($message) }
    else { [Console]::Error.WriteLine('DT_ERROR:The server policy could not be read. Check the policy file locally.') }
    exit 1
}
