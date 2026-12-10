const express = require('express');
const { z } = require('zod');
const { timingSafeEqual } = require('node:crypto');
const { authenticate } = require('../middleware/auth');
const { reserveAttempt } = require('../services/auth.service');
const { Client, Exchange } = require('../models/McpOAuth');
const access = require('../services/mcp-access.service');

const publicRoutes = express.Router();
const account = express.Router();
const scope = 'mcp:access';
const opaque = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
const verifier = z.string().regex(/^[A-Za-z0-9._~-]{43,128}$/);
const safeText = z.string().min(1).max(2048);
const clientId = z.string().regex(/^dtc_[A-Za-z0-9_-]{43}$/);
const browser = (req, res, next) => req.authType === 'browser' ? next() : res.sendStatus(403);
const validRedirect = value => {
  try {
    const url = new URL(value);
    return !url.hash && !url.username && !url.password &&
      (url.protocol === 'https:' || url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname));
  } catch { return false; }
};
const registration = z.object({
  client_name: z.string().trim().min(1).max(100).default('MCP client'),
  redirect_uris: z.array(safeText.refine(validRedirect)).min(1).max(12),
  token_endpoint_auth_method: z.enum(['none', 'client_secret_basic', 'client_secret_post']).default('client_secret_basic'),
});
const authorization = z.object({
  response_type: z.literal('code'), client_id: clientId, redirect_uri: safeText,
  code_challenge_method: z.literal('S256'), code_challenge: opaque,
  state: safeText.optional(), resource: safeText.optional(), scope: z.string().max(512).optional(),
});
const matchScope = value => !value || value.split(/\s+/).every(item => [scope, 'offline_access'].includes(item));
const oauthError = (res, error, status = 400) => res.status(status).json({ error });

function serviceOrigin(req, res, next) {
  req.mcpOrigin = access.origin();
  if (!req.mcpOrigin) return res.sendStatus(404);
  next();
}
async function throttle(req, bucket) {
  await reserveAttempt('mcp:' + bucket + ':' + (req.ip || 'iis-pipe'), 40, Math.floor(Date.now() / 900000));
}

publicRoutes.get(['/.well-known/oauth-protected-resource/mcp', '/.well-known/oauth-protected-resource'],
  serviceOrigin, (req, res) => res.json({
    resource: req.mcpOrigin + '/mcp', authorization_servers: [req.mcpOrigin],
    scopes_supported: [scope], bearer_methods_supported: ['header'], resource_name: 'DeploymentTool',
  }));
publicRoutes.get('/.well-known/oauth-authorization-server', serviceOrigin, (req, res) => res.json({
  issuer: req.mcpOrigin, authorization_endpoint: req.mcpOrigin + '/oauth/authorize',
  token_endpoint: req.mcpOrigin + '/oauth/token', registration_endpoint: req.mcpOrigin + '/oauth/register',
  response_types_supported: ['code'], scopes_supported: [scope, 'offline_access'],
  grant_types_supported: ['authorization_code', 'refresh_token'],
  code_challenge_methods_supported: ['S256'],
  token_endpoint_auth_methods_supported: ['none', 'client_secret_basic', 'client_secret_post'],
  authorization_response_iss_parameter_supported: true,
}));
publicRoutes.use('/oauth', (req, res, next) => { res.set('Cache-Control', 'no-store'); next(); }, serviceOrigin);
publicRoutes.post('/oauth/register', async (req, res) => {
  await throttle(req, 'register');
  const parsed = registration.safeParse(req.body);
  if (!parsed.success) return oauthError(res, 'invalid_client_metadata');
  const data = parsed.data;
  const id = 'dtc_' + access.random();
  const secret = data.token_endpoint_auth_method === 'none' ? undefined : access.random();
  const expiresAt = new Date(Date.now() + 180 * 86400000);
  await Client.create({
    _id: id, name: data.client_name, redirectUris: data.redirect_uris, method: data.token_endpoint_auth_method,
    secretHash: secret && access.digest(secret), expiresAt,
  });
  res.status(201).json({
    ...data, client_id: id, grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'],
    ...(secret && { client_secret: secret, client_secret_expires_at: Math.floor(+expiresAt / 1000) }),
  });
});
publicRoutes.get('/oauth/authorize', async (req, res) => {
  await throttle(req, 'authorize');
  const parsed = authorization.safeParse(req.query);
  if (!parsed.success) return oauthError(res, 'invalid_request');
  const params = parsed.data;
  const client = await Client.findOne({ _id: params.client_id, expiresAt: { $gt: new Date() } }).lean();
  if (!client?.redirectUris.includes(params.redirect_uri)) return oauthError(res, 'invalid_client');
  const resource = req.mcpOrigin + '/mcp';
  if (params.resource && params.resource !== resource) return oauthError(res, 'invalid_target');
  if (!matchScope(params.scope)) return oauthError(res, 'invalid_scope');
  const request = access.random();
  await Exchange.create({
    _id: access.digest(request), type: 'consent', clientId: client._id, redirectUri: params.redirect_uri,
    state: params.state, challenge: params.code_challenge, resource, expiresAt: new Date(Date.now() + 600000),
  });
  res.redirect(303, '/mcp-connect.html#request=' + request);
});

async function authenticatedClient(req) {
  let { client_id: id, client_secret: secret } = req.body;
  let method = secret === undefined ? 'none' : 'client_secret_post';
  const header = req.get('Authorization');
  if (header) {
    if (!header.startsWith('Basic ') || secret !== undefined) return null;
    const pair = Buffer.from(header.slice(6), 'base64').toString('utf8');
    const colon = pair.indexOf(':');
    if (colon < 0) return null;
    try {
      const credentials = new URLSearchParams('id=' + pair.slice(0, colon) + '&secret=' + pair.slice(colon + 1));
      const basicId = credentials.get('id');
      if (id !== undefined && id !== basicId) return null;
      id = basicId;
      secret = credentials.get('secret');
      method = 'client_secret_basic';
    } catch { return null; }
  }
  if (!clientId.safeParse(id).success) return null;
  const client = await Client.findOne({ _id: id, expiresAt: { $gt: new Date() } }).select('+secretHash').lean();
  if (!client || client.method !== method) return null;
  if (method === 'none') return client;
  if (typeof secret !== 'string' || !client.secretHash) return null;
  return timingSafeEqual(Buffer.from(access.digest(secret)), Buffer.from(client.secretHash)) ? client : null;
}

publicRoutes.post('/oauth/token', express.urlencoded({ extended: false, limit: '16kb' }), async (req, res) => {
  await throttle(req, 'token');
  const data = req.body;
  const client = await authenticatedClient(req);
  if (!client) return oauthError(res, 'invalid_client', 401);
  const resource = req.mcpOrigin + '/mcp';
  if (data.resource !== undefined && data.resource !== resource) return oauthError(res, 'invalid_target');
  if (typeof data.scope !== 'undefined' && (typeof data.scope !== 'string' || !matchScope(data.scope))) {
    return oauthError(res, 'invalid_scope');
  }
  let grant;
  if (data.grant_type === 'authorization_code') {
    if (!opaque.safeParse(data.code).success || !verifier.safeParse(data.code_verifier).success ||
        !client.redirectUris.includes(data.redirect_uri)) return oauthError(res, 'invalid_grant');
    const code = await Exchange.findOneAndDelete({
      _id: access.digest(data.code), type: 'code', clientId: client._id,
      redirectUri: data.redirect_uri, resource, expiresAt: { $gt: new Date() },
      challenge: Buffer.from(access.digest(data.code_verifier), 'hex').toString('base64url'),
    }).lean();
    if (code && await access.owner(code.access)) grant = await access.issue(code.access, { clientId: client._id, resource });
  } else if (data.grant_type === 'refresh_token') {
    if (typeof data.refresh_token !== 'string' || !/^dtr_[A-Za-z0-9_-]{43}$/.test(data.refresh_token)) {
      return oauthError(res, 'invalid_grant');
    }
    grant = await access.rotate(data.refresh_token, client._id, resource);
  } else return oauthError(res, 'unsupported_grant_type');
  if (!grant) return oauthError(res, 'invalid_grant');
  res.set('Pragma', 'no-cache').json({
    token_type: 'Bearer', access_token: grant.token, refresh_token: grant.refresh, expires_in: grant.expiresIn, scope,
  });
});

account.use(authenticate, browser);
account.get('/', async (req, res) => {
  const grants = await access.list(req.user);
  res.json({ roles: access.allowedRoles(req.user), grants, url: access.origin() && access.origin() + '/mcp' });
});
account.post('/', async (req, res) => {
  await throttle(req, 'manual');
  res.status(201).json(await access.issue(await access.makeGrant(req.body, req.user)));
});
account.delete('/:id', async (req, res) => {
  await access.revoke(req.params.id, req.user);
  res.sendStatus(204);
});
account.get('/consent/:request', async (req, res) => {
  const request = opaque.parse(req.params.request);
  const record = await Exchange.findOne({ _id: access.digest(request), type: 'consent', expiresAt: { $gt: new Date() } }).lean();
  const client = record && await Client.findById(record.clientId).lean();
  if (!client) return res.status(404).json({ error: 'Authorization expired. Start again from your MCP client.' });
  res.json({ name: client.name, destination: new URL(record.redirectUri).host });
});
account.post('/consent/:request', async (req, res) => {
  const request = opaque.parse(req.params.request);
  const approved = z.boolean().parse(req.body.approved);
  const match = { _id: access.digest(request), type: 'consent', expiresAt: { $gt: new Date() } };
  const existing = await Exchange.findOne(match).lean();
  const client = existing && await Client.findOne({ _id: existing.clientId, expiresAt: { $gt: new Date() } }).lean();
  if (!client || existing.resource !== access.origin() + '/mcp') return res.status(404).json({ error: 'Authorization expired' });
  const grant = approved && await access.makeGrant({ ...req.body, name: client.name }, req.user);
  const record = await Exchange.findOneAndDelete(match).lean();
  if (!record) return res.status(409).json({ error: 'Authorization already used' });
  const redirect = new URL(record.redirectUri);
  if (record.state) redirect.searchParams.set('state', record.state);
  redirect.searchParams.set('iss', access.origin());
  if (grant) {
    const code = access.random();
    await Exchange.create({
      _id: access.digest(code), type: 'code', clientId: client._id, resource: record.resource,
      redirectUri: record.redirectUri, challenge: record.challenge, access: grant, expiresAt: new Date(Date.now() + 120000),
    });
    redirect.searchParams.set('code', code);
  } else redirect.searchParams.set('error', 'access_denied');
  res.json({ redirect: redirect.toString() });
});

module.exports = { publicRoutes, account };
