const { createHash, randomBytes } = require('node:crypto');
const { z } = require('zod');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StreamableHTTPClientTransport } = require('@modelcontextprotocol/sdk/client/streamableHttp.js');
const Authorization = require('../models/CloudflareAuthorization');

const issuer = 'https://mcp.cloudflare.com';
const resource = issuer + '/mcp';
const scopes = ['user:read', 'account:read', 'offline_access', 'zone.read', 'dns.read', 'dns.write'];
const random = () => randomBytes(32).toString('base64url');
const hash = value => createHash('sha256').update(value).digest('base64url');

function error(status, message) {
  return Object.assign(new Error(message), { status });
}

function callbackUri() {
  try {
    const origin = new URL(process.env.PUBLIC_ORIGIN);
    if (origin.protocol === 'https:' && origin.origin === process.env.PUBLIC_ORIGIN) {
      return origin.origin + '/?cloudflare=oauth';
    }
  } catch {}
  return null;
}

async function post(path, body, contentType) {
  let response;
  let payload;
  try {
    response = await fetch(issuer + path, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10000),
      headers: { 'Content-Type': contentType, Accept: 'application/json' }, body,
    });
    payload = await response.json();
  } catch {
    throw error(502, 'Cloudflare authorization is currently unavailable');
  }
  if (!response.ok) {
    if (payload?.error === 'invalid_grant' || payload?.error === 'invalid_client') {
      throw error(409, 'Cloudflare authorization expired or was revoked. Connect again.');
    }
    throw error(502, 'Cloudflare declined the authorization request');
  }
  return payload;
}

async function start(user) {
  const redirectUri = callbackUri();
  if (!redirectUri) throw error(409, 'Set PUBLIC_ORIGIN to the dashboard HTTPS origin to enable Cloudflare sign-in');
  const registration = await post('/register', JSON.stringify({
    client_name: 'DeploymentTool', redirect_uris: [redirectUri],
    grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'],
    token_endpoint_auth_method: 'none',
  }), 'application/json');
  if (typeof registration?.client_id !== 'string' || !registration.client_id) {
    throw error(502, 'Cloudflare returned an invalid client registration');
  }

  const state = random();
  const verifier = random();
  await Authorization.create({
    _id: hash(state), user: user._id, authVersion: user.authVersion,
    clientId: registration.client_id, redirectUri, verifier, expiresAt: new Date(Date.now() + 10 * 60000),
  });
  const params = new URLSearchParams({
    response_type: 'code', client_id: registration.client_id, redirect_uri: redirectUri,
    scope: scopes.join(' '), resource, state, code_challenge_method: 'S256', code_challenge: hash(verifier),
  });
  return { authorizationUrl: issuer + '/authorize?' + params };
}

async function exchange(clientId, params, previousRefreshToken) {
  const payload = await post('/token', new URLSearchParams({ client_id: clientId, resource, ...params }),
    'application/x-www-form-urlencoded');
  const refreshToken = payload?.refresh_token || previousRefreshToken;
  if (typeof payload?.access_token !== 'string' || !payload.access_token || typeof refreshToken !== 'string' ||
      !refreshToken || !Number.isFinite(payload.expires_in) || payload.expires_in <= 0 ||
      typeof payload.token_type !== 'string' || payload.token_type.toLowerCase() !== 'bearer') {
    throw error(502, 'Cloudflare returned an incomplete OAuth grant');
  }
  if (typeof payload.scope === 'string') {
    const granted = payload.scope.split(/\s+/);
    if (['zone.read', 'dns.read', 'dns.write'].some(scope => !granted.includes(scope))) {
      throw error(403, 'Reconnect and approve the requested Zone Read and DNS permissions in Cloudflare');
    }
  }
  return { clientId, accessToken: payload.access_token, refreshToken, expiresAt: Date.now() + payload.expires_in * 1000 };
}

const callback = z.object({
  state: z.string().regex(/^[A-Za-z0-9_-]{43}$/), code: z.string().min(1).max(2048), iss: z.literal(issuer).optional(),
});

async function complete(input, user) {
  const { state, code } = callback.parse(input);
  const authorization = await Authorization.findOneAndDelete({
    _id: hash(state), user: user._id, authVersion: user.authVersion, expiresAt: { $gt: new Date() },
  }).lean();
  if (!authorization || authorization.redirectUri !== callbackUri()) {
    throw error(409, 'Cloudflare sign-in expired or was already used. Connect again.');
  }
  return exchange(authorization.clientId, {
    grant_type: 'authorization_code', code, redirect_uri: authorization.redirectUri, code_verifier: authorization.verifier,
  });
}

function refresh(grant) {
  return exchange(grant.clientId, { grant_type: 'refresh_token', refresh_token: grant.refreshToken }, grant.refreshToken);
}

function createClient(token, send = fetch) {
  return async (method, path, body) => {
    const records = /^\/zones\/[a-f0-9]{32}\/dns_records(?:\/([a-f0-9]{32}))?$/i.exec(path.split('?')[0]);
    const zoneList = method === 'GET' && path.split('?')[0] === '/zones';
    const allowed = records && (records[1] ? ['PATCH', 'DELETE'] : ['GET', 'POST']).includes(method);
    if (!zoneList && !allowed) throw error(400, 'Unsupported Cloudflare DNS operation');
    const transport = new StreamableHTTPClientTransport(new URL(resource), {
      requestInit: { headers: { Authorization: 'Bearer ' + token }, redirect: 'error' },
      fetch: (url, options) => send(url, { ...options, signal: options?.signal
        ? AbortSignal.any([options.signal, AbortSignal.timeout(12000)]) : AbortSignal.timeout(12000) }),
    });
    const client = new Client({ name: 'DeploymentTool', version: '1.0.0' });
    let result;
    try {
      await client.connect(transport);
      // The method and path come from the DNS service. Encode input as data for the fixed provider tool.
      const request = JSON.stringify(JSON.stringify({ method, path, body }));
      result = await client.callTool({ name: 'execute', arguments: {
        code: 'async () => cloudflare.request(JSON.parse(' + request + '))', truncate: false,
      } }, undefined, { timeout: 12000 });
    } catch (failure) {
      if (failure.code === 401 || failure.code === 403) {
        throw error(409, 'Cloudflare authorization was rejected. Connect again.');
      }
      throw error(502, 'Cloudflare DNS service could not complete the request');
    } finally { await transport.close(); }

    if (result.isError) {
      if (result._meta?.['mcp/www_authenticate']) {
        throw error(403, 'Reconnect and approve the requested Zone Read and DNS permissions in Cloudflare');
      }
      throw error(422, 'Cloudflare rejected the DNS request. Check the zone, record values and permissions.');
    }
    try {
      const payload = JSON.parse(result.content[0].text);
      if (payload.success === false || !Object.hasOwn(payload, 'result')) throw new Error();
      return { items: payload.result, pagination: payload.result_info };
    } catch {
      throw error(502, 'Cloudflare returned an unreadable DNS response');
    }
  };
}

module.exports = { callbackUri, start, complete, refresh, createClient };
