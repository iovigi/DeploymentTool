const { exec } = require('child_process');
const { promisify } = require('util');
const execAsync = promisify(exec);

function runPS(script) {
  const encoded = Buffer.from(script, 'utf16le').toString('base64');
  return execAsync(`powershell.exe -NonInteractive -NoProfile -EncodedCommand ${encoded}`, {
    timeout: 30000,
  });
}

async function getSites() {
  const script = `
    Import-Module WebAdministration -ErrorAction Stop
    $sites = Get-WebSite | ForEach-Object {
      $binding = $_.Bindings.Collection | Select-Object -First 1
      [PSCustomObject]@{
        name         = $_.Name
        physicalPath = $_.PhysicalPath
        state        = $_.State
        appPool      = $_.ApplicationPool
        binding      = $binding.BindingInformation
        protocol     = $binding.Protocol
      }
    }
    $sites | ConvertTo-Json -Depth 3
  `;
  const { stdout } = await runPS(script);
  const text = stdout.trim();
  if (!text) return [];
  const data = JSON.parse(text);
  return Array.isArray(data) ? data : [data];
}

async function createSite({ name, physicalPath, appPoolName, bindings }) {
  const primaryBinding = bindings[0] || { protocol: 'http', port: 80, hostname: '' };
  const { protocol, port, hostname } = primaryBinding;
  const poolName = appPoolName || `${name}Pool`;

  const script = `
    Import-Module WebAdministration -ErrorAction Stop
    if (Test-Path "IIS:\\Sites\\${name}") { throw "Site '${name}' already exists" }
    if (!(Test-Path "IIS:\\AppPools\\${poolName}")) {
      New-WebAppPool -Name "${poolName}" | Out-Null
      Set-ItemProperty "IIS:\\AppPools\\${poolName}" managedRuntimeVersion ""
    }
    $site = New-WebSite -Name "${name}" -PhysicalPath '${physicalPath}' -Port ${port} -HostHeader "${hostname}" -ApplicationPool "${poolName}" -Force
    Write-Output "OK"
  `;
  await runPS(script);

  const extraBindings = bindings.slice(1);
  for (const b of extraBindings) {
    await addBinding(name, b);
  }
}

async function updateSite({ name, physicalPath, appPoolName, bindings }) {
  const primaryBinding = bindings[0] || { protocol: 'http', port: 80, hostname: '' };
  const script = `
    Import-Module WebAdministration -ErrorAction Stop
    Set-ItemProperty "IIS:\\Sites\\${name}" -Name physicalPath -Value '${physicalPath}'
    ${appPoolName ? `Set-ItemProperty "IIS:\\Sites\\${name}" -Name applicationPool -Value "${appPoolName}"` : ''}
    $site = Get-WebSite -Name "${name}"
    $site.Bindings.Collection | ForEach-Object { $_.Delete() }
    New-WebBinding -Name "${name}" -Protocol "${primaryBinding.protocol}" -Port ${primaryBinding.port} -HostHeader "${primaryBinding.hostname || ''}" -Force
    Write-Output "OK"
  `;
  await runPS(script);
}

async function deleteSite(name) {
  const script = `
    Import-Module WebAdministration -ErrorAction Stop
    if (!(Test-Path "IIS:\\Sites\\${name}")) { throw "Site '${name}' not found" }
    Remove-WebSite -Name "${name}"
    Write-Output "OK"
  `;
  await runPS(script);
}

async function restartAppPool(appPoolName) {
  const script = `
    Import-Module WebAdministration -ErrorAction Stop
    if (!(Test-Path "IIS:\\AppPools\\${appPoolName}")) { throw "App pool '${appPoolName}' not found" }
    Restart-WebAppPool -Name "${appPoolName}"
    Write-Output "OK"
  `;
  await runPS(script);
}

async function getSiteStatus(name) {
  const script = `
    Import-Module WebAdministration -ErrorAction Stop
    $site = Get-WebSite -Name "${name}"
    if (!$site) { throw "Site not found" }
    Write-Output $site.State
  `;
  const { stdout } = await runPS(script);
  return stdout.trim();
}

async function addBinding(siteName, { protocol, port, hostname }) {
  const script = `
    Import-Module WebAdministration -ErrorAction Stop
    New-WebBinding -Name "${siteName}" -Protocol "${protocol}" -Port ${port} -HostHeader "${hostname || ''}" -Force
    Write-Output "OK"
  `;
  await runPS(script);
}

module.exports = { getSites, createSite, updateSite, deleteSite, restartAppPool, getSiteStatus };
