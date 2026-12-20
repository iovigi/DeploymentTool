const path = require('node:path').win32;
const Site = require('../models/Site');
const VaultEntry = require('../models/VaultEntry');
const { isStillEnabled } = require('../services/github.service');
const imports = require('./iis-import');
const { csv, root, escapeRegex, isProtected, importRoots, sitePath } = require('./site-paths');
const network = require('./network');
const git = require('../services/git.service');
const service = require('../services/management.service');
const vault = require('../services/vault.service');
const hostnames = require('./hostnames');
const { runServerAdmin } = require('./server-admin');
const { invoke, checkHttp, checkSiteHttp } = require('./windows');
const { runPipeline, pipelineRefs } = require('./pipeline');
const { pipelineForSite } = require('../services/pipeline.schema');
const { setTimeout: delay } = require('node:timers/promises');

const defaults = [{ protocol: 'http', port: 80, hostname: '' }];

function configuration(site, action, extra = {}) {
  if (site.iisImport?.readOnly) throw new Error('This imported site is registered for inventory only');
  const proposed = service.siteCreate.parse({
    ...site.toObject(), bindings: site.bindings?.map(binding => ({
      protocol: binding.protocol, port: binding.port, hostname: binding.hostname || '',
      ...(binding.certificateThumbprint && { certificateThumbprint: binding.certificateThumbprint }),
    })),
  });
  if (isProtected(site.name, site.appPoolName)) throw new Error('This IIS site or pool is protected');
  if (!site.managed && !csv('IIS_LEGACY_SITES').includes(site.name.toLowerCase())) {
    throw new Error('Existing site requires local enrollment in IIS_LEGACY_SITES');
  }
  return {
    ...proposed, action, ...extra, appPoolName: site.appPoolName,
    ...sitePath(site.physicalPath, site.iisImport?.server ? importRoots(site.physicalPath) : [root()]),
    ...(site.iisImport?.server && { importedServer: site.iisImport.server, importedSiteId: site.iisImport.siteId }),
  };
}

function iis(site, action, extra) {
  return invoke('iis.ps1', configuration(site, action, extra), { genericError: action === 'environment' });
}

async function getSite(id) {
  const site = await Site.findById(id);
  if (!site) throw new Error('Site not found');
  return site;
}

async function createSite(payload) {
  let site = await Site.findOne({ name: { $regex: '^' + escapeRegex(payload.name) + '$', $options: 'i' } });
  if (site && (!site.provisioning || !site.managed || site.name !== payload.name)) throw new Error('Site name is already registered');
  const { physicalPath } = sitePath(payload.physicalPath || path.join(root(), payload.name.toLowerCase().replace(/[ .]+/g, '-')));
  if (!site) {
    site = new Site({ name: payload.name });
    site.appPoolName = 'DT-' + site.id;
    site.managed = true;
    site.provisioning = true;
  } else if (site.physicalPath.toLowerCase() !== physicalPath.toLowerCase()) {
    throw new Error('Retry provisioning with the original physical path');
  }
  const usedPath = await Site.findOne({ _id: { $ne: site._id }, physicalPath: { $regex:
    '^' + escapeRegex(physicalPath) + '$', $options: 'i' } });
  if (usedPath) throw new Error('Physical path is already registered');
  site.set({ ...payload, physicalPath, bindings: payload.bindings || defaults });
  configuration(site, 'provision');
  await site.save();
  await iis(site, 'provision');
  site.provisioning = false;
  await site.save();
  return { siteId: site.id, name: site.name };
}

async function updateSite({ id, ...settings }) {
  const site = await getSite(id);
  if (site.provisioning) throw new Error('Retry site creation to complete provisioning');
  if (settings.physicalPath && path.normalize(settings.physicalPath).toLowerCase() !== path.normalize(site.physicalPath).toLowerCase()) {
    throw new Error('Physical path is fixed after provisioning');
  }
  delete settings.physicalPath;
  site.set(settings);
  await iis(site, 'update', { applyBindings: !!settings.bindings, applyRuntime: !!settings.runtime });
  await site.save();
  return { siteId: site.id };
}

async function addSiteBinding({ id, binding }) {
  const site = await getSite(id);
  if (site.provisioning) throw new Error('Complete site provisioning first');
  const existing = site.bindings.find(item => item.hostname?.toLowerCase() === binding.hostname &&
    item.protocol === binding.protocol && item.port === binding.port);
  if (existing?.certificateThumbprint?.toLowerCase() !== binding.certificateThumbprint?.toLowerCase() && existing) {
    throw new Error('This binding already has a different certificate. Update it under Sites.');
  }
  if (!existing && site.bindings.length >= 10) throw new Error('The site already has 10 bindings');
  await iis(site, 'addBinding', { binding });
  if (!existing) {
    site.bindings.push(binding);
    await site.save();
  }
  return { siteId: site.id, binding };
}

async function deleteSite({ id }) {
  const site = await getSite(id);
  if (!site.iisImport?.server) await iis(site, 'delete', { provisioning: site.provisioning });
  // Imported IIS objects outlive their DeploymentTool registration.
  await site.deleteOne();
  return { siteId: id, name: site.name };
}

async function applyEnvironment(site, changes) {
  await iis(site, 'environment', { changes });
}

async function bindSecret({ id, environment, secret }) {
  const site = await getSite(id);
  if (site.provisioning) throw new Error('Complete site provisioning first');
  const managed = site.secretBindings.has(environment);
  if (secret === null && !managed) return { siteId: id, environment, secret };
  let value = null;
  if (secret !== null) {
    const entry = await VaultEntry.findOne({ name: secret }).select('+encrypted');
    if (!entry) throw new Error('Vault entry not found');
    value = vault.open(entry);
  }
  await applyEnvironment(site, [{ name: environment, value, managed }]);
  if (secret === null) site.secretBindings.delete(environment);
  else site.secretBindings.set(environment, secret);
  await site.save();
  return { siteId: id, environment, secret };
}

async function setVault(payload) {
  const value = vault.open(payload);
  await VaultEntry.findOneAndUpdate({ name: payload.name }, { $set: payload }, { upsert: true });
  const affected = [];
  for await (const site of Site.find()) {
    const changes = [...(site.secretBindings || [])].filter(([, secret]) => secret === payload.name)
      .map(([name]) => ({ name: service.environment.parse(name), value, managed: true }));
    if (!changes.length) continue;
    try { await applyEnvironment(site, changes); }
    catch { affected.push(site.name); }
  }
  if (affected.length) throw new Error('Vault saved. Reapply rotation after fixing IIS for: ' + affected.join(', '));
  return { name: payload.name, kind: payload.kind };
}

async function runApproved(hash) {
  if (!process.env.SCRIPT_APPROVAL_DIR || !process.env.SCRIPT_RUN_AS) {
    throw new Error('Script execution is disabled on the local worker');
  }
  try {
    return await invoke('run-approved.ps1', {
      hash, directory: process.env.SCRIPT_APPROVAL_DIR, runAs: process.env.SCRIPT_RUN_AS,
    }, { timeout: 75000 });
  } catch (error) {
    // Arbitrary scripts keep per-hash approval by design; point MCP clients at the policy-scoped tools instead.
    if (/has not been approved locally/.test(error.message)) {
      error.message += '. Arbitrary scripts need local approval of this exact SHA-256 (' + hash + '). For routine IIS, PHP, FastCGI, ' +
        'site file, service and diagnostic work use the policy-scoped tools (get_server_policy, get_iis_site_config, set_app_pool_config, ' +
        'get_php_config, write_site_file, control_site, ...), which need no per-script approval.';
    }
    throw error;
  }
}

async function restartIis() {
  if (process.env.ALLOW_IIS_RESTART !== 'true') throw new Error('Full IIS restart is disabled on the local worker');
  await invoke('iis.ps1', { action: 'restart' }, { timeout: 85000 });
  const until = Date.now() + 60000;
  do {
    const health = await checkHttp();
    if (health.ok) return { services: 'running', health };
    await delay(2000);
  } while (Date.now() < until);
  throw new Error('IIS services are running but /healthz did not return HTTP 200 within 60 seconds');
}

const operations = {
  'iis.inventory': imports.inventory,
  'iis.import': imports.register,
  'site.create': createSite,
  'site.update': updateSite,
  'site.bind': addSiteBinding,
  'site.health': async ({ id }) => {
    const site = await getSite(id);
    if (site.provisioning) throw new Error('Complete site provisioning first');
    const settings = configuration(site, 'probeBinding');
    const binding = settings.bindings?.find(item => item.protocol === 'https' && item.hostname) ||
      settings.bindings?.find(item => item.protocol === 'http' && item.hostname);
    if (!binding) throw new Error('HTTP health checks require a configured hostname binding');
    await invoke('iis.ps1', { ...settings, binding });
    return { checkedAt: new Date().toISOString(), protocol: binding.protocol, hostname: binding.hostname, ...await checkSiteHttp(binding) };
  },
  'mail.read': settings => network.mail('read', settings),
  'mail.domain': settings => network.mail('domain', settings),
  'mail.dkim': settings => network.mail('dkim', settings),
  'mail.account': settings => network.mail('account', settings),
  'mail.alias': settings => network.mail('alias', settings),
  'hosts.read': () => network.editHosts(),
  'hosts.save': network.editHosts,
  'site.delete': deleteSite,
  'site.secret': bindSecret,
  'iis.restart': restartIis,
  'script.run': ({ hash }) => runApproved(hash),
  'vault.set': setVault,
  'hostname.activate': hostnames.activate,
  'hostname.remove': hostnames.remove,
  'hostname.check': hostnames.check,
  'pipeline.refs': pipelineRefs,
  'server.admin': runServerAdmin,
};

async function runOperation(operation) {
  if (!Object.hasOwn(operations, operation.kind)) throw new Error('Unknown job type');
  return operations[operation.kind](service.schemas[operation.kind].parse(operation.payload), operation);
}

async function deploy(deployment, log, update = async () => {}) {
  const site = await getSite(deployment.site);
  if (site.provisioning) throw new Error('Complete site provisioning first');
  // A local pipeline file takes precedence: it is the administrator's enrollment for release deployments.
  const definition = await pipelineForSite(site.name);
  if (deployment.pipeline && !definition) throw new Error('The release pipeline for this site was removed or is invalid');
  const github = deployment.github?.key ? deployment.github : null;
  if (github && (!isStillEnabled(site, github, definition) ||
      (deployment.pipeline || null) !== (definition?.file || null) ||
      (definition && (deployment.branch !== github.branch || deployment.commit !== deployment.gitRef)))) {
    throw new Error('The GitHub Actions trigger no longer allows this deployment');
  }
  if (definition) return runPipeline(deployment, site, definition, log, update);
  await iis(site, 'verify');
  async function preDeploy() {
    if (!site.preDeployScript) return;
    log('Running approved pre-deploy task');
    await runApproved(service.hashScript(site.preDeployScript));
  }

  let commit;
  if (github) {
    log(`GitHub Actions run ${github.runId}, attempt ${github.attempt} on ${github.branch}`);
    await git.cloneOrFetch(site.gitRepo, site.physicalPath, log, { branch: github.branch });
    commit = await git.checkoutVerifiedWorkflow(site.physicalPath, github.branch, deployment.gitRef, log, preDeploy);
  } else {
    await preDeploy();
    await git.cloneOrFetch(site.gitRepo, site.physicalPath, log);
    commit = await git.checkout(site.physicalPath, deployment.gitRef, log);
  }
  if (site.postDeployScript) {
    log('Running approved post-deploy task');
    await runApproved(service.hashScript(site.postDeployScript));
  }
  await iis(site, 'recycle');
  await site.updateOne({ lastDeployedAt: new Date(), lastDeployedRef: deployment.gitRef });
  return commit;
}

module.exports = { runOperation, deploy };
