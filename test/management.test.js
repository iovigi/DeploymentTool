const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const mongoose = require('mongoose');
const app = require('../src/app');
const User = require('../src/models/User');
const Site = require('../src/models/Site');
const Operation = require('../src/models/Operation');
const ServerSnapshot = require('../src/models/ServerSnapshot');
const Deployment = require('../src/models/Deployment');
const { hashScript, schemas, environment } = require('../src/services/management.service');
const { seal, open } = require('../src/services/vault.service');

process.env.VAULT_KEY = randomBytes(32).toString('hex');
process.env.JWT_SECRET = randomBytes(32).toString('hex');

test('Vault ciphertext authenticates both secret and entry metadata', () => {
  const name = 'orders-db';
  const value = 'server=x;password=credential';
  const kind = 'database';
  const encrypted = seal(value, name, kind);
  assert.notEqual(encrypted, seal(value, name, kind));
  assert.equal(open({ name, kind, encrypted }), value);
  assert.throws(() => open({ name: 'other-db', kind, encrypted }));
  const tampered = Buffer.from(encrypted, 'base64');
  tampered[tampered.length - 1] ^= 1;
  assert.throws(() => open({ name, kind, encrypted: tampered.toString('base64') }));
});

test('validates HTTPS, dangerous environment overrides and exact script approval', () => {
  assert.equal(schemas['site.create'].safeParse({
    name: 'Demo',
    bindings: [{ protocol: 'https', port: 443, hostname: 'demo.example.org' }],
  }).success, false);
  assert.equal(schemas['iis.restart'].safeParse({ confirm: 'true' }).success, false);
  assert.equal(environment.safeParse('PATH').success, false);
  assert.equal(environment.safeParse('SMTP_PASSWORD').success, true);
  assert.equal(hashScript('\uFEFF# hello\r\n'), hashScript('# hello\n'));
  assert.notEqual(hashScript('# hello'), hashScript('# hello\n'));
});

test('REST and MCP share the durable queue and enforce roles', { skip: !process.env.DT_TEST_MONGO_URI }, async t => {
  const dbName = 'dt_test_' + randomBytes(8).toString('hex');
  await mongoose.connect(process.env.DT_TEST_MONGO_URI, { dbName });
  t.after(async () => {
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  });
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = 'http://127.0.0.1:' + server.address().port;

  const password = 'local-fixture-password';
  await User.create([
    { username: 'admin', role: 'admin', password },
    { username: 'operator', role: 'operator', password },
  ]);

  async function request(path, { token, method = 'GET', body, headers } = {}) {
    const response = await fetch(base + path, {
      method,
      headers: {
        ...(body && { 'Content-Type': 'application/json' }),
        ...(token && { Authorization: 'Bearer ' + token }),
        ...headers,
      },
      body: body && JSON.stringify(body),
    });
    const data = await response.json().catch(() => null);
    return { status: response.status, data, headers: response.headers };
  }

  async function login(username) {
    const response = await request('/api/auth/login', { method: 'POST', body: { username, password } });
    assert.equal(response.status, 200);
    return response.data.token;
  }

  async function mcp(token, method, params = {}, headers = {}) {
    return request('/mcp', {
      token, method: 'POST', body: { jsonrpc: '2.0', id: 1, method, params },
      headers: { Accept: 'application/json, text/event-stream', ...headers },
    });
  }

  const admin = await login('admin');
  const operator = await login('operator');
  assert.equal((await request('/healthz')).headers.get('X-DeploymentTool-Health'), 'ready');
  assert.equal((await request('/api/sites?token=' + admin)).status, 401);
  assert.equal((await request('/api/sites', { token: operator, method: 'POST', body: { name: 'A' } })).status, 403);
  assert.equal((await request('/api/management/iis/restart', { token: admin, method: 'POST', body: { confirm: false } })).status, 400);
  assert.equal((await mcp(admin, 'tools/list', {}, { Origin: 'https://untrusted.example' })).status, 403);

  const init = await mcp(admin, 'initialize', {
    protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1.0.0' },
  });
  assert.equal(init.data.result.serverInfo.name, 'DeploymentTool');
  const list = await mcp(operator, 'tools/list');
  assert.ok(list.data.result.tools.some(tool => tool.name === 'deploy_site'));
  assert.ok(!list.data.result.tools.some(tool => tool.name === 'run_powershell'));

  const rest = await request('/api/sites', { token: admin, method: 'POST', body: { name: 'REST site' } });
  assert.equal(rest.status, 202);
  assert.equal(rest.data.status, 'pending');
  assert.equal(await Site.countDocuments(), 0);

  const rpc = await mcp(admin, 'tools/call', { name: 'create_site', arguments: { name: 'MCP site' } });
  const result = JSON.parse(rpc.data.result.content[0].text);
  const pending = await Operation.findById(result._id).select('+payload');
  assert.equal(pending.kind, 'site.create');
  assert.equal(pending.payload.name, 'MCP site');

  const script = await mcp(admin, 'tools/call', { name: 'run_powershell', arguments: { content: 'Write-Output Fixture' } });
  const scriptJob = JSON.parse(script.data.result.content[0].text);
  const queuedScript = await Operation.findById(scriptJob._id).select('+payload').lean();
  assert.deepEqual(queuedScript.payload, { hash: hashScript('Write-Output Fixture') });

  const vault = await request('/api/management/vault', {
    token: admin, method: 'POST', body: { name: 'mail', kind: 'smtp', value: 'private fixture' },
  });
  const detail = await request('/api/management/operations/' + vault.data._id, { token: admin });
  assert.equal(vault.status, 202);
  assert.equal(detail.data.payload, undefined);
  const job = await Operation.findById(vault.data._id).select('+payload');
  assert.equal(open(job.payload), 'private fixture');
  assert.ok(!JSON.stringify(job.payload).includes('private fixture'));

  const site = await Site.create({ name: 'Test', physicalPath: 'C:\\Sites\\test', gitRepo: 'https://example.org/test.git' });
  const deployment = await request('/api/deployments', {
    token: operator, method: 'POST', body: { siteId: site.id, gitRef: 'main' },
  });
  assert.equal(deployment.status, 202);
  assert.equal((await Deployment.findById(deployment.data._id)).workerQueued, true);
  assert.equal((await Deployment.findById(deployment.data._id)).status, 'pending');

  await ServerSnapshot.create({ _id: 'local', sampledAt: new Date(), events: [{ id: 123 }], iis: { sites: [] } });
  assert.equal((await request('/api/management/server', { token: admin })).data.events[0].id, 123);
  assert.equal((await request('/api/management/server', { token: operator })).data.events, undefined);
});
