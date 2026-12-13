$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
function Fail([string]$message) { throw "DT_ERROR:$message" }

function Find-MailObject($collection, [string]$key, [string]$lookup) {
    try {
        if ($key -eq 'address') { return $collection.ItemByAddress($lookup) }
        return $collection.ItemByName($lookup)
    } catch {
        for ($errorCause = $_.Exception; $null -ne $errorCause; $errorCause = $errorCause.InnerException) {
            if ($errorCause.HResult -eq -2147352565) { return $null } # DISP_E_BADINDEX
        }
        throw
    }
}

function Assert-NoForwardLoop($domains, [string]$source, [string]$target) {
    $visited = @{}
    $visited[$source] = $true
    for ($step = 0; $target -and $step -lt 64; $step++) {
        if ($visited.ContainsKey($target)) { Fail 'This destination creates a local mail forwarding loop' }
        $visited[$target] = $true
        $name = $target.Substring($target.LastIndexOf('@') + 1)
        $domain = Find-MailObject $domains 'name' $name
        if (!$domain -or !$domain.Active) { return }
        $mailbox = Find-MailObject $domain.Accounts 'address' $target
        if ($mailbox) {
            if (!$mailbox.Active -or !$mailbox.ForwardEnabled) { return }
            $target = $mailbox.ForwardAddress
        } else {
            $alias = Find-MailObject $domain.Aliases 'name' $target
            if (!$alias -or !$alias.Active) { return }
            $target = $alias.Value
        }
    }
    if ($target) { Fail 'This local forwarding chain is too long to validate' }
}

function Get-MailboxSummary($account) {
    @{
        address = $account.Address
        active = [bool]$account.Active
        forwardTo = if ($account.ForwardEnabled) { $account.ForwardAddress } else { $null }
        keepOriginal = [bool]$account.ForwardKeepOriginal
        activeDirectory = [bool]$account.IsAD
    }
}

function Get-DkimSummary($domain) {
    @{
        enabled = [bool]$domain.DKIMSignEnabled
        selector = [string]$domain.DKIMSelector
        keyFile = [string]$domain.DKIMPrivateKeyFile
    }
}

function Get-SmtpListeners($settings) {
    $ports = $settings.TCPIPPorts
    $securityTypes = @('None', 'TLS', 'STARTTLS optional', 'STARTTLS required')
    for ($i = 0; $i -lt [Math]::Min($ports.Count, 100); $i++) {
        $port = $ports.Item($i)
        if ([int]$port.Protocol -ne 1) { continue }
        $security = [int]$port.ConnectionSecurity
        @{
            port = $port.PortNumber
            address = $port.Address
            security = if ($security -ge 0 -and $security -lt $securityTypes.Count) { $securityTypes[$security] } else { 'Unknown' }
        }
    }
}

try {
    $request = [Console]::In.ReadToEnd() | ConvertFrom-Json
    try { $app = New-Object -ComObject 'hMailServer.Application' }
    catch { Fail 'hMailServer COM is unavailable. Check the installed COM architecture and worker permissions.' }
    $authenticated = $app.Authenticate('Administrator', [string]$request.adminPassword)
    if (!$authenticated) { Fail 'hMailServer administrator authentication failed' }
    $domains = $app.Domains
    $domain = if ($request.domain) { Find-MailObject $domains 'name' $request.domain }
    $limit = 100

    switch ($request.action) {
        'read' {
            $offset = [int]$request.offset
            if (!$request.domain) {
                $page = @(for ($i = $offset; $i -lt [Math]::Min($domains.Count, $offset + $limit); $i++) {
                    $item = $domains.Item($i)
                    @{ name = $item.Name; active = [bool]$item.Active; dkim = (Get-DkimSummary $item) }
                })
                $result = @{
                    domains = $page; total = $domains.Count; offset = $offset; limit = $limit
                    smtp = @(Get-SmtpListeners $app.Settings)
                }
            } else {
                if (!$domain) { Fail 'Mail domain not found' }
                $accounts = $domain.Accounts
                $aliases = $domain.Aliases
                $result = @{
                    domain = $domain.Name; active = [bool]$domain.Active; offset = $offset; limit = $limit
                    dkim = (Get-DkimSummary $domain)
                    total = [Math]::Max($accounts.Count, $aliases.Count)
                    accounts = @(for ($i = $offset; $i -lt [Math]::Min($accounts.Count, $offset + $limit); $i++) {
                        Get-MailboxSummary ($accounts.Item($i))
                    })
                    aliases = @(for ($i = $offset; $i -lt [Math]::Min($aliases.Count, $offset + $limit); $i++) {
                        $alias = $aliases.Item($i)
                        @{ address = $alias.Name; target = $alias.Value; active = [bool]$alias.Active }
                    })
                }
            }
        }
        'domain' {
            if (!$domain) {
                $domain = $domains.Add()
                $domain.Name = $request.domain
            }
            $domain.Active = [bool]$request.active
            $null = $domain.Save()
            $result = @{ domain = $domain.Name; active = [bool]$domain.Active }
        }
        'dkim' {
            # The worker generated or located the key file under its protected DKIM folder before calling this.
            if (!$domain) { Fail 'Create the mail domain before configuring DKIM' }
            if ($request.enabled) {
                if (!$request.keyFile -or !(Test-Path -LiteralPath $request.keyFile)) { Fail 'The DKIM key file is missing' }
                $domain.DKIMPrivateKeyFile = [string]$request.keyFile
                $domain.DKIMSelector = [string]$request.selector
                $domain.DKIMHeaderCanonicalizationMethod = 2 # relaxed
                $domain.DKIMBodyCanonicalizationMethod = 2   # relaxed
                $domain.DKIMSigningAlgorithm = 2             # SHA-256
            }
            $domain.DKIMSignEnabled = [bool]$request.enabled
            $null = $domain.Save()
            $result = @{ domain = $domain.Name; dkim = (Get-DkimSummary $domain) }
        }
        'account' {
            if (!$domain) { Fail 'Create the mail domain before changing mailboxes' }
            $account = Find-MailObject $domain.Accounts 'address' $request.address
            $newAccount = !$account
            if ($newAccount) {
                if (!$request.password) { Fail 'Provide a password when creating a mailbox' }
                if (Find-MailObject $domain.Aliases 'name' $request.address) { Fail 'That address is already used by an alias' }
                $account = $domain.Accounts.Add()
                $account.Address = $request.address
            }
            if ($request.password -and $account.IsAD) { Fail 'Reset this mailbox password through Active Directory' }
            $active = if ($request.PSObject.Properties['active']) { [bool]$request.active } elseif ($newAccount) { $true } else { [bool]$account.Active }
            if ($active -and !$request.PSObject.Properties['forwardTo'] -and $account.ForwardEnabled) {
                Assert-NoForwardLoop $domains $request.address $account.ForwardAddress
            }
            if ($request.PSObject.Properties['forwardTo']) {
                if ($request.forwardTo) { Assert-NoForwardLoop $domains $request.address $request.forwardTo }
                $account.ForwardAddress = [string]$request.forwardTo
                $account.ForwardEnabled = [bool]$request.forwardTo
                $account.ForwardKeepOriginal = [bool]$request.keepOriginal
            }
            $account.Active = $active
            if ($request.password) { $account.Password = $request.password }
            $null = $account.Save()
            $result = Get-MailboxSummary $account
        }
        'alias' {
            if (!$domain) { Fail 'Create the mail domain before changing aliases' }
            if (Find-MailObject $domain.Accounts 'address' $request.address) { Fail 'That address is already used by a mailbox' }
            if ($request.active) { Assert-NoForwardLoop $domains $request.address $request.target }
            $alias = Find-MailObject $domain.Aliases 'name' $request.address
            if (!$alias) {
                $alias = $domain.Aliases.Add()
                $alias.Name = $request.address
            }
            $alias.Value = $request.target
            $alias.Active = [bool]$request.active
            $null = $alias.Save()
            $result = @{ address = $alias.Name; target = $alias.Value; active = [bool]$alias.Active }
        }
        default { Fail 'Unknown hMailServer operation' }
    }
    $result | ConvertTo-Json -Depth 6 -Compress
} catch {
    $message = $_.Exception.Message
    if (!$message.StartsWith('DT_ERROR:')) { $message = 'DT_ERROR:hMailServer could not complete the request. Check its service, COM permissions and server logs.' }
    [Console]::Error.WriteLine($message)
    exit 1
}
