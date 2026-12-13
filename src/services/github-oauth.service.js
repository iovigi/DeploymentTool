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
    if (payload?.error === 'bad_refresh_token') {
      throw error(409, 'The GitHub sign-in can no longer be renewed (bad_refresh_token). Connect GitHub again under Vault.');
    }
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
  const value = grantValue(grant);
  const token = value.accessToken;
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
    name, kind: 'service', encrypted: seal(serialize(value), name, 'service'),
    github: { login: account.login, scopes: granted, connectedBy: user.username, ...expiry(value) },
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
        body: JSON.stringify({ access_token: parse(open(entry)).accessToken }),
      });
      revoked = response.status === 204 || response.status === 404;
    } catch {}
  }
  await entry.deleteOne();
  return { name, revoked };
}

/* ---------- Expiring tokens ----------
   OAuth Apps with user token expiration issue 8-hour access tokens plus a refresh token valid for about
   six months. The worker renews them: on use when the access token is about to expire, and in the
   background so the refresh token keeps rolling forward even when nobody deploys. A refresh token is
   single use, so renewals of one entry are serialized in-process and saved with a compare-and-set. */

function grantValue(grant) {
  const now = Date.now();
  const value = { accessToken: grant.access_token };
  if (grant.expires_in !== undefined || grant.refresh_token !== undefined) {
    if (!(Number(grant.expires_in) > 0) || typeof grant.refresh_token !== 'string' ||
        !/^[A-Za-z0-9_]{20,512}$/.test(grant.refresh_token)) {
      throw error(502, 'GitHub returned an incomplete expiring token');
    }
    value.refreshToken = grant.refresh_token;
    value.expiresAt = now + Number(grant.expires_in) * 1000;
    if (Number(grant.refresh_token_expires_in) > 0) value.refreshExpiresAt = now + Number(grant.refresh_token_expires_in) * 1000;
  }
  return value;
}

// Non-expiring tokens stay a plain string, as the CLI stores them; expiring grants are sealed as JSON.
function serialize(value) {
  return value.refreshToken ? JSON.stringify({ type: 'github-oauth', ...value }) : value.accessToken;
}

function parse(text) {
  const raw = String(text).trim();
  if (raw.startsWith('{')) {
    const value = JSON.parse(raw);
    if (value.type === 'github-oauth' && typeof value.accessToken === 'string') return value;
  }
  return { accessToken: raw };
}

function expiry(value) {
  return {
    expiresAt: value.expiresAt ? new Date(value.expiresAt) : undefined,
    refreshExpiresAt: value.refreshExpiresAt ? new Date(value.refreshExpiresAt) : undefined,
  };
}

const renewals = new Map();

async function renew(entry) {
  const current = parse(open(entry));
  if (!current.refreshToken) return current.accessToken;
  const app = client();
  if (!app) {
    throw error(409, 'The GitHub token expired. Set GITHUB_OAUTH_CLIENT_ID and GITHUB_OAUTH_CLIENT_SECRET in worker.env so the worker can renew it.');
  }
  if (current.refreshExpiresAt && current.refreshExpiresAt <= Date.now()) {
    throw error(409, `The GitHub sign-in in Vault entry "${entry.name}" expired. Connect GitHub again under Vault.`);
  }
  const { payload } = await request('https://github.com/login/oauth/access_token', {
    method: 'POST',
    headers: { Accept: 'application/json', 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: app.id, client_secret: app.secret, grant_type: 'refresh_token', refresh_token: current.refreshToken,
    }),
  }, 'GitHub declined to renew the token');
  if (typeof payload?.access_token !== 'string' || !/^[A-Za-z0-9_]{20,255}$/.test(payload.access_token)) {
    throw error(502, 'GitHub returned an incomplete renewed token');
  }
  const next = grantValue(payload);
  const saved = await VaultEntry.updateOne({ _id: entry._id, encrypted: entry.encrypted }, { $set: {
    encrypted: seal(serialize(next), entry.name, entry.kind),
    'github.expiresAt': expiry(next).expiresAt || null, 'github.refreshExpiresAt': expiry(next).refreshExpiresAt || null,
  } });
  if (!saved.modifiedCount) {
    // Another process renewed first; its token is the valid one now.
    const latest = await VaultEntry.findById(entry._id).select('+encrypted');
    if (!latest) throw error(404, 'The GitHub Vault entry was removed');
    return parse(open(latest)).accessToken;
  }
  return next.accessToken;
}

function renewOnce(entry) {
  const key = String(entry._id);
  if (!renewals.has(key)) renewals.set(key, renew(entry).finally(() => renewals.delete(key)));
  return renewals.get(key);
}

// The access token for a Vault entry, renewed first when it expires within five minutes.
async function accessToken(entry) {
  const value = parse(open(entry));
  if (!value.expiresAt || value.expiresAt > Date.now() + 5 * 60000) return value.accessToken;
  return renewOnce(entry);
}

// Called from the worker's sampling loop. Renews grants that expire soon; failures are returned, not thrown.
async function renewExpiring() {
  if (!client()) return [];
  const due = await VaultEntry.find({ 'github.expiresAt': { $ne: null, $lte: new Date(Date.now() + 15 * 60000) } }).select('+encrypted');
  const failed = [];
  for (const entry of due) {
    try { await renewOnce(entry); } catch (failure) { failed.push(entry.name + ': ' + failure.message); }
  }
  return failed;
}

module.exports = { status, start, complete, disconnect, callbackUri, accessToken, renewExpiring, parse };
