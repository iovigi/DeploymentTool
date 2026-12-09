const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createHash, randomBytes } = require('node:crypto');
const mongoose = require('mongoose');
const User = require('../src/models/User');
const Connection = require('../src/models/CloudflareConnection');
const app = require('../src/app');

test('Cloudflare sign-in uses single-use PKCE and refreshes the encrypted DNS grant', { skip: !process.env.DT_TEST_MONGO_URI }, async t => {
  process.env.JWT_SECRET = randomBytes(32).toString('hex');
  process.env.VAULT_KEY = randomBytes(32).toString('hex');
  process.env.PUBLIC_ORIGIN = 'https://deploy.example.test';
  await mongoose.connect(process.env.DT_TEST_MONGO_URI, { dbName: 'dt_cf_oauth_' + randomBytes(8).toString('hex') });
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  });

  const base = 'http://127.0.0.1:' + server.address().port;
  const provider = 'https://mcp.cloudflare.com';
  const network = '/api/network/cloudflare';
  const origin = process.env.PUBLIC_ORIGIN;
  const redirect = origin + '/?cloudflare=oauth';
  const zoneId = 'a'.repeat(32);
  const scope = 'user:read account:read offline_access zone.read dns.read dns.write';
  const password = 'Cloudflare test fixture password';
  await User.create(['admin', 'other-admin', 'operator'].map(username => ({
    username, password, role: username === 'operator' ? 'operator' : 'superadmin',
  })));
  const send = fetch;
  let challenge;
  let refreshRequests = 0;
  let codeExchanges = 0;
  const dnsRequests = [];

  t.mock.method(globalThis, 'fetch', async (url, init) => {
    const destination = new URL(url);
    assert.equal(destination.origin, provider);
    assert.equal(init.redirect, 'error');
    if (destination.pathname === '/register') {
      const registration = JSON.parse(init.body);
      assert.deepEqual(registration.redirect_uris, [redirect]);
      assert.equal(registration.token_endpoint_auth_method, 'none');
      return Response.json({ client_id: 'fixture-client' });
    }
    if (destination.pathname === '/token') {
      const params = new URLSearchParams(init.body);
      assert.equal(params.get('client_id'), 'fixture-client');
      assert.equal(params.get('resource'), provider + '/mcp');
      if (params.get('grant_type') === 'refresh_token') {
        refreshRequests++;
        assert.equal(params.get('refresh_token'), 'fixture-refresh-secret');
        return Response.json({ access_token: 'fresh-bearer', expires_in: 3600, token_type: 'Bearer' });
      }
      codeExchanges++;
      assert.equal(params.get('code'), 'fixture-code');
      assert.equal(params.get('redirect_uri'), redirect);
      assert.equal(createHash('sha256').update(params.get('code_verifier')).digest('base64url'), challenge);
      return Response.json({
        access_token: 'initial-bearer', refresh_token: 'fixture-refresh-secret', expires_in: 25, token_type: 'Bearer', scope,
      });
    }
    assert.equal(destination.pathname, '/mcp');
    const rpc = JSON.parse(init.body);
    if (rpc.method === 'notifications/initialized') return new Response(null, { status: 202 });
    const envelope = result => Response.json({ jsonrpc: '2.0', id: rpc.id, result });
    if (rpc.method === 'initialize') return envelope({
      protocolVersion: rpc.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'fixture', version: '1' },
    });
    assert.equal(rpc.method, 'tools/call');
    assert.equal(rpc.params.name, 'execute');
    const { code, truncate } = rpc.params.arguments;
    assert.equal(truncate, false);
    const literal = /^async \(\) => cloudflare\.request\(JSON\.parse\((.*)\)\)$/.exec(code);
    const request = JSON.parse(JSON.parse(literal[1]));
    dnsRequests.push({ ...request, bearer: new Headers(init.headers).get('authorization') });
    const listing = request.method === 'GET';
    return envelope({ content: [{ type: 'text', text: JSON.stringify({
      success: true, result: listing ? [{ id: zoneId, name: 'example.test' }] : request.body, result_info: { total_pages: 1 },
    }) }] });
  });

  async function request(path, method = 'GET', body, cookie, requestOrigin = origin) {
    const response = await send(base + path, { method, headers: {
      Origin: requestOrigin, 'X-DeploymentTool-Request': '1',
      ...(cookie && { Cookie: cookie }), 'Content-Type': 'application/json',
    }, ...(body !== undefined && { body: JSON.stringify(body) }) });
    return { status: response.status, headers: response.headers, value: await response.json() };
  }
  async function login(username) {
    const session = await request('/api/auth/session', 'POST', { username, password });
    assert.equal(session.status, 200);
    return session.headers.get('set-cookie').split(';')[0];
  }
  const admin = await login('admin');
  const otherAdmin = await login('other-admin');
  const operator = await login('operator');
  assert.equal((await request(network + '/oauth/start', 'POST', {}, operator)).status, 403);
  assert.equal((await request(network + '/oauth/start', 'POST', {}, admin, 'https://other.example.test')).status, 403);
  const start = await request(network + '/oauth/start', 'POST', {}, admin);
  assert.equal(start.status, 200);
  const url = new URL(start.value.authorizationUrl);
  assert.equal(url.origin + url.pathname, provider + '/authorize');
  assert.equal(url.searchParams.get('scope'), scope);
  assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
  challenge = url.searchParams.get('code_challenge');
  const returned = { state: url.searchParams.get('state'), code: 'fixture-code', iss: provider };
  const complete = network + '/oauth/complete';
  assert.equal((await request(complete, 'POST', returned, otherAdmin)).status, 409);
  assert.equal((await request(complete, 'POST', { ...returned, iss: 'https://other.example.test' }, admin)).status, 400);
  const connected = await request(complete, 'POST', returned, admin);
  assert.equal(connected.status, 200);
  assert.equal(connected.value.mode, 'oauth');
  assert.equal((await request(complete, 'POST', returned, admin)).status, 409);
  assert.equal(codeExchanges, 1);
  const stored = await Connection.findById('primary').select('+encrypted').lean();
  assert.doesNotMatch(JSON.stringify({ stored, status: connected.value }), /initial-bearer|fixture-refresh-secret/);

  const update = { type: 'TXT', name: 'example.test', content: '"); throw Error(); // ` ${value}' };
  const [leads, write] = await Promise.all([
    request(network + '/zones', 'GET', undefined, admin),
    request(network + '/zones/' + zoneId + '/records', 'POST', update, admin),
  ]);
  assert.equal(leads.status, 200);
  assert.equal(write.status, 201);
  assert.deepEqual(write.value, update);
  assert.equal(refreshRequests, 1);
  assert.equal(dnsRequests[0].bearer, 'Bearer initial-bearer');
  assert.ok(dnsRequests.slice(1).every(item => item.bearer === 'Bearer fresh-bearer'));
  assert.equal((await request(network, 'DELETE', undefined, admin)).value.connected, false);
});
