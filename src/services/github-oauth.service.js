// "Connect GitHub": a super administrator signs in to GitHub from the dashboard and the resulting OAuth
// token is sealed into a Vault entry. Release pipelines reference that entry with "credential", so the
// worker can fetch private repositories without anyone copying a token by hand.
const { createHash, randomBytes } = require('node:crypto');
const { z } = require('zod');
const Authorization = require('../models/GitHubAuthorization');
const VaultEntry = require('../models/VaultEntry');
const Site = require('../models/Site');
const Pipeline = require('../models/Pipeline');
const { seal, open } = require('./vault.service');

const scopes = ['repo'];
const random = () => randomBytes(32).toString('base64url');
const hash = value => createHash('sha256').update(value).digest('base64url');
const vaultName = z.string().regex(/^[a-z0-9][a-z0-9._-]{0,63}$/, 'Use lower-case letters, digits, dots, dashes or underscores');

function error(status, message) {
  return Object.assign(new Error(message), { status, expose: true });
}

function client() {
  const id = process.env.GITHUB_OAUTH_CLIENT_ID || '';
  const secret = process.env.GITHUB_OAUTH_CLIENT_SECRET || '';
  return /^[A-Za-z0-9._-]{8,100}$/.test(id) && secret.length >= 20 ? { id, secret } : null;
}

function callbackUri() {
  try {
    const origin = new URL(process.env.PUBLIC_ORIGIN);
    if (origin.protocol === 'https:' && origin.origin === process.env.PUBLIC_ORIGIN) return origin.origin + '/?github=oauth';
  } catch {}
  return null;
}

async function request(url, options, failure) {
  let response;
  let payload;
  try {
    response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(10000), ...options });
    payload = await response.json();
  } catch {
    throw error(502, 'GitHub is currently unavailable');
  }
  if (!response.ok || payload?.error) {
    // GitHub's error code is a fixed identifier, safe to show and essential for diagnosing the OAuth App setup.
    const code = /^[a-z_]{1,64}$/.test(payload?.error || '') ? payload.error : 'HTTP ' + response.status;
    console.error('GitHub OAuth request failed:', code);
    if (payload?.error === 'bad_verification_code') {
      throw error(409, `GitHub rejected the sign-in code (${code}). Connect again; if it repeats, check that the OAuth App callback URL is exactly ${callbackUri()}.`);
    }
    if (payload?.error === 'incorrect_client_credentials' || payload?.error === 'redirect_uri_mismatch') {
      throw error(409, `The GitHub OAuth App settings do not match DeploymentTool (${code}). Check the client ID, secret and callback URL ${callbackUri()}.`);
    }
    throw error(502, `${failure} (${code})`);
  }
  return { response, payload };
}

async function bindingsUsing(name) {
  const sites = await Site.find({ secretBindings: { $exists: true } }).select('name secretBindings').lean();
  return sites.filter(site => Object.values(site.secretBindings || {}).includes(name)).map(site => site.name);
}

async function pipelinesUsing(name) {
  const items = await Pipeline.find({ valid: true, 'summary.credential': name }).select('site').lean();
  return items.map(item => item.site);
}

async function status() {
  const [entries, pipelines] = await Promise.all([
    VaultEntry.find().select('name kind github updatedAt').sort({ name: 1 }).lean(),
    Pipeline.find({ valid: true }).select('site summary.credential').lean(),
  ]);
  const names = new Set(entries.map(entry => entry.name));
  const usage = new Map();
  for (const item of pipelines) {
    const name = item.summary?.credential;
    if (name) usage.set(name, [...(usage.get(name) || []), item.site]);
  }
  return {
    available: Boolean(client() && callbackUri()),
    callbackUrl: callbackUri(),
    accounts: entries.filter(entry => entry.github).map(entry => ({
      name: entry.name, login: entry.github.login, scopes: entry.github.scopes || [],
      connectedBy: entry.github.connectedBy, updatedAt: entry.updatedAt, usedBy: usage.get(entry.name) || [],
    })),
    missing: [...usage].filter(([name]) => !names.has(name)).map(([name, sites]) => ({ name, sites })),
  };
}

async function start(user, input = {}) {
  const app = client();
  const redirectUri = callbackUri();
  if (!app || !redirectUri) {
    throw error(409, 'Set GITHUB_OAUTH_CLIENT_ID, GITHUB_OAUTH_CLIENT_SECRET and PUBLIC_ORIGIN to enable GitHub sign-in');
  }
  const name = input.name ? vaultName.parse(String(input.name).trim().toLowerCase()) : undefined;
  if (name) await checkTarget(name);
  const state = random();
  const verifier = random();
  await Authorization.create({
    _id: hash(state), user: user._id, authVersion: user.authVersion, vaultName: name,
    redirectUri, verifier, expiresAt: new Date(Date.now() + 10 * 60000),
  });
  const params = new URLSearchParams({
    client_id: app.id, redirect_uri: redirectUri, scope: scopes.join(' '), state,
    allow_signup: 'false', code_challenge_method: 'S256', code_challenge: hash(verifier),
  });
  return { authorizationUrl: 'https://github.com/login/oauth/authorize?' + params };
}

// Only GitHub connections or plain service tokens may be replaced. Secrets bound into a site's
// environment are re-applied by the worker, so they must be rotated under Vault instead.
async function checkTarget(name) {
  const existing = await VaultEntry.findOne({ name }).select('kind github').lean();
  if (existing && !existing.github && existing.kind !== 'service') {
    throw error(409, `Vault entry "${name}" holds a ${existing.kind} secret. Choose another name.`);
  }
  const sites = await bindingsUsing(name);
  if (sites.length) throw error(409, `Vault entry "${name}" is bound to environment variables of: ${sites.join(', ')}. Choose another name.`);
}

const callback = z.object({
  state: z.string().regex(/^[A-Za-z0-9_-]{43}$/), code: z.string().regex(/^[A-Za-z0-9_-]{1,512}$/),
});

async function complete(input, user) {
  const { state, code } = callback.parse(input);
  const app = client();
  const authorization = await Authorization.findOneAndDelete({
    _id: hash(state), user: user._id, authVersion: user.authVersion, expiresAt: { $gt: new Date() },
  }).lean();
  if (!app || !authorization || authorization.redirectUri !== callbackUri()) {
    throw error(409, 'GitHub sign-in expired or was already used. Connect again.');
  }
  const { payload: grant } = await request('https://github.com/login/oauth/access_token', {
    method: 'POST',
    headers: { Accept: 'application/json', 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: app.id, client_secret: app.secret, code,
      redirect_uri: authorization.redirectUri, code_verifier: authorization.verifier,
    }),
  }, 'GitHub declined the sign-in');
  if (typeof grant?.access_token !== 'string' || !/^[A-Za-z0-9_]{20,255}$/.test(grant.access_token) ||
      String(grant.token_type).toLowerCase() !== 'bearer') {
    throw error(502, 'GitHub returned an incomplete sign-in');
  }
  if (grant.refresh_token || grant.expires_in) {
    console.error('GitHub OAuth grant expires in', Number(grant.expires_in) || 'unknown', 'seconds');
    throw error(409, `GitHub issued an expiring token (expires_in ${Number(grant.expires_in) || 'unknown'} s), which would stop deployments within hours. ` +
      'Use a GitHub OAuth App without token expiration.');
  }
  const token = grant.access_token;
  const { response, payload: account } = await request('https://api.github.com/user', {
    headers: { Accept: 'application/vnd.github+json', Authorization: 'Bearer ' + token, 'User-Agent': 'DeploymentTool' },
  }, 'GitHub did not return the signed-in account');
  const granted = (response.headers.get('x-oauth-scopes') || '').split(',').map(item => item.trim()).filter(Boolean);
  if (!granted.includes('repo')) throw error(403, 'Approve repository access in GitHub so the worker can fetch private repositories');
  if (typeof account?.login !== 'string' || !/^[A-Za-z0-9-]{1,39}$/.test(account.login)) {
    throw error(502, 'GitHub returned an invalid account');
  }
  const name = authorization.vaultName || 'github-' + account.login.toLowerCase();
  await checkTarget(name);
  await VaultEntry.findOneAndUpdate({ name }, { $set: {
    name, kind: 'service', encrypted: seal(token, name, 'service'),
    github: { login: account.login, scopes: granted, connectedBy: user.username },
  } }, { upsert: true });
  return { name, login: account.login };
}

async function disconnect(input) {
  const name = vaultName.parse(input);
  const entry = await VaultEntry.findOne({ name, github: { $exists: true } }).select('+encrypted');
  if (!entry) throw error(404, 'GitHub connection not found');
  const sites = await pipelinesUsing(name);
  if (sites.length) throw error(409, `Release pipelines still use "${name}": ${sites.join(', ')}. Change their credential first.`);
  const app = client();
  let revoked = false;
  if (app) {
    // Revoke the grant at GitHub too, so the token stops working everywhere. A failure still removes the local copy.
    try {
      const response = await fetch(`https://api.github.com/applications/${encodeURIComponent(app.id)}/grant`, {
        method: 'DELETE', redirect: 'error', signal: AbortSignal.timeout(10000),
        headers: {
          Accept: 'application/vnd.github+json', 'User-Agent': 'DeploymentTool', 'Content-Type': 'application/json',
          Authorization: 'Basic ' + Buffer.from(app.id + ':' + app.secret).toString('base64'),
        },
        body: JSON.stringify({ access_token: open(entry) }),
      });
      revoked = response.status === 204 || response.status === 404;
    } catch {}
  }
  await entry.deleteOne();
  return { name, revoked };
}

module.exports = { status, start, complete, disconnect, callbackUri };
