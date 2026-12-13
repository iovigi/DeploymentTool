const { invoke } = require('./windows');
const { open } = require('../services/vault.service');
const { checkMailDomain } = require('../services/network.validation');
const hosts = require('../services/hosts.service');
const dkim = require('./dkim');

async function mail(action, settings, { run: runOverride } = {}) {
  const adminPassword = process.env.HMAILSERVER_ADMIN_PASSWORD;
  if (!adminPassword) throw new Error('Configure HMAILSERVER_ADMIN_PASSWORD on the Windows worker');
  if (action === 'account' || action === 'alias') checkMailDomain(settings);
  const { encryptedPassword, ...request } = settings;
  if (encryptedPassword) {
    request.password = open({ name: settings.address, kind: 'hmail-password', encrypted: encryptedPassword });
  }
  const architecture = process.env.HMAILSERVER_COM_BITS || '64';
  if (!['32', '64'].includes(architecture)) throw new Error('HMAILSERVER_COM_BITS must be 32 or 64');
  const run = runOverride || (values => invoke('hmail.ps1', { ...values, adminPassword }, { use32Bit: architecture === '32' }));
  if (action === 'dkim') return configureDkim(request, run);
  const result = await run({ ...request, action });
  if (action === 'read') {
    if (result.dkim) result.dkim = await describeDkim(result.domain, result.dkim);
    if (Array.isArray(result.domains)) {
      for (const item of result.domains) item.dkim = await describeDkim(item.name, item.dkim);
    }
  }
  return result;
}

// Replaces the server-side key path with the DNS record to publish, for keys DeploymentTool manages.
async function describeDkim(domain, status) {
  if (!status) return null;
  const managed = Boolean(status.keyFile) && dkim.insideDirectory(status.keyFile);
  const record = status.selector && managed ? await dkim.readRecord(domain, status.selector, status.keyFile) : null;
  return { enabled: Boolean(status.enabled), selector: status.selector || null, managed, ...(record && { dns: record }) };
}

// Enables DKIM with the domain's existing managed key, or creates a key when there is none or a rotation is
// requested. A selector's key never changes once created, because its DNS record may already be published.
async function configureDkim({ domain, enabled, rotate, selector }, run) {
  const current = await run({ action: 'read', domain, offset: 0 });
  const status = current.dkim || {};
  if (!enabled) {
    const result = await run({ action: 'dkim', domain, enabled: false });
    return { domain, created: false, dkim: await describeDkim(domain, result.dkim) };
  }
  const managed = Boolean(status.keyFile) && dkim.insideDirectory(status.keyFile);
  const reusable = !rotate && status.selector && managed && await dkim.readRecord(domain, status.selector, status.keyFile);
  let keyFile = status.keyFile;
  let chosen = status.selector;
  let created = false;
  if (!reusable) {
    chosen = dkim.checkSelector(selector || dkim.defaultSelector());
    if (rotate && chosen === status.selector) throw new Error('Choose a new selector for the rotated key');
    keyFile = dkim.keyPath(domain, chosen);
    if (!await dkim.readRecord(domain, chosen, keyFile)) {
      ({ file: keyFile } = await dkim.createKey(domain, chosen));
      created = true;
    }
  }
  const result = await run({ action: 'dkim', domain, enabled: true, keyFile, selector: chosen });
  return { domain, created, dkim: await describeDkim(domain, result.dkim) };
}

async function editHosts(settings) {
  if (process.env.ALLOW_HOSTS_MANAGEMENT !== 'true') {
    throw new Error('Set ALLOW_HOSTS_MANAGEMENT=true on the Windows worker to enable hosts file management');
  }
  const { bytes } = await invoke('hosts.ps1', { action: 'read' });
  const current = Buffer.from(bytes, 'base64');
  let result = current;
  let flushed = null;
  if (settings) {
    result = hosts.replace(current, settings);
    if (!current.equals(result)) {
      ({ flushed } = await invoke('hosts.ps1', {
        action: 'write', revision: settings.revision, bytes: result.toString('base64'),
      }));
    }
  }
  const { revision, managed, external } = hosts.parse(result);
  return { revision, managed, external, flushed };
}

module.exports = { mail, editHosts };
