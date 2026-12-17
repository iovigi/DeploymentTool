// Worker side of tenant hostnames: ownership proof, DNS, IIS binding + certificate, health.
const dns = require('node:dns');
const tls = require('node:tls');
const https = require('node:https');
const path = require('node:path');
const Site = require('../models/Site');
const SiteHostname = require('../models/SiteHostname');
const cloudflare = require('../services/cloudflare.service');
const { normalizeHostname, classify } = require('../services/hostname.service');
const { isProtected } = require('./site-paths');
const { invoke } = require('./windows');

const WACS = () => process.env.WACS_PATH || 'C:\\MailServer\\win-acme\\wacs.exe';
const BACKUPS = () => process.env.HOSTNAME_BACKUP_DIR || path.join(process.env.ProgramData || 'C:\\ProgramData', 'DeploymentTool', 'backups', 'hostnames');
// Public resolvers: never the local hosts file or a split-horizon view of the server.
const RESOLVERS = () => (process.env.HOSTNAME_DNS_RESOLVERS || '1.1.1.1,8.8.8.8').split(',').map(item => item.trim()).filter(Boolean);
const friendlyName = hostname => 'dt-hostname:' + hostname;
// IIS Centralized Certificate Store folder. When set, certificates live there as <hostname>.pfx: one IIS change per
// activation and none on renewal. Empty keeps certificates in the WebHosting store with win-acme's IIS installation.
const CCS = () => process.env.IIS_CCS_PATH || '';

function resolver() {
  const value = new dns.promises.Resolver({ timeout: 4000, tries: 2 });
  value.setServers(RESOLVERS());
  return value;
}

async function lookup(fn) {
  try { return await fn(); } catch (error) {
    if (['ENODATA', 'ENOTFOUND', 'NXDOMAIN'].includes(error.code)) return [];
    throw new Error(`Public DNS lookup failed (${error.code || error.message})`);
  }
}

async function verifyOwnership(record, policy) {
  const name = `${policy.verificationPrefix}.${record.hostname}`;
  const values = (await lookup(() => resolver().resolveTxt(name))).map(chunks => chunks.join(''));
  if (!values.includes(`dt-verify=${record.token}`)) throw new Error(`Ownership not verified: TXT ${name} must contain dt-verify=<token>`);
}

// A record created moments ago can take a few seconds to reach public resolvers: wait up to waitMs.
async function assertResolves(hostname, waitMs = Number(process.env.HOSTNAME_DNS_WAIT_MS || 90000)) {
  const until = Date.now() + waitMs;
  for (;;) {
    const r = resolver();
    const [a, aaaa, cname] = await Promise.all([lookup(() => r.resolve4(hostname)), lookup(() => r.resolve6(hostname)), lookup(() => r.resolveCname(hostname))]);
    if (a.length || aaaa.length || cname.length) return;
    if (Date.now() > until) throw new Error(`DNS for ${hostname} does not resolve yet`);
    await new Promise(resolve => setTimeout(resolve, 5000));
  }
}

// Platform subdomains: a proxied CNAME to the platform domain in the platform's own Cloudflare zone.
async function ensureSubdomainDns(record, policy) {
  if (!policy.cloudflareZoneId) return;
  const zone = { zoneId: policy.cloudflareZoneId };
  const existing = ((await cloudflare.records(zone, { page: 1, name: record.hostname })).items || []).filter(item => item.name === record.hostname);
  if (existing.length) {
    if (!record.dns?.recordId) record.dns = { zoneId: policy.cloudflareZoneId, recordId: existing[0].id, managed: false };
    return;
  }
  const created = await cloudflare.create(zone, { type: 'CNAME', name: record.hostname, content: policy.platformDomain, proxied: true, ttl: 1, comment: 'DeploymentTool tenant hostname' });
  const item = Array.isArray(created) ? created[0] : created;
  record.dns = { zoneId: policy.cloudflareZoneId, recordId: item?.id, managed: true };
  await record.save();
}

async function removeSubdomainDns(record) {
  if (!record.dns?.managed || !record.dns.recordId) return false;
  try { await cloudflare.remove({ zoneId: record.dns.zoneId, recordId: record.dns.recordId }); }
  catch (error) { if (error.status !== 404) throw error; }
  return true;
}

// HTTPS through IIS on loopback with the tenant hostname as SNI and Host, validating the certificate chain.
function probe(hostname) {
  return new Promise(resolve => {
    const request = https.request({
      host: '127.0.0.1', port: 443, servername: hostname, path: '/', method: 'GET', agent: false,
      headers: { Host: hostname, 'User-Agent': 'DeploymentTool-hostname-check' }, rejectUnauthorized: true,
      checkServerIdentity: (host, cert) => tls.checkServerIdentity(hostname, cert), signal: AbortSignal.timeout(15000),
    }, response => {
      const cert = response.socket.getPeerCertificate?.();
      response.resume();
      resolve({
        checkedAt: new Date(), tls: true, httpStatus: response.statusCode, ok: response.statusCode < 500,
        certificateNotAfter: cert?.valid_to ? new Date(cert.valid_to) : undefined,
      });
    });
    request.on('error', error => resolve({ checkedAt: new Date(), ok: false, tls: false, error: String(error.code || error.message).slice(0, 200) }));
    request.end();
  });
}

async function load({ site: siteId, hostname }) {
  const site = await Site.findById(siteId);
  if (!site) throw new Error('Site not found');
  const record = await SiteHostname.findOne({ site: site._id, hostname: normalizeHostname(hostname) });
  if (!record) throw new Error('Hostname not found');
  if (isProtected(site.name, site.appPoolName || '')) throw new Error('This IIS site or pool is protected');
  const policy = site.hostnamePolicy;
  if (!policy?.enabled || !site.managed) throw new Error('Tenant hostnames are not enabled for this site');
  if (classify(record.hostname, policy) !== record.kind) throw new Error('The hostname no longer matches the site policy');
  return { site, record, policy };
}

async function fail(record, error) {
  await SiteHostname.updateOne({ _id: record._id }, { $set: { status: 'failed', error: String(error.message).slice(0, 500) } });
  throw error;
}

async function activate(payload) {
  const { site, record, policy } = await load(payload);
  await SiteHostname.updateOne({ _id: record._id }, { $set: { status: 'provisioning' }, $unset: { error: 1 } });
  try {
    if (record.kind === 'custom') {
      await verifyOwnership(record, policy);
      record.verifiedAt = new Date();
    } else {
      await ensureSubdomainDns(record, policy);
    }
    await assertResolves(record.hostname);
    const result = await invoke('hostnames.ps1', {
      action: 'provision', siteName: site.name, hostname: record.hostname, friendlyName: friendlyName(record.hostname),
      wacs: WACS(), backupDir: BACKUPS(), ccsPath: CCS(),
    }, { timeout: 300000 });
    const health = await probe(record.hostname);
    if (!health.tls) throw new Error(`HTTPS check failed after provisioning (${health.error})`);
    Object.assign(record, {
      status: 'active', activatedAt: record.activatedAt || new Date(), error: undefined, health,
      certificate: { thumbprint: result.thumbprint, notAfter: new Date(result.notAfter), renewalId: result.renewalId || undefined },
    });
    await record.save();
    return { hostname: record.hostname, status: 'active', issued: result.issued, certificateNotAfter: result.notAfter, httpStatus: health.httpStatus, backup: result.backup };
  } catch (error) { return fail(record, error); }
}

async function remove(payload) {
  const { site, record } = await load(payload);
  await SiteHostname.updateOne({ _id: record._id }, { $set: { status: 'removing' }, $unset: { error: 1 } });
  try {
    const result = await invoke('hostnames.ps1', {
      action: 'deprovision', siteName: site.name, hostname: record.hostname, friendlyName: friendlyName(record.hostname),
      wacs: WACS(), backupDir: BACKUPS(), ccsPath: CCS(),
    }, { timeout: 180000 });
    const dnsRemoved = await removeSubdomainDns(record);
    await record.deleteOne();
    return { hostname: record.hostname, removed: true, dnsRemoved, ...result };
  } catch (error) { return fail(record, error); }
}

async function check(payload) {
  const { site, record } = await load(payload);
  const state = await invoke('hostnames.ps1', { action: 'inspect', siteName: site.name, hostname: record.hostname, ccsPath: CCS() });
  const health = await probe(record.hostname);
  record.health = health;
  if (state.thumbprint) record.certificate = { ...(record.certificate?.toObject?.() || {}), thumbprint: state.thumbprint, notAfter: new Date(state.notAfter) };
  const healthy = state.http && state.https && state.covers && health.tls;
  record.status = healthy ? 'active' : 'failed';
  record.error = healthy ? undefined : 'IIS binding, certificate or HTTPS check is not healthy';
  await record.save();
  return { hostname: record.hostname, status: record.status, ...state, health };
}

module.exports = { activate, remove, check, probe, verifyOwnership };
