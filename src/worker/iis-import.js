const { createHash } = require('node:crypto');
const Site = require('../models/Site');
const { siteCreate } = require('../services/management.service');
const { invoke } = require('./windows');
const { escapeRegex, importAnyPath, importRoots, isProtected, sitePath } = require('./site-paths');

const runtimes = { '': 'unmanaged', 'v4.0': 'net-v4', 'v2.0': 'net-v2' };

function assess(site) {
  if (isProtected(site.name, site.appPoolName)) return { reason: 'Protected IIS site or pool' };
  if (site.restriction) return { reason: site.restriction };
  let location;
  try { location = sitePath(site.physicalPath, importRoots(site.physicalPath)); }
  catch { return { reason: 'Physical path is outside the allowed site roots or uses an unsupported directory name' }; }

  const runtime = runtimes[site.managedRuntime];
  if (!runtime || !Object.hasOwn(runtimes, site.managedRuntime)) return { reason: 'Unsupported IIS runtime' };
  const bindings = [];
  const keys = new Set();
  for (const native of site.bindings) {
    const parsed = /^\*:(\d+):(.*)$/.exec(native.information);
    if (!parsed || !['http', 'https'].includes(native.protocol)) {
      return { reason: 'The site uses an IP-specific binding or an unsupported protocol' };
    }
    const [, port, hostname] = parsed;
    if (native.protocol === 'https' && (native.sslFlags !== 1 || native.certificateStore?.toLowerCase() !== 'my')) {
      return { reason: 'HTTPS uses settings outside the supported SNI certificate configuration' };
    }
    const key = [native.protocol, port, hostname.toLowerCase()].join(':');
    if (keys.has(key)) return { reason: 'The site has duplicate bindings' };
    keys.add(key);
    bindings.push({ protocol: native.protocol, port: Number(port), hostname,
      ...(native.certificateThumbprint && { certificateThumbprint: native.certificateThumbprint }) });
  }
  const parsed = siteCreate.safeParse({ name: site.name, physicalPath: location.physicalPath, runtime, bindings });
  if (!parsed.success) return { reason: 'The site name, path or bindings need configuration outside DeploymentTool' };
  return { settings: parsed.data };
}

function describe(site) {
  const { settings, reason } = assess(site);
  const revision = createHash('sha256').update(JSON.stringify([
    site.id, site.name, site.physicalPath, site.appPoolName, site.managedRuntime,
    site.bindings.map(binding => [
      binding.protocol, binding.information, binding.sslFlags, binding.certificateStore, binding.certificateThumbprint,
    ]).sort(), reason,
  ])).digest('hex');
  return { ...site, revision, eligible: Boolean(settings), reason, settings };
}

function scan(server, options) {
  // anyPath asks the scan to validate every site folder, not only those under the listed roots.
  return invoke('iis.ps1', { action: 'inventory', server, roots: importRoots(), anyPath: importAnyPath(), ...options });
}

async function existingSite(server, site) {
  return Site.findOne({ $or: [
    { name: { $regex: '^' + escapeRegex(site.name) + '$', $options: 'i' } },
    { 'iisImport.server': server, 'iisImport.siteId': site.id },
  ] }).select('_id');
}

async function inventory({ server, offset }) {
  const page = await scan(server, { offset });
  const rows = await Promise.all(page.sites.map(async raw => {
    const { settings, ...site } = describe(raw);
    return { ...site, registered: Boolean(await existingSite(page.server, site)) };
  }));
  return { server: page.server, total: page.total, offset, limit: page.limit, sites: rows };
}

async function register({ server, manageEligible, sites }) {
  const page = await scan(server, { ids: sites.map(site => site.id) });
  const live = new Map(page.sites.map(site => [site.id, describe(site)]));
  const results = [];
  for (const selected of sites) {
    const site = live.get(selected.id);
    if (!site || site.revision !== selected.revision) {
      results.push({ status: 'skipped', name: site?.name || 'IIS site ' + selected.id, reason: 'IIS changed since preview. Scan again.' });
      continue;
    }
    if (await existingSite(page.server, site)) {
      results.push({ status: 'alreadyRegistered', name: site.name });
      continue;
    }
    const pathAlreadyRegistered = manageEligible && site.eligible && await Site.exists({
      physicalPath: { $regex: '^' + escapeRegex(site.settings.physicalPath) + '$', $options: 'i' },
    });
    const managed = manageEligible && site.eligible && !pathAlreadyRegistered;
    const reason = site.reason || (pathAlreadyRegistered ? 'Physical path is already registered' :
      !managed ? 'Registered in inventory-only mode' : undefined);
    try {
      const record = await Site.create({
        name: site.name, physicalPath: site.physicalPath || '(not configured)', appPoolName: site.appPoolName,
        ...(site.settings || { bindings: [] }),
        managed,
        iisImport: {
          server: page.server, siteId: site.id, readOnly: !managed, reason,
          importedAt: new Date(), nativeRuntime: site.managedRuntime, nativeBindings: site.bindings,
        },
      });
      results.push({ status: 'imported', name: record.name, id: record.id, managed, reason });
    } catch (err) {
      if (err.code !== 11000) throw err;
      results.push({ status: 'alreadyRegistered', name: site.name });
    }
  }
  return { server: page.server, sites: results };
}

module.exports = { inventory, register, assess };
