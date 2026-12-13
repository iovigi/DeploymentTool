const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createHash, randomBytes } = require('node:crypto');
const mongoose = require('mongoose');
const User = require('../src/models/User');
const VaultEntry = require('../src/models/VaultEntry');
const Pipeline = require('../src/models/Pipeline');
const Site = require('../src/models/Site');
const vault = require('../src/services/vault.service');
const github = require('../src/services/github-oauth.service');
const app = require('../src/app');

test('Connect GitHub stores a single-use PKCE grant as a sealed Vault entry', { skip: !process.env.DT_TEST_MONGO_URI }, async t => {
  process.env.JWT_SECRET = randomBytes(32).toString('hex');
  process.env.VAULT_KEY = randomBytes(32).toString('hex');
  process.env.PUBLIC_ORIGIN = 'https://deploy.example.test';
  process.env.GITHUB_OAUTH_CLIENT_ID = 'Iv1.fixtureclient';
  process.env.GITHUB_OAUTH_CLIENT_SECRET = 'fixture-client-secret-0123456789';
  await mongoose.connect(process.env.DT_TEST_MONGO_URI, { dbName: 'dt_gh_oauth_' + randomBytes(8).toString('hex') });
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  t.after(async () => {
    delete process.env.GITHUB_OAUTH_CLIENT_ID;
    delete process.env.GITHUB_OAUTH_CLIENT_SECRET;
    await new Promise(resolve => server.close(resolve));
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  });

  const base = 'http://127.0.0.1:' + server.address().port;
  const token = 'gho_' + 'a'.repeat(36);
  const password = 'GitHub test fixture password';
  await User.create(['admin', 'operator'].map(username => ({
    username, password, role: username === 'operator' ? 'operator' : 'superadmin',
  })));
  await Pipeline.create({ _id: 'shop', site: 'Shop', file: 'shop.json', valid: true, summary: { credential: 'github-shop' } });
  await VaultEntry.create({ name: 'orders-db', kind: 'database', encrypted: vault.seal('x', 'orders-db', 'database') });

  const send = fetch;
  let challenge;
  let exchanges = 0;
  let revoked = 0;
  let renewals = 0;
  let refresh = 'ghr_' + 'r'.repeat(36);
  let current = token;
  t.mock.method(globalThis, 'fetch', async (url, init = {}) => {
    const destination = new URL(url);
    if (destination.origin === base) return send(url, init);
    assert.equal(init.redirect, 'error');
    if (destination.href === 'https://github.com/login/oauth/access_token') {
      const params = new URLSearchParams(init.body);
      assert.equal(params.get('client_secret'), process.env.GITHUB_OAUTH_CLIENT_SECRET);
      // The OAuth App issues expiring tokens: 8-hour access tokens with a single-use refresh token.
      const expiring = { token_type: 'bearer', scope: 'repo', expires_in: 28800, refresh_token_expires_in: 15897600 };
      if (params.get('grant_type') === 'refresh_token') {
        assert.equal(params.get('refresh_token'), refresh);
        renewals++;
        refresh = 'ghr_' + String(renewals).repeat(36);
        current = 'ghu_' + String(renewals).repeat(36);
        return Response.json({ ...expiring, access_token: current, refresh_token: refresh });
      }
      assert.equal(params.get('redirect_uri'), 'https://deploy.example.test/?github=oauth');
      assert.equal(createHash('sha256').update(params.get('code_verifier')).digest('base64url'), challenge);
      exchanges++;
      return Response.json({ ...expiring, access_token: token, refresh_token: refresh });
    }
    if (destination.href === 'https://api.github.com/user') {
      assert.equal(init.headers.Authorization, 'Bearer ' + token);
      return Response.json({ login: 'Octo-Cat' }, { headers: { 'X-OAuth-Scopes': 'repo' } });
    }
    if (destination.pathname === '/applications/Iv1.fixtureclient/grant') {
      assert.equal(JSON.parse(init.body).access_token, current);
      revoked++;
      return new Response(null, { status: 204 });
    }
    throw new Error('Unexpected request ' + url);
  });

  async function login(username) {
    const response = await send(base + '/api/auth/login', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username, password }),
    });
    return (await response.json()).token;
  }
  async function browser(username) {
    const response = await send(base + '/api/auth/session', {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-DeploymentTool-Request': '1', Origin: process.env.PUBLIC_ORIGIN },
      body: JSON.stringify({ username, password }),
    });
    return response.headers.getSetCookie().map(cookie => cookie.split(';')[0]).join('; ');
  }
  const cookie = await browser('admin');
  const call = (method, path, body, headers = { Cookie: cookie, 'X-DeploymentTool-Request': '1', Origin: process.env.PUBLIC_ORIGIN }) =>
    send(base + '/api/management' + path, {
      method, headers: { 'Content-Type': 'application/json', ...headers }, body: body && JSON.stringify(body),
    });

  const status = await (await call('GET', '/github')).json();
  assert.equal(status.available, true);
  assert.deepEqual(status.missing, [{ name: 'github-shop', sites: ['Shop'] }]);

  // Operators and Bearer tokens cannot start a sign-in.
  assert.equal((await call('POST', '/github/oauth/start', {}, { Authorization: 'Bearer ' + await login('operator') })).status, 403);
  assert.equal((await call('POST', '/github/oauth/start', {}, { Authorization: 'Bearer ' + await login('admin') })).status, 403);
  // A database secret cannot be overwritten by a GitHub token.
  assert.equal((await call('POST', '/github/oauth/start', { name: 'orders-db' })).status, 409);

  const started = await (await call('POST', '/github/oauth/start', { name: 'github-shop' })).json();
  const authorize = new URL(started.authorizationUrl);
  assert.equal(authorize.origin + authorize.pathname, 'https://github.com/login/oauth/authorize');
  assert.equal(authorize.searchParams.get('scope'), 'repo');
  assert.equal(authorize.searchParams.get('code_challenge_method'), 'S256');
  challenge = authorize.searchParams.get('code_challenge');
  const state = authorize.searchParams.get('state');

  const completed = await call('POST', '/github/oauth/complete', { state, code: 'fixture-code' });
  assert.equal(completed.status, 200);
  assert.deepEqual(await completed.json(), { name: 'github-shop', login: 'Octo-Cat' });
  assert.equal((await call('POST', '/github/oauth/complete', { state, code: 'fixture-code' })).status, 409, 'state is single use');
  assert.equal(exchanges, 1);

  const entry = await VaultEntry.findOne({ name: 'github-shop' }).select('+encrypted');
  assert.equal(await github.accessToken(entry), token, 'a fresh token is used as is');
  assert.ok(entry.github.expiresAt > new Date() && entry.github.refreshExpiresAt > entry.github.expiresAt);
  assert.equal(renewals, 0);

  // When the access token is about to expire, the worker renews it once and saves the rotated refresh token.
  await VaultEntry.updateOne({ name: 'github-shop' }, { 'github.expiresAt': new Date(Date.now() - 1000) });
  assert.deepEqual(await github.renewExpiring(), []);
  assert.equal(renewals, 1);
  const renewed = await VaultEntry.findOne({ name: 'github-shop' }).select('+encrypted');
  assert.equal(await github.accessToken(renewed), current);
  assert.equal(github.parse(vault.open(renewed)).refreshToken, refresh);
  assert.deepEqual(await github.renewExpiring(), [], 'nothing is due right after a renewal');
  assert.equal(renewals, 1);
  assert.equal(entry.github.login, 'Octo-Cat');
  const listed = await (await call('GET', '/vault')).text();
  assert.ok(!listed.includes(token) && !listed.includes(entry.encrypted), 'the Vault listing never returns the token');
  const after = await (await call('GET', '/github')).json();
  assert.deepEqual(after.missing, []);
  assert.deepEqual(after.accounts.map(item => [item.name, item.login, item.usedBy]), [['github-shop', 'Octo-Cat', ['Shop']]]);

  // A connection in use by a pipeline, or bound into a site environment, is protected.
  assert.equal((await call('DELETE', '/github/github-shop')).status, 409);
  await Site.collection.insertOne({ name: 'Bound', secretBindings: { GIT_TOKEN: 'github-bound' } });
  assert.equal((await call('POST', '/github/oauth/start', { name: 'github-bound' })).status, 409);

  await Pipeline.deleteMany({});
  const removed = await call('DELETE', '/github/github-shop');
  assert.deepEqual(await removed.json(), { name: 'github-shop', revoked: true });
  assert.equal(revoked, 1);
  assert.equal(await VaultEntry.exists({ name: 'github-shop' }), null);
});
