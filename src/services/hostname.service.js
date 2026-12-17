const { randomBytes } = require('node:crypto');
const { domainToASCII } = require('node:url');
const { z } = require('zod');
const Site = require('../models/Site');
const SiteHostname = require('../models/SiteHostname');
const Operation = require('../models/Operation');
const { isSuperAdmin, projectFilter, requireProjectAdmin } = require('./access.service');

const id = z.string().regex(/^[a-f0-9]{24}$/i);
const LABEL = /^(?!-)[a-z0-9-]{1,63}(?<!-)$/;
// Infrastructure names that never become tenant subdomains, whatever the site's own list says.
const ALWAYS_RESERVED = ['www', 'api', 'admin', 'app', 'auth', 'connect', 'domainconnect', 'origin', 'mail', 'smtp',
  'imap', 'pop', 'pop3', 'mx', 'ns', 'ns1', 'ns2', 'ftp', 'cdn', 'static', 'status', 'dashboard', 'deploy', 'autodiscover',
  'autoconfig', 'webmail', 'cpanel', 'localhost'];

function error(status, message) {
  return Object.assign(new Error(message), { status, expose: true });
}

// Lowercase ASCII (punycode) FQDN without a trailing dot. No IP literals, wildcards, ports or single labels.
function normalizeHostname(value) {
  if (typeof value !== 'string') throw error(400, 'Enter a hostname');
  const trimmed = value.trim().toLowerCase().replace(/\.$/, '');
  const ascii = domainToASCII(trimmed);
  if (!ascii || ascii.length > 253 || ascii !== ascii.toLowerCase()) throw error(400, 'Invalid hostname');
  const labels = ascii.split('.');
  if (labels.length < 2 || !labels.every(label => LABEL.test(label))) throw error(400, 'Invalid hostname');
  if (!/^(?:[a-z]{2,63}|xn--[a-z0-9-]{1,59})$/.test(labels[labels.length - 1])) throw error(400, 'Invalid hostname');
  return ascii;
}

const domain = z.string().trim().toLowerCase().max(253).transform((value, ctx) => {
  if (!value) return '';
  try { return normalizeHostname(value); } catch { ctx.addIssue({ code: 'custom', message: 'Invalid domain' }); return z.NEVER; }
});
const policyInput = z.object({
  enabled: z.boolean(),
  platformDomain: domain.default(''),
  cloudflareZoneId: z.union([z.literal(''), z.string().regex(/^[a-f0-9]{32}$/)]).default(''),
  originAddress: z.union([z.literal(''), z.ipv4()]).default(''),
  verificationPrefix: z.string().regex(/^_[a-z0-9-]{1,40}$/).default('_dt-verify'),
  reservedLabels: z.array(z.string().regex(LABEL)).max(100).default([]),
  allowCustomDomains: z.boolean().default(true),
  maxHostnames: z.number().int().min(1).max(2000).default(200),
}).refine(value => !value.enabled || value.platformDomain, 'Set platformDomain to enable tenant hostnames');

function classify(hostname, policy) {
  const platform = policy.platformDomain;
  if (platform && (hostname === platform || hostname === 'www.' + platform)) {
    throw error(409, 'The platform hostnames are configured on the site itself');
  }
  if (platform && hostname.endsWith('.' + platform)) {
    const label = hostname.slice(0, -platform.length - 1);
    if (label.includes('.')) throw error(400, `Use a single label under ${platform}`);
    if (ALWAYS_RESERVED.includes(label) || (policy.reservedLabels || []).includes(label)) throw error(409, 'This subdomain is reserved');
    return 'subdomain';
  }
  if (!policy.allowCustomDomains) throw error(403, 'Custom domains are disabled for this site');
  return 'custom';
}

function instructions(record, policy) {
  if (record.kind === 'subdomain') {
    return {
      verification: null,
      routing: policy.cloudflareZoneId
        ? { managed: true, note: `DeploymentTool creates a proxied CNAME ${record.hostname} → ${policy.platformDomain}.` }
        : { managed: false, records: [{ type: 'CNAME', name: record.hostname, content: policy.platformDomain, proxied: true }] },
    };
  }
  return {
    verification: { type: 'TXT', name: `${policy.verificationPrefix}.${record.hostname}`, value: `dt-verify=${record.token}` },
    routing: {
      managed: false,
      records: policy.originAddress ? [{ type: 'A', name: record.hostname, content: policy.originAddress }] : [],
      note: 'Point the hostname at the origin: DNS-only, or proxied in the domain owner\'s own Cloudflare zone with SSL mode Full (strict).',
    },
  };
}

function view(record, policy) {
  const { token, __v, ...rest } = record.toObject ? record.toObject() : record;
  return { ...rest, ...instructions({ ...rest, token }, policy) };
}

async function scopedSite(siteId, user, select = 'name hostnamePolicy managed iisImport') {
  const site = await Site.findOne(projectFilter(user, id.parse(siteId))).select(select);
  if (!site) throw error(404, 'Site not found');
  return site;
}

function activePolicy(site) {
  const policy = site.hostnamePolicy;
  if (!policy?.enabled) throw error(409, 'Tenant hostnames are not enabled for this site');
  if (!site.managed || site.iisImport?.readOnly) throw error(409, 'Tenant hostnames require a managed site');
  return policy;
}

async function getPolicy(siteId, user) {
  const site = await scopedSite(siteId, user);
  return site.hostnamePolicy || { enabled: false };
}

async function setPolicy(siteId, input, user) {
  if (!isSuperAdmin(user)) throw error(403, 'Super administrator access required');
  const site = await scopedSite(siteId, user);
  site.hostnamePolicy = policyInput.parse(input);
  await site.save();
  return site.hostnamePolicy;
}

async function list(siteId, user) {
  const site = await scopedSite(siteId, user);
  const policy = site.hostnamePolicy || {};
  return (await SiteHostname.find({ site: site._id }).sort({ hostname: 1 })).map(record => view(record, policy));
}

async function get(siteId, hostname, user) {
  const site = await scopedSite(siteId, user);
  const record = await SiteHostname.findOne({ site: site._id, hostname: normalizeHostname(hostname) });
  if (!record) throw error(404, 'Hostname not found');
  return view(record, site.hostnamePolicy || {});
}

// Idempotent: registering the same hostname for the same site returns the existing record.
async function register(siteId, input, user) {
  requireProjectAdmin(user);
  const site = await scopedSite(siteId, user);
  const policy = activePolicy(site);
  const hostname = normalizeHostname(input?.hostname);
  const kind = classify(hostname, policy);
  const existing = await SiteHostname.findOne({ hostname });
  if (existing) {
    if (!existing.site.equals(site._id)) throw error(409, 'This hostname is registered elsewhere');
    return view(existing, policy);
  }
  if (await SiteHostname.countDocuments({ site: site._id }) >= policy.maxHostnames) throw error(409, 'The site has reached its hostname limit');
  try {
    const record = await SiteHostname.create({
      site: site._id, hostname, kind, token: randomBytes(16).toString('hex'), requestedBy: user.username,
    });
    return view(record, policy);
  } catch (err) {
    if (err.code === 11000) throw error(409, 'This hostname is registered elsewhere');
    throw err;
  }
}

async function queue(kind, siteId, hostname, user, allowed) {
  requireProjectAdmin(user);
  const site = await scopedSite(siteId, user);
  activePolicy(site);
  const name = normalizeHostname(hostname);
  const record = await SiteHostname.findOne({ site: site._id, hostname: name });
  if (!record) throw error(404, 'Hostname not found');
  if (!allowed.includes(record.status)) throw error(409, `The hostname is ${record.status}; wait for the current job`);
  const op = await Operation.create({
    kind, payload: { site: site.id, hostname: name }, site: site._id, requestedBy: user.username, mcpConnection: user.mcpConnection,
  });
  record.lastOperation = op._id;
  await record.save();
  return { _id: op.id, kind, status: op.status, hostname: name };
}

const activate = (siteId, hostname, user) => queue('hostname.activate', siteId, hostname, user, ['pending', 'failed', 'active']);
const remove = (siteId, hostname, user) => queue('hostname.remove', siteId, hostname, user, ['pending', 'failed', 'active']);
const check = (siteId, hostname, user) => queue('hostname.check', siteId, hostname, user, ['active', 'failed']);

const payload = z.object({ site: id, hostname: z.string().max(253) });

module.exports = {
  normalizeHostname, classify, policyInput, payload, ALWAYS_RESERVED,
  getPolicy, setPolicy, list, get, register, activate, remove, check,
};
