const { invoke } = require('./windows');
const { open } = require('../services/vault.service');
const { checkMailDomain } = require('../services/network.validation');
const hosts = require('../services/hosts.service');

async function mail(action, settings) {
  const adminPassword = process.env.HMAILSERVER_ADMIN_PASSWORD;
  if (!adminPassword) throw new Error('Configure HMAILSERVER_ADMIN_PASSWORD on the Windows worker');
  if (action === 'account' || action === 'alias') checkMailDomain(settings);
  const { encryptedPassword, ...request } = settings;
  if (encryptedPassword) {
    request.password = open({ name: settings.address, kind: 'hmail-password', encrypted: encryptedPassword });
  }
  const architecture = process.env.HMAILSERVER_COM_BITS || '64';
  if (!['32', '64'].includes(architecture)) throw new Error('HMAILSERVER_COM_BITS must be 32 or 64');
  return invoke('hmail.ps1', { ...request, action, adminPassword }, { use32Bit: architecture === '32' });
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
