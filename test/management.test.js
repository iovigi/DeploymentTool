const { test } = require('node:test');
const { execFileSync } = require('node:child_process');
const { mkdtemp, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');
const { createHmac, randomBytes } = require('node:crypto');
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
  assert.equal(environment.safeParse('MONGODB_URI').success, true);
  assert.equal(environment.safeParse('JWT_SECRET').success, true);
  assert.equal(environment.safeParse('VAULT_KEY').success, false);
  assert.equal(environment.safeParse('NODE_OPTIONS').success, false);
  assert.equal(hashScript('\uFEFF# hello\r\n'), hashScript('# hello\n'));
  assert.notEqual(hashScript('# hello'), hashScript('# hello\n'));
});

test('GitHub deployment checks out the tested tip and skips hooks for stale runs', async t => {
  const { checkoutVerifiedWorkflow } = require('../src/services/git.service');
  const dir = await mkdtemp(path.join(tmpdir(), 'deployment-tool-git-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  function git(...args) {
    return execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();
  }
  git('init', '-q');
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '--allow-empty', '-qm', 'passed');
  const commit = git('rev-parse', 'HEAD');
  git('update-ref', 'refs/remotes/origin/main', commit);
  let hooks = 0;
  const deploy = verifiedCommit => checkoutVerifiedWorkflow(dir, 'main', verifiedCommit, () => {}, () => hooks++);
  assert.equal(await deploy(commit), commit);
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '--allow-empty', '-qm', 'newer');
  git('update-ref', 'refs/remotes/origin/main', git('rev-parse', 'HEAD'));
  await assert.rejects(deploy(commit), /no longer at the configured branch tip/);
  assert.equal(hooks, 1);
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
    { username: 'admin', role: 'superadmin', password },
    { username: 'operator', role: 'operator', allProjects: true, password },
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

  const mcpVault = await mcp(admin, 'tools/call', {
    name: 'set_vault_entry', arguments: { name: 'shop.site-url', kind: 'service', value: 'https://shop.example' },
  });
  const mcpVaultJob = await Operation.findById(JSON.parse(mcpVault.data.result.content[0].text)._id).select('+payload');
  assert.equal(mcpVaultJob.kind, 'vault.set');
  assert.equal(open(mcpVaultJob.payload), 'https://shop.example');
  assert.ok(!JSON.stringify(mcpVaultJob.payload).includes('shop.example'));
  assert.ok(!(await mcp(operator, 'tools/list')).data.result.tools.some(tool => tool.name === 'set_vault_entry'));

  const bound = await Site.create({ name: 'Bound', physicalPath: 'C:\\Sites\\bound', secretBindings: { SITE_URL: 'shop.site-url' } });
  const secrets = await mcp(admin, 'tools/call', { name: 'get_site_secrets', arguments: { id: bound.id } });
  assert.deepEqual(JSON.parse(secrets.data.result.content[0].text).bindings, { SITE_URL: 'shop.site-url' });
  await bound.deleteOne();

  const site = await Site.create({ name: 'Test', physicalPath: 'C:\\Sites\\test', gitRepo: 'https://example.org/test.git' });
  const deployment = await request('/api/deployments', {
    token: operator, method: 'POST', body: { siteId: site.id, gitRef: 'main' },
  });
  assert.equal(deployment.status, 202);
  assert.equal((await Deployment.findById(deployment.data._id)).workerQueued, true);
  assert.equal((await Deployment.findById(deployment.data._id)).status, 'pending');

  await ServerSnapshot.create({ _id: 'local', sampledAt: new Date(), events: [{ id: 123 }], iis: { sites: [] } });
  assert.equal((await request('/api/management/server', { token: admin })).data.events[0].id, 123);
  assert.equal((await request('/api/management/server', { token: operator })).status, 403);

  await Deployment.createIndexes();
  const tracked = await Site.create({
    name: 'GitHub site', physicalPath: 'C:\\Sites\\github', gitRepo: 'https://github.com/Example/App.git',
  });
  const configPath = `/api/sites/${tracked.id}/github`;
  const triggers = [
    { workflowId: 456, branch: 'main', event: 'push', autoDeploy: true },
    { workflowId: 789, branch: 'release', event: 'workflow_dispatch' },
  ];
  assert.equal((await request(configPath, { token: operator, method: 'PUT', body: { triggers } })).status, 403);
  const configured = await mcp(admin, 'tools/call', { name: 'set_github_triggers', arguments: { id: tracked.id, triggers } });
  assert.equal(JSON.parse(configured.data.result.content[0].text).repository, 'example/app');
  const secret = process.env.GITHUB_WEBHOOK_SECRET = randomBytes(32).toString('hex');
  const repository = { id: 200, full_name: 'Example/App' };
  const testedCommit = 'a'.repeat(40);

  function webhook(action, fields = {}, signatureOverride) {
    const payload = {
      action, repository, workflow_run: {
        id: 101, name: 'CI', workflow_id: 456, run_attempt: 1, head_branch: 'main',
        head_sha: testedCommit, head_repository: repository, event: 'push', conclusion: 'success',
        updated_at: '2026-10-08T12:30:00Z', ...fields,
      },
    };
    return request('/api/github/webhook', {
      method: 'POST', body: payload, headers: {
        'X-GitHub-Event': 'workflow_run',
        'X-Hub-Signature-256': signatureOverride || 'sha256=' + createHmac('sha256', secret).update(JSON.stringify(payload)).digest('hex'),
      },
    });
  }

  assert.equal((await webhook('completed', {}, 'sha256=' + '0'.repeat(64))).status, 401);
  assert.equal((await webhook('requested')).data.queued, 0);
  assert.equal((await webhook('in_progress')).data.watched, 1);
  assert.equal((await webhook('completed', { conclusion: 'failure', id: 102 })).data.queued, 0);
  assert.equal((await webhook('completed', { workflow_id: 422 })).data.watched, 0);
  assert.equal((await webhook('completed', { head_branch: 'wrong-branch' })).data.watched, 0);
  assert.equal((await webhook('completed', { head_repository: { id: 999, full_name: 'Fork/App' } })).data.ignored, true);
  assert.equal((await webhook('completed', { event: 'pull_request' })).data.ignored, true);
  const monitored = await webhook('completed', { id: 103, workflow_id: 789, head_branch: 'release', event: 'workflow_dispatch' });
  assert.deepEqual(monitored.data, { watched: 1, queued: 0 });

  const deliveries = await Promise.all([webhook('completed'), webhook('completed'), webhook('completed')]);
  assert.deepEqual(deliveries.map(delivery => delivery.status), [200, 200, 200]);
  assert.equal(deliveries.reduce((count, delivery) => count + delivery.data.queued, 0), 1);
  const jobFromGitHub = await Deployment.findOne({ 'github.runId': 101 });
  assert.equal(jobFromGitHub.gitRef, testedCommit);
  assert.equal(jobFromGitHub.status, 'pending');
  await webhook('in_progress');
  assert.equal((await webhook('completed', { run_attempt: 2 })).data.queued, 1);
  const activity = (await request(configPath, { token: operator })).data;
  assert.equal(activity.runs.length, 4);
  assert.equal(activity.runs.find(run => run.runId === 102).conclusion, 'failure');
  assert.equal(activity.runs.find(run => run.runId === 103).deployment, null);
  const completed = activity.runs.find(run => run.runId === 101 && run.attempt === 1);
  assert.equal(completed.status, 'completed');
  assert.equal(completed.deployment.id, jobFromGitHub.id);

  const { isStillEnabled } = require('../src/services/github.service');
  assert.equal(isStillEnabled(await Site.findById(tracked.id), jobFromGitHub.github), true);
  await request(configPath, { token: admin, method: 'PUT', body: { triggers: [] } });
  assert.equal((await webhook('completed', { run_attempt: 3 })).data.watched, 0);
  assert.equal(isStillEnabled(await Site.findById(tracked.id), jobFromGitHub.github), false);

  // Pipeline-only sites use the worker's repository and allowed branches.
  const Pipeline = require('../src/models/Pipeline');
  const summary = { file: 'ci.json', repository: tracked.gitRepo, branches: ['main'] };
  await Site.updateOne({ _id: tracked.id }, { $set: { gitRepo: '', 'iisImport.readOnly': true } });
  await Pipeline.create({ _id: 'github site', valid: true, file: summary.file, summary });
  const save = rule => mcp(admin, 'tools/call', {
    name: 'set_github_triggers', arguments: { id: tracked.id, triggers: [rule] },
  });
  const defaults = JSON.parse((await save({ workflowId: 456 })).data.result.content[0].text);
  assert.deepEqual(defaults.triggers, [{ workflowId: 456, branch: 'main', event: 'push', enabled: true, autoDeploy: false }]);
  assert.equal((await webhook('completed', { id: 104 })).data.queued, 0);
  assert.equal((await request(configPath, { token: admin, method: 'POST', body: { triggers } })).status, 400);
  const optedIn = await save({ workflowId: 456, autoDeploy: true });
  assert.equal(JSON.parse(optedIn.data.result.content[0].text).pipeline, summary.file);
  assert.equal((await webhook('completed', { id: 105, conclusion: 'failure' })).data.queued, 0);
  assert.equal((await webhook('completed', { id: 106 })).data.queued, 1);
  const release = await Deployment.findOne({ 'github.runId': 106 });
  assert.deepEqual([release.pipeline, release.branch, release.commit], [summary.file, 'main', testedCommit]);
  const current = await Site.findById(tracked.id);
  assert.equal(isStillEnabled(current, release.github, summary), true);
  assert.equal(isStillEnabled(current, release.github, { ...summary, repository: 'https://github.com/example/other' }), false);
  assert.equal(isStillEnabled(current, release.github, { ...summary, branches: ['dev'] }), false);
  assert.equal(isStillEnabled(current, release.github), false);
  assert.equal((await request(configPath, { token: admin, method: 'POST', body: { triggers: [] } })).status, 200);
  assert.equal(isStillEnabled(await Site.findById(tracked.id), release.github, summary), false);
  await Pipeline.deleteOne({ _id: 'github site' });

  const Connection = require('../src/models/CloudflareConnection');
  const baseNetwork = '/api/network';
  assert.equal((await request(baseNetwork + '/cloudflare', { token: operator })).status, 403);
  assert.equal((await request(baseNetwork + '/hosts/read', { token: operator, method: 'POST', body: {} })).status, 403);

  const newPassword = 'Local fixture mailbox!1';
  const account = await request(baseNetwork + '/mail/accounts', {
    token: admin, method: 'PUT',
    body: { domain: 'example.net', address: 'sales@example.net', password: newPassword, forwardTo: 'hello@example.org' },
  });
  assert.equal(account.status, 202);
  const pendingMail = await Operation.findById(account.data._id).select('+payload').lean();
  assert.equal(pendingMail.payload.password, undefined);
  assert.equal(open({ name: 'sales@example.net', kind: 'hmail-password', encrypted: pendingMail.payload.encryptedPassword }), newPassword);

  const iisBinding = await request(baseNetwork + '/iis/bind', {
    token: admin, method: 'POST', body: { id: site.id, binding: { protocol: 'http', hostname: 'app.example.net', port: 80 } },
  });
  assert.equal(iisBinding.status, 202);
  assert.equal((await Operation.findById(iisBinding.data._id).select('+payload')).payload.binding.hostname, 'app.example.net');
  const hostsUpdate = { revision: '1'.repeat(64), entries: [{ hostname: 'test.example.net', ip: '127.0.0.1' }] };
  for (const [method, path] of [['POST', '/hosts/save'], ['PUT', '/hosts']]) {
    const hostsJob = await request(baseNetwork + path, { token: admin, method, body: hostsUpdate });
    assert.equal(hostsJob.status, 202);
    const queued = await Operation.findById(hostsJob.data._id).select('+payload').lean();
    assert.equal(queued.kind, 'hosts.save');
    assert.deepEqual(queued.payload, hostsUpdate);
    assert.equal((await request(baseNetwork + path, { token: operator, method, body: hostsUpdate })).status, 403);
  }

  const providerToken = 'fixture-token-only-for-cloudflare';
  const zoneId = '1'.repeat(32);
  const recordId = '2'.repeat(32);
  const calls = [];
  const actualFetch = global.fetch;
  t.mock.method(global, 'fetch', async (url, init) => {
    if (!String(url).startsWith('https://api.cloudflare.com/')) return actualFetch(url, init);
    assert.equal(init.headers.Authorization, 'Bearer ' + providerToken);
    const path = new URL(url).pathname.replace('/client/v4', '');
    calls.push({ method: init.method, path, body: init.body && JSON.parse(init.body) });
    const result = path === '/zones' ? [{ id: zoneId, name: 'example.net' }] :
      init.method === 'GET' ? [] : { id: recordId };
    return Response.json({ success: true, result, result_info: { total_pages: 1 } });
  });
  const connection = await request(baseNetwork + '/cloudflare', { token: admin, method: 'PUT', body: { token: providerToken } });
  assert.equal(connection.data.connected, true);
  assert.equal(connection.data.token, undefined);
  const storedConnection = await Connection.findById('primary').select('+encrypted');
  assert.ok(!JSON.stringify(storedConnection).includes(providerToken));
  assert.equal(open({ name: 'cloudflare-primary', kind: 'provider-token', encrypted: storedConnection.encrypted }), providerToken);
  const recordsPath = baseNetwork + '/cloudflare/zones/' + zoneId + '/records';
  assert.equal((await request(recordsPath, { token: admin })).status, 200);
  assert.equal((await request(recordsPath, { token: admin, method: 'POST', body: {
    type: 'SRV', name: '_service._tcp.example.net', data: { port: 443, priority: 0, weight: 20, target: 'app.example.net' },
  } })).status, 201);
  assert.equal(calls.at(-1).body.data.port, 443);
  const recordPath = recordsPath + '/' + recordId;
  assert.equal((await request(recordPath, { token: admin, method: 'PATCH', body: { ttl: 600 } })).status, 200);
  assert.deepEqual(calls.at(-1).body, { ttl: 600 });
  assert.equal((await request(recordPath, { token: admin, method: 'DELETE' })).status, 200);
  assert.equal(calls.at(-1).method, 'DELETE');

  const dnsTool = await mcp(admin, 'tools/call', {
    name: 'preview_dns_records', arguments: { purpose: 'iis', domain: 'app.example.net', ip: '192.0.2.4' },
  });
  assert.equal(JSON.parse(dnsTool.data.result.content[0].text).records[0].type, 'A');
  assert.equal((await request(baseNetwork + '/cloudflare', { token: admin, method: 'DELETE' })).data.connected, false);


  process.env.IIS_SITES_ROOT = 'C:\\ManagedSites';
  process.env.IIS_IMPORT_ROOTS = 'D:\\inetpub';
  process.env.IIS_PROTECTED_SITES = 'Dashboard';
  const windows = require('../src/worker/windows');
  const inventoryBindings = [{ protocol: 'http', information: '*:80:app.example.test' }];
  const inventorySites = [
    { id: 12, name: 'App', physicalPath: 'D:\\inetpub\\app', appPoolName: 'AppPool', managedRuntime: '', state: 'Started', bindings: inventoryBindings },
    { id: 13, name: 'Dashboard', physicalPath: 'D:\\inetpub\\dashboard', appPoolName: 'DashboardPool', managedRuntime: '', state: 'Started', bindings: inventoryBindings },
    { id: 14, name: 'Existing alias binding', physicalPath: 'C:\\ManagedSites\\alias', appPoolName: 'AliasPool', managedRuntime: 'v4.0',
      state: 'Stopped', bindings: [{ protocol: 'http', information: '192.0.2.20:81:legacy.example.test' }] },
    { id: 15, name: 'Changed IIS site', physicalPath: 'D:\\inetpub\\changed', appPoolName: 'ChangedPool', managedRuntime: '', state: 'Started', bindings: inventoryBindings },
  ];
  t.mock.method(windows, 'invoke', async (script, payload) => {
    assert.equal(script, 'iis.ps1');
    assert.equal(payload.action, 'inventory');
    assert.ok(payload.roots.includes('D:\\inetpub'));
    const sites = payload.ids ? inventorySites.filter(item => payload.ids.includes(item.id)) : inventorySites;
    return { server: 'win-host', total: inventorySites.length, limit: 25, sites };
  });
  const importWorker = require('../src/worker/iis-import');
  const previewPath = '/api/sites/import/preview';
  assert.equal((await request(previewPath, { token: operator, method: 'POST', body: { server: 'win-host' } })).status, 403);
  assert.equal((await request(previewPath, { token: admin, method: 'POST', body: { server: 'http://other.test' } })).status, 400);
  const previewJob = await request(previewPath, { token: admin, method: 'POST', body: { server: 'WIN-HOST' } });
  assert.equal(previewJob.status, 202);
  const pendingPreview = await Operation.findById(previewJob.data._id).select('+payload').lean();
  const inventory = await importWorker.inventory(pendingPreview.payload);
  assert.equal(inventory.server, 'win-host');
  assert.deepEqual(inventory.sites.map(item => item.eligible), [true, false, false, true]);
  inventorySites[3].appPoolName = 'ReplacementPool';
  const selectedSites = inventory.sites.map(({ id, revision }) => ({ id, revision }));
  const importJob = await request('/api/sites/import', { token: admin, method: 'POST',
    body: { server: 'win-host', manageEligible: true, sites: selectedSites },
  });
  assert.equal(importJob.status, 202);
  const importInput = (await Operation.findById(importJob.data._id).select('+payload').lean()).payload;
  const imported = await importWorker.register(importInput);
  assert.deepEqual(imported.sites.map(item => [item.status, item.managed]), [
    ['imported', true], ['imported', false], ['imported', false], ['skipped', undefined],
  ]);
  const appSite = await Site.findById(imported.sites[0].id);
  assert.equal(appSite.iisImport.siteId, 12);
  assert.equal(appSite.bindings[0].hostname, 'app.example.test');
  const viewOnly = imported.sites[2].id;
  assert.equal((await Site.findById(viewOnly)).iisImport.nativeBindings[0].information, '192.0.2.20:81:legacy.example.test');
  const again = await importWorker.register(importInput);
  assert.equal(again.sites.filter(item => item.status === 'alreadyRegistered').length, 3);
  assert.equal((await request('/api/sites/' + viewOnly, { token: admin, method: 'PUT', body: { gitRepo: 'https://example.test/repo.git' } })).status, 409);
  await require('../src/worker/jobs').runOperation({ kind: 'site.delete', payload: { id: viewOnly } });
  assert.equal(await Site.findById(viewOnly), null);

});
