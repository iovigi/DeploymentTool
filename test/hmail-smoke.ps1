# Install and exercise hMailServer only on an isolated Windows test runner.
$ErrorActionPreference = 'Stop'
$installer = Join-Path $env:RUNNER_TEMP 'hMailServer-x64.exe'
$url = 'https://github.com/hmailserver/hmailserver/releases/download/hMailServer-5.7.2-b3164/hMailServer-5.7.2-B3164-x64.exe'
$expected = '7aeba848eff2af24baefd9f327be54534c590b29d788ca85dc5206b7a692ed3f'
$adminPassword = [Guid]::NewGuid().ToString('N')

function Invoke-Mail($request) {
    $request.adminPassword = $adminPassword
    $script = Join-Path $PSScriptRoot '..\scripts\windows\hmail.ps1'
    $json = $request | ConvertTo-Json -Depth 6 -Compress
    $preference = $ErrorActionPreference
    try {
        $ErrorActionPreference = 'Continue'
        $result = @($json | & powershell.exe -NoProfile -NonInteractive -File $script 2>&1)
        $code = $LASTEXITCODE
    } finally { $ErrorActionPreference = $preference }
    $output = ($result | ForEach-Object { $_.ToString() }) -join [Environment]::NewLine
    if ($code -ne 0) { throw $output }
    return $output | ConvertFrom-Json
}

try {
    Write-Host 'Installing the published hMailServer x64 build'
    & curl.exe --fail --location --silent --show-error --max-time 120 --output $installer $url
    if ($LASTEXITCODE -ne 0 -or (Get-FileHash -LiteralPath $installer -Algorithm SHA256).Hash -ne $expected) {
        throw 'Could not verify the hMailServer installer checksum'
    }
    $installerArguments = @('/VERYSILENT', '/SUPPRESSMSGBOXES', '/NORESTART', '/USEINTERNALDBMS=true', "/ADMINPASSWORD=$adminPassword")
    $process = Start-Process -FilePath $installer -ArgumentList $installerArguments -Wait -PassThru
    if ($process.ExitCode -ne 0) { throw "hMailServer installer exited with $($process.ExitCode)" }
    (Get-Service hMailServer).WaitForStatus('Running', [TimeSpan]::FromSeconds(30))

    Write-Host 'Reading SMTP listeners and configuring a domain'
    $initial = Invoke-Mail @{ action = 'read'; offset = 0 }
    if (!$initial.smtp.Count) { throw 'No configured SMTP listeners were returned' }
    $domain = 'deploymenttool.example.test'
    $null = Invoke-Mail @{ action = 'domain'; domain = $domain; active = $true }

    Write-Host 'Creating a mailbox and an alias and updating forwarding'
    $address = 'sales@' + $domain
    $alias = 'info@' + $domain
    $destination = 'archive@example.test'
    $null = Invoke-Mail @{
        action = 'account'; domain = $domain; address = $address; active = $true
        password = [Guid]::NewGuid().ToString('N'); forwardTo = $destination; keepOriginal = $true
    }
    $null = Invoke-Mail @{ action = 'alias'; domain = $domain; address = $alias; active = $true; target = $address }
    $after = Invoke-Mail @{ action = 'read'; domain = $domain; offset = 0 }
    if ($after.accounts.Count -ne 1 -or $after.accounts[0].forwardTo -ne $destination -or !$after.accounts[0].keepOriginal -or
        $after.aliases.Count -ne 1 -or $after.aliases[0].target -ne $address) {
        throw 'Mailbox, forward or alias was not persisted'
    }
    $loopRejected = $false
    try {
        $null = Invoke-Mail @{ action = 'account'; domain = $domain; address = $address; active = $true;
            forwardTo = $alias; keepOriginal = $true }
    } catch {
        if ($_.Exception.Message -notmatch 'local mail forwarding loop') { throw }
        $loopRejected = $true
    }
    if (!$loopRejected) { throw 'The local forwarding loop was accepted' }
    $null = Invoke-Mail @{ action = 'account'; domain = $domain; address = $address; active = $false;
        forwardTo = $null; keepOriginal = $true }
    $final = Invoke-Mail @{ action = 'read'; domain = $domain; offset = 0 }
    if ($final.accounts[0].active -or $final.accounts[0].forwardTo) { throw 'The mailbox should be disabled and forwarding cleared' }
} finally {
    Stop-Service hMailServer -ErrorAction SilentlyContinue
    if (Test-Path -LiteralPath $installer) { Remove-Item -LiteralPath $installer -Force }
}
