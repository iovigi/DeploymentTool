const { projectScope, projectFilter } = require('./access.service');
const { reserveAttempt } = require('./auth.service');
const { z } = require('zod');
const { isIP } = require('node:net');
const { createHash } = require('node:crypto');
const Operation = require('../models/Operation');
const ServerSnapshot = require('../models/ServerSnapshot');
const Site = require('../models/Site');
const VaultEntry = require('../models/VaultEntry');
const Pipeline = require('../models/Pipeline');
const network = require('./network.validation');
const { seal } = require('./vault.service');
const hostnames = require('./hostname.service');
const serverAdmin = require('./server-admin.service');

const id = z.string().regex(/^[a-f0-9]{24}$/i);
const name = z.string().trim().regex(/^[a-zA-Z0-9][a-zA-Z0-9 ._-]{0,63}$/);
const taskHash = z.string().regex(/^[a-f0-9]{64}$/);
const secretName = z.string().regex(/^[a-z0-9][a-z0-9._-]{0,63}$/);
// MONGODB_URI and JWT_SECRET are ordinary application settings here: the dashboard's and worker's own pools are
// protected (IIS_PROTECTED_SITES / IIS_PROTECTED_POOLS) and never receive Vault bindings.
const environment = z.string().regex(/^[A-Z_][A-Z0-9_]{0,63}$/)
  .refine(value => !/^(?:PATH$|PATHEXT$|COMSPEC$|SYSTEMROOT$|WINDIR$|TEMP$|TMP$|IIS_|APP_POOL_|ASPNETCORE_|DOTNET_|COR_|CORECLR_|NODE_|GIT_|PSMODULEPATH$|VAULT_KEY$)/.test(value),
    'Use an application-specific environment variable');
const repo = z.string().max(500).refine(value => {
  if (!value) return true;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !!url.hostname && !url.username && !url.password && !url.search && !url.hash;
  } catch { return false; }
}, 'Use an HTTPS Git URL without credentials');
const gitRef = z.string().regex(/^[a-zA-Z0-9_][a-zA-Z0-9_./-]{0,199}$/)
  .refine(value => !value.includes('..') && !value.includes('//') && !value.endsWith('/'), 'Invalid Git ref');

const binding = z.object({
  protocol: z.enum(['http', 'https']).default('http'),
  port: z.number().int().min(1).max(65535),
  hostname: z.string().trim().toLowerCase().max(253)
    .refine(value => !value || value.split('.').every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)), 'Invalid hostname'),
  certificateThumbprint: z.string().regex(/^[a-fA-F0-9]{40}$/).optional(),
}).superRefine((value, ctx) => {
  if (value.protocol === 'https' && (!value.hostname || !value.certificateThumbprint)) {
    ctx.addIssue({ code: 'custom', message: 'HTTPS requires a hostname and an installed certificate thumbprint' });
  }
});
const settings = z.object({
  physicalPath: z.string().trim().max(240).optional(),
  runtime: z.enum(['unmanaged', 'net-v4', 'net-v2']).optional(),
  bindings: z.array(binding).min(1).max(10).optional(),
  gitRepo: repo.optional(),
  gitBranch: gitRef.optional(),
  preDeployScript: z.string().max(32000).optional(),
  postDeployScript: z.string().max(32000).optional(),
});
const siteCreate = settings.extend({ name });
const siteUpdate = settings.extend({ id });
const siteId = z.object({ id });
const secretBinding = siteId.extend({ environment, secret: secretName.nullable() });
const scriptInput = z.object({ content: z.string().max(32000).refine(value => value.trim().length > 0) });
const restartInput = z.object({ confirm: z.literal(true) });
const secretInput = z.object({
  name: secretName,
  kind: z.enum(['database', 'smtp', 'service']),
  value: z.string().min(1).max(10000).refine(value => !value.includes('\0')),
});

const siteBinding = siteId.extend({
  binding: binding.refine(value => Boolean(value.hostname), 'Enter the IIS hostname'),
});
const server = z.string().trim().min(1).max(253).transform(value => value.toLowerCase())
  .refine(value => Boolean(isIP(value)) || value.split('.')
    .every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)), 'Enter an IIS server name or IP address');
const iisInventory = z.object({ server, offset: z.number().int().min(0).default(0) });
const iisImport = z.object({
  server,
  manageEligible: z.boolean().default(false),
  sites: z.array(z.object({ id: z.number().int().positive(), revision: taskHash })).min(1).max(50)
    .refine(items => new Set(items.map(item => item.id)).size === items.length, 'Select each IIS site once'),
});
const schemas = {
  'iis.inventory': iisInventory,
  'iis.import': iisImport,
  'site.bind': siteBinding,
  'mail.read': network.mailRead,
  'mail.domain': network.mailDomain,
  'mail.dkim': network.mailDkim,
  'mail.account': network.mailCreate.extend({ encryptedPassword: z.string().max(3000).optional() }),
  'mail.alias': network.mailAlias,
  'hosts.read': z.object({}),
  'hosts.save': network.hostsSave,
  'site.create': siteCreate,
  'site.update': siteUpdate,
  'site.delete': siteId,
  'site.health': siteId,
  'site.secret': secretBinding,
  'hostname.activate': hostnames.payload,
  'hostname.remove': hostnames.payload,
  'hostname.check': hostnames.payload,
  'iis.restart': restartInput,
  'script.run': z.object({ hash: taskHash }),
  'pipeline.refs': z.object({ id, branch: gitRef.optional() }),
  'server.admin': serverAdmin.payload,
  'vault.set': secretInput.omit({ value: true }).extend({
    encrypted: z.string().max(60000),
  }),
};

function hashScript(content) {
  return createHash('sha256').update(content.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n')).digest('hex');
}

async function enqueue(kind, input, user) {
  let payload = input;
  if (kind === 'script.run') payload = { hash: hashScript(scriptInput.parse(input).content) };
  if (kind === 'vault.set') {
    const { name, kind, value } = secretInput.parse(input);
    payload = { name, kind, encrypted: seal(value, name, kind) };
  }
  if (kind === 'mail.account') {
    const { password, ...settings } = network.mailAccount.parse(input);
    network.checkMailDomain(settings);
    payload = { ...settings, ...(password && {
      encryptedPassword: seal(password, settings.address, 'hmail-password'),
    }) };
  }
  if (kind === 'mail.alias') network.checkMailDomain(network.mailAlias.parse(input));
  if (kind === 'mail.read' && user.role === 'mail_reader') {
    await reserveAttempt('mcp:mail:' + user.id, 30, Math.floor(Date.now() / 900000));
  }
  const op = await Operation.create({
    kind, payload: schemas[kind].parse(payload), requestedBy: user.username, mcpConnection: user.mcpConnection,
  });
  return { _id: op.id, kind, status: op.status, ...(kind === 'script.run' && { hash: payload.hash }) };
}

async function serverSnapshot(admin) {
  const data = await ServerSnapshot.findById('local').lean();
  if (!data) return { status: 'waiting', iis: null, events: [], errors: [] };
  const { sampledAt, iis, metrics, events, technologies, sampleErrors } = data;
  return {
    status: Date.now() - +sampledAt > 130000 ? 'stale' : 'online',
    sampledAt, iis, metrics, technologies, errors: sampleErrors, ...(admin && { events }),
  };
}

async function listSites(user) {
  const [sites, snapshot, pipelines] = await Promise.all([
    Site.find(projectScope(user)).select('-preDeployScript -postDeployScript -secretBindings').sort({ name: 1 }).lean(),
    serverSnapshot(false), Pipeline.find({ valid: true }).select('summary').lean(),
  ]);
  const states = new Map((snapshot.status === 'online' ? snapshot.iis?.sites || [] : [])
    .map(site => [site.name.toLowerCase(), site.state]));
  const pipelineBySite = new Map(pipelines.map(item => [item._id, item.summary]));
  const telemetry = require('../telemetry/store').getStore().statuses(sites.map(site => String(site._id)));
  return sites.map(site => ({
    telemetry: telemetry[String(site._id)],
    ...site,
    iisState: (!site.iisImport || site.iisImport.server === snapshot.iis?.server) &&
      states.get(site.name.toLowerCase()) || 'Unknown',
    pipeline: pipelineBySite.get(site.name.trim().toLowerCase()) || null,
  }));
}

async function siteHealth(siteId, user) {
  const [site, snapshot] = await Promise.all([
    Site.findOne(projectFilter(user, id.parse(siteId))).select('name appPoolName provisioning iisImport lastDeployedAt').lean(),
    serverSnapshot(false),
  ]);
  if (!site) throw new Error('Site not found');
  const matchingHost = !site.iisImport || site.iisImport.server === snapshot.iis?.server;
  const native = matchingHost && snapshot.status === 'online' &&
    snapshot.iis?.sites?.find(item => item.name.toLowerCase() === site.name.toLowerCase());
  return {
    siteId: site._id, name: site.name, iisState: native?.state || 'Unknown',
    workerStatus: snapshot.status, sampledAt: snapshot.sampledAt, provisioning: Boolean(site.provisioning),
    lastDeployedAt: site.lastDeployedAt,
    telemetry: require('../telemetry/store').getStore().statuses([String(site._id)])[String(site._id)],
  };
}

async function queueSiteProbe(siteId, user) {
  const site = await Site.findOne(projectFilter(user, id.parse(siteId))).select('provisioning iisImport.readOnly').lean();
  if (!site) throw new Error('Site not found');
  if (site.provisioning || site.iisImport?.readOnly) throw new Error('HTTP checks require an active managed site');
  await reserveAttempt('mcp:probe:' + user.id, 30, Math.floor(Date.now() / 900000));
  const job = await Operation.create({ kind: 'site.health', site: site._id, payload: { id: siteId }, requestedBy: user.username });
  return { _id: job.id, status: job.status };
}

async function siteProbeResult(operationId, user) {
  const job = await Operation.findOne({ _id: id.parse(operationId), kind: 'site.health', ...projectScope(user, 'site') }).lean();
  if (!job || !await Site.exists(projectFilter(user, job.site))) throw new Error('Site health check not found');
  return { _id: job._id, status: job.status, result: job.result, error: job.error };
}

function listOperations() {
  return Operation.find().sort({ createdAt: -1 }).limit(100).lean();
}

function getOperation(operationId) {
  return Operation.findById(id.parse(operationId)).lean();
}

async function getMailInspection(operationId, user) {
  if (!user.mcpConnection) return null;
  return Operation.findOne({ _id: id.parse(operationId), kind: 'mail.read', mcpConnection: user.mcpConnection })
    .select('kind status result error').lean();
}

function listVault() {
  return VaultEntry.find().sort({ name: 1 }).lean();
}

// Variable and Vault entry names bound to a site; values stay in the Vault and the application pool.
async function siteSecrets(siteIdValue) {
  const site = await Site.findById(id.parse(siteIdValue)).select('name secretBindings').lean();
  if (!site) throw new Error('Site not found');
  return { siteId: String(site._id), name: site.name, bindings: site.secretBindings || {} };
}

module.exports = {
  enqueue, schemas, iisInventory, iisImport, siteBinding, siteCreate, siteUpdate, siteId, secretBinding, scriptInput, restartInput, secretInput,
  hashScript, gitRef, repo, environment, secretName, listSites, serverSnapshot, listOperations, getOperation, listVault, siteSecrets,
  siteHealth, queueSiteProbe, siteProbeResult, getMailInspection,
};
