const { z } = require('zod');
const { isIP } = require('node:net');
const { setTimeout: delay } = require('node:timers/promises');
const Connection = require('../models/CloudflareConnection');
const Authorization = require('../models/CloudflareAuthorization');
const oauth = require('./cloudflare-oauth.service');
const { seal, open } = require('./vault.service');
const { domain, ip } = require('./network.validation');

const tokenInput = z.object({ token: z.string().trim().regex(/^[A-Za-z0-9_-]{20,512}$/, 'Enter a Cloudflare API token') });
const id = z.string().regex(/^[a-f0-9]{32}$/i, 'Invalid Cloudflare ID');
const pagination = z.object({
  page: z.coerce.number().int().min(1).max(10000).default(1),
  name: z.string().trim().max(253).optional(),
});
const zone = z.object({ zoneId: id });
const recordId = zone.extend({ recordId: id });
const recordFields = z.object({
  type: z.string().regex(/^[A-Z][A-Z0-9-]{0,15}$/),
  name: z.string().trim().min(1).max(253),
  ttl: z.number().int().min(1).max(86400).optional(),
  content: z.string().max(16000).optional(),
  data: z.record(z.string(), z.json()).optional(),
  priority: z.number().int().min(0).max(65535).optional(),
  proxied: z.boolean().optional(),
  comment: z.string().max(500).nullable().optional(),
  tags: z.array(z.string().max(100)).max(100).optional(),
  settings: z.record(z.string(), z.json()).optional(),
}).strict();
const recordPatch = recordFields.partial().refine(value => Object.keys(value).length > 0, 'Provide fields to update');
const providerRoot = 'https://api.cloudflare.com/client/v4';

function error(status, message) {
  return Object.assign(new Error(message), { status, providerError: true });
}

function createClient(token, send = fetch) {
  return async (method, route, body) => {
    let response;
    let payload;
    try {
      response = await send(providerRoot + route, {
        method,
        headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
        ...(body !== undefined && { body: JSON.stringify(body) }),
        redirect: 'error',
        signal: AbortSignal.timeout(12000),
      });
      payload = await response.json();
    } catch {
      throw error(502, 'Cloudflare API could not be reached or returned an unreadable response');
    }
    if (!response.ok || !payload.success) {
      const detail = payload.errors?.flatMap(item => typeof item.message === 'string'
        ? [item.message.replaceAll(token, '[redacted]')] : []).join('; ').slice(0, 400);
      const status = [400, 401, 403, 404, 409, 422, 429].includes(response.status) ? response.status : 502;
      throw error(status, detail ? 'Cloudflare: ' + detail : 'Cloudflare rejected the request');
    }
    return { items: payload.result, pagination: payload.result_info };
  };
}

async function status() {
  const value = await Connection.findById('primary').select('mode updatedAt').lean();
  return {
    connected: Boolean(value),
    mode: value && (value.mode || 'token'),
    oauthAvailable: Boolean(oauth.callbackUri()),
    updatedAt: value?.updatedAt,
    publicIp: ip.safeParse(process.env.PUBLIC_SERVER_IP).data || '',
  };
}

async function connect(input) {
  const { token } = tokenInput.parse(input);
  const visible = await createClient(token)('GET', '/zones?page=1&per_page=5');
  if (!visible.items?.length) throw error(400, 'The token has no visible zones. Grant Zone Read and DNS Edit for the intended zones.');
  return saveConnection('token', seal(token, 'cloudflare-primary', 'provider-token'));
}

function sealGrant(grant) {
  return seal(JSON.stringify(grant), 'cloudflare-primary', 'oauth-grant');
}

async function saveConnection(mode, encrypted) {
  await Connection.updateOne({ _id: 'primary' },
    { $set: { mode, encrypted }, $unset: { refreshUntil: 1 } }, { upsert: true });
  return status();
}

async function completeOAuth(input, user) {
  const grant = await oauth.complete(input, user);
  const visible = await oauth.createClient(grant.accessToken)('GET', '/zones?page=1&per_page=5');
  if (!visible.items?.length) throw error(400, 'No Cloudflare zones are available with these permissions');
  return saveConnection('oauth', sealGrant(grant));
}

async function disconnect() {
  await Authorization.deleteMany({});
  await Connection.deleteOne({ _id: 'primary' });
  return status();
}

async function refreshGrant(connection, grant) {
  const refreshUntil = new Date(Date.now() + 15000);
  const match = { _id: connection._id, mode: 'oauth', encrypted: connection.encrypted };
  const lease = await Connection.updateOne({
    ...match, $or: [{ refreshUntil: { $exists: false } }, { refreshUntil: { $lte: new Date() } }],
  }, { $set: { refreshUntil } }, { timestamps: false });
  if (!lease.modifiedCount) return null;
  const owner = { ...match, refreshUntil };
  try {
    const refreshed = await oauth.refresh(grant);
    const stored = await Connection.updateOne(owner, {
      $set: { encrypted: sealGrant(refreshed) }, $unset: { refreshUntil: 1 },
    }, { timestamps: false });
    return stored.modifiedCount ? refreshed : null;
  } finally {
    await Connection.updateOne(owner, { $unset: { refreshUntil: 1 } }, { timestamps: false });
  }
}

async function client() {
  const deadline = Date.now() + 16000;
  do {
    const connection = await Connection.findById('primary').select('+encrypted').lean();
    if (!connection) throw error(409, 'Connect Cloudflare first');
    const data = { ...connection, name: 'cloudflare-primary' };
    if (connection.mode !== 'oauth') return createClient(open({ ...data, kind: 'provider-token' }));
    const grant = JSON.parse(open({ ...data, kind: 'oauth-grant' }));
    if (grant.expiresAt > Date.now() + 30000) return oauth.createClient(grant.accessToken);
    const refreshed = await refreshGrant(connection, grant);
    if (refreshed) return oauth.createClient(refreshed.accessToken);
    await delay(150);
  } while (Date.now() < deadline);
  throw error(503, 'Cloudflare is refreshing the connection. Try again shortly.');
}

function query(input, records) {
  const { page, name } = pagination.parse(input);
  const params = new URLSearchParams({ page, per_page: '50' });
  if (name) params.set(records ? 'name.contains' : 'name', name);
  return '?' + params;
}

async function zones(input) {
  return (await client())('GET', '/zones' + query(input, false));
}

async function records(input, queryInput) {
  const { zoneId } = zone.parse(input);
  return (await client())('GET', '/zones/' + zoneId + '/dns_records' + query(queryInput, true));
}

async function create(input, record) {
  const { zoneId } = zone.parse(input);
  const result = await (await client())('POST', '/zones/' + zoneId + '/dns_records', recordFields.parse(record));
  return result.items;
}

async function update(input, record) {
  const { zoneId, recordId: value } = recordId.parse(input);
  const result = await (await client())('PATCH', '/zones/' + zoneId + '/dns_records/' + value, recordPatch.parse(record));
  return result.items;
}

async function remove(input) {
  const { zoneId, recordId: value } = recordId.parse(input);
  const result = await (await client())('DELETE', '/zones/' + zoneId + '/dns_records/' + value);
  return result.items;
}

const purpose = z.enum(['iis', 'mail']);
const presetFields = z.object({
  purpose, domain, ip, proxied: z.boolean().default(false),
  mailHost: domain.optional(), selector: z.string().regex(/^[a-z0-9-]{1,63}$/i).optional(),
  dkimPublicKey: z.string().max(2048).regex(/^[A-Za-z0-9+/=]+$/).optional(),
});
const presetInput = presetFields.refine(input => input.purpose !== 'mail' || input.mailHost,
  { path: ['mailHost'], message: 'Enter the mail hostname' });

function preview(input) {
  const requested = presetInput.parse(input);
  const type = isIP(requested.ip) === 4 ? 'A' : 'AAAA';
  const address = { type, name: requested.domain, content: requested.ip, ttl: 1, proxied: false };
  if (requested.purpose === 'iis') {
    return {
      records: [{ ...address, proxied: requested.proxied }],
      hints: [
        'Use the server’s public address. Behind NAT, forward ports 80 and 443 to the IIS machine.',
        'Add the hostname to the IIS site. For HTTPS, choose a certificate matching the hostname and use Full (strict) if Cloudflare proxies traffic.',
      ],
    };
  }
  const { domain: name, mailHost, selector, dkimPublicKey } = requested;
  if (mailHost === name || !mailHost.endsWith('.' + name)) {
    throw error(400, 'Use a mail hostname within this domain, such as mail.' + name);
  }
  if (Boolean(selector) !== Boolean(dkimPublicKey)) throw error(400, 'Provide both the DKIM selector and public key');
  const ipMechanism = type === 'A' ? 'ip4' : 'ip6';
  const records = [
    { ...address, name: mailHost },
    { type: 'MX', name, content: mailHost, priority: 10, ttl: 1 },
    { type: 'TXT', name, content: `"v=spf1 ${ipMechanism}:${requested.ip} -all"`, ttl: 1 },
    { type: 'TXT', name: '_dmarc.' + name, content: '"v=DMARC1; p=none"', ttl: 1 },
  ];
  if (selector) {
    const value = 'v=DKIM1; k=rsa; p=' + dkimPublicKey;
    const content = value.match(/.{1,200}/g).map(chunk => '"' + chunk + '"').join(' ');
    records.push({ type: 'TXT', name: selector + '._domainkey.' + name, content, ttl: 1 });
  }
  return {
    records,
    hints: [
      'Keep the mail hostname DNS only. MX should point to that hostname. Route inbound SMTP on TCP 25 to hMailServer.',
      'Use authenticated submission on TCP 587 with STARTTLS required. Configure a certificate for the mail hostname. Avoid unauthenticated external relay.',
      'Merge the SPF draft into any existing SPF record and include other authorized senders. Keep one SPF record. Publish DKIM only after enabling signing with the same selector in hMailServer.',
      'Ask the IP provider to set PTR to the mail hostname and confirm that outbound TCP 25 is available.',
    ],
  };
}

module.exports = { status, connect, completeOAuth, disconnect, zones, records, create, update, remove, preview, createClient, zone, recordId, recordFields, recordPatch, presetFields, pagination };
