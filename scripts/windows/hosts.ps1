param([string]$TestPath)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
function Fail([string]$message) { throw "DT_ERROR:$message" }
$temp = $null
try {
    $request = [Console]::In.ReadToEnd() | ConvertFrom-Json
    $file = Join-Path $env:SystemRoot 'System32\drivers\etc\hosts'
    if ($TestPath) { $file = $TestPath } # Explicit path for local Windows smoke tests only.
    $item = Get-Item -LiteralPath $file -Force
    if ($item.PSIsContainer -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -or $item.Length -gt 262144) {
        Fail 'The Windows hosts file is not a regular file or is too large'
    }
    $parent = $item.Directory
    for (; $null -ne $parent; $parent = $parent.Parent) {
        if ($parent.Attributes -band [IO.FileAttributes]::ReparsePoint) { Fail 'The hosts path contains a junction or link' }
    }
    if ($request.action -eq 'read') {
        @{ bytes = [Convert]::ToBase64String([IO.File]::ReadAllBytes($file)) } | ConvertTo-Json -Compress
    } elseif ($request.action -eq 'write') {
        $bytes = [Convert]::FromBase64String($request.bytes)
        if ($bytes.Length -gt 262144) { Fail 'The updated hosts file is too large' }
        $temp = Join-Path $item.DirectoryName ([Guid]::NewGuid().ToString('N') + '.tmp')
        $backup = $file + '.deploymenttool.bak'
        [IO.File]::WriteAllBytes($temp, $bytes)
        if ((Get-FileHash -LiteralPath $file -Algorithm SHA256).Hash -ne $request.revision) {
            Fail 'The hosts file changed. Reload it before saving.'
        }
        if ((Test-Path -LiteralPath $backup) -and ((Get-Item -LiteralPath $backup -Force).Attributes -band [IO.FileAttributes]::ReparsePoint)) {
            Fail 'The hosts backup path is a junction or link'
        }
        [IO.File]::Replace($temp, $file, $backup)
        $flushed = $false
        if (!$TestPath) {
            try {
                $null = & "$env:SystemRoot\System32\ipconfig.exe" /flushdns
                $flushed = $LASTEXITCODE -eq 0
            } catch { }
        }
        @{ flushed = $flushed } | ConvertTo-Json -Compress
    } else { Fail 'Unknown hosts operation' }
} catch {
    $message = $_.Exception.Message
    if (!$message.StartsWith('DT_ERROR:')) { $message = 'DT_ERROR:Could not access the Windows hosts file. Check permissions and file locks locally.' }
    [Console]::Error.WriteLine($message)
    exit 1
} finally {
    if ($temp -and (Test-Path -LiteralPath $temp)) { Remove-Item -LiteralPath $temp -Force -ErrorAction SilentlyContinue }
}
