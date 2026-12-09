const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const mongoose = require('mongoose');
const User = require('../src/models/User');
const Site = require('../src/models/Site');
const Deployment = require('../src/models/Deployment');
const app = require('../src/app');

test('project grants apply to REST, SSE, MCP and delegated all-project accounts', { skip: !process.env.DT_TEST_MONGO_URI }, async t => {
  process.env.JWT_SECRET = randomBytes(32).toString('hex');
  await mongoose.connect(process.env.DT_TEST_MONGO_URI, { dbName: 'dt_access_' + randomBytes(8).toString('hex') });
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  });
  const base = 'http://127.0.0.1:' + server.address().port;
  const password = 'Access fixture long password';
  await User.create({ username: 'root', password, role: 'superadmin' });
  await User.create({ username: 'legacy', password, role: 'admin' });
  const visible = await Site.create({ name: 'Visible', physicalPath: 'C:\\Visible', gitRepo: 'https://github.com/test/visible' });
  const hidden = await Site.create({ name: 'Hidden', physicalPath: 'C:\\Hidden', gitRepo: 'https://github.com/test/hidden' });
  const privateDeployment = await Deployment.create({
    site: hidden.id, siteName: hidden.name, gitRef: 'main', status: 'success', logs: ['private detail'],
  });
  const allowedDeployment = await Deployment.create({
    site: visible.id, siteName: visible.name, gitRef: 'main', status: 'success', logs: ['allowed detail'],
  });

  async function send(path, token, method = 'GET', body, extraHeaders = {}) {
    const response = await fetch(base + path, { method, headers: {
      ...(token && { Authorization: 'Bearer ' + token }),
      ...(body && { 'Content-Type': 'application/json' }),
      ...extraHeaders,
    }, ...(body && { body: JSON.stringify(body) }) });
    return { status: response.status, text: await response.text() };
  }
  async function json(...params) {
    const result = await send(...params);
    return { status: result.status, body: JSON.parse(result.text) };
  }
  async function login(username) {
    return (await json('/api/auth/login', null, 'POST', { username, password })).body.token;
  }
  async function mcp(token, method, params = {}) {
    return (await json('/mcp', token, 'POST', { jsonrpc: '2.0', id: 1, method, params },
      { Accept: 'application/json, text/event-stream' })).body.result;
  }
  const names = async token => (await json('/api/sites', token)).body.map(site => site.name);
  const root = await login('root');
  const legacy = await login('legacy');
  assert.deepEqual(await names(legacy), []);
  assert.deepEqual(await names(root), ['Hidden', 'Visible']);
  const manager = await json('/api/users', root, 'POST',
    { username: 'manager', password, role: 'admin', projectIds: [visible.id] });
  assert.equal(manager.status, 201);
  const operator = await json('/api/users', root, 'POST',
    { username: 'operator', password, role: 'operator', projectIds: [visible.id] });
  assert.equal(operator.status, 201);
  const viewer = await json('/api/users', root, 'POST',
    { username: 'viewer', password, role: 'viewer', allProjects: true });
  assert.equal(viewer.status, 201);
  const managerToken = await login('manager');
  const operatorToken = await login('operator');
  const viewerToken = await login('viewer');
  assert.deepEqual(await names(operatorToken), ['Visible']);
  assert.deepEqual(await names(viewerToken), ['Hidden', 'Visible']);
  const future = await Site.create({ name: 'Future', physicalPath: 'C:\\Future' });
  assert.deepEqual(await names(viewerToken), ['Future', 'Hidden', 'Visible']);
  assert.deepEqual(await names(operatorToken), ['Visible']);

  for (const path of ['/api/sites/' + hidden.id, '/api/sites/' + hidden.id + '/refs', '/api/sites/' + hidden.id + '/github',
    '/api/deployments/' + privateDeployment.id, '/api/deployments/' + privateDeployment.id + '/stream']) {
    assert.equal((await send(path, operatorToken)).status, 404, path);
  }
  const allowedStream = await send('/api/deployments/' + allowedDeployment.id + '/stream', operatorToken);
  assert.equal(allowedStream.status, 200);
  assert.match(allowedStream.text, /allowed detail/);
  assert.deepEqual((await json('/api/deployments?siteId=' + hidden.id, operatorToken)).body, []);
  assert.deepEqual((await json('/api/deployments', operatorToken)).body.map(item => item._id), [allowedDeployment.id]);
  assert.equal((await send('/api/deployments', operatorToken, 'POST', { siteId: visible.id, gitRef: 'main' })).status, 202);
  assert.equal((await send('/api/deployments', operatorToken, 'POST', { siteId: hidden.id, gitRef: 'main' })).status, 404);
  assert.equal((await send('/api/deployments', viewerToken, 'POST', { siteId: visible.id, gitRef: 'main' })).status, 403);
  assert.equal((await send('/api/sites/' + visible.id + '/github', managerToken, 'PUT', { triggers: [] })).status, 200);
  assert.equal((await send('/api/sites/' + hidden.id + '/github', managerToken, 'PUT', { triggers: [] })).status, 404);
  assert.equal((await send('/api/sites/' + visible.id + '/github', operatorToken, 'PUT', { triggers: [] })).status, 403);
  for (const path of ['/api/users', '/api/management/server', '/api/management/operations', '/api/management/vault',
    '/api/scripts', '/api/network/cloudflare/zones']) {
    assert.equal((await send(path, managerToken)).status, 403, path);
    assert.equal((await send(path, viewerToken)).status, 403, path);
  }
  assert.equal((await send('/api/users/' + manager.body._id, managerToken, 'PUT', { allProjects: true })).status, 403);
  const tools = (await mcp(viewerToken, 'tools/list')).tools.map(tool => tool.name);
  assert.ok(tools.includes('list_sites'));
  assert.ok(!tools.includes('deploy_site') && !tools.includes('server_status'));
  const listed = await mcp(operatorToken, 'tools/call', { name: 'list_sites', arguments: {} });
  assert.deepEqual(JSON.parse(listed.content[0].text).map(site => site.name), ['Visible']);
  const denied = await mcp(operatorToken, 'tools/call', { name: 'get_deployment', arguments: { id: privateDeployment.id } });
  assert.equal(denied.isError, true);
  assert.doesNotMatch(denied.content[0].text, /private detail/);
  for (const [site, expectedError] of [[visible, false], [hidden, true]]) {
    const result = await mcp(managerToken, 'tools/call', { name: 'set_github_triggers', arguments: { id: site.id, triggers: [] } });
    assert.equal(Boolean(result.isError), expectedError);
  }

  const activeDeployment = await Deployment.create({
    site: visible.id, siteName: visible.name, gitRef: 'main', status: 'running',
  });
  const activeStream = await fetch(base + '/api/deployments/' + activeDeployment.id + '/stream', {
    headers: { Authorization: 'Bearer ' + viewerToken },
    signal: AbortSignal.timeout(6000),
  });
  assert.equal(activeStream.status, 200);
  const reader = activeStream.body.getReader();
  assert.match(new TextDecoder().decode((await reader.read()).value), /"running"/);
  assert.equal((await send('/api/users/' + viewer.body._id, root, 'PUT', { allProjects: false, projectIds: [future.id] })).status, 200);
  assert.equal((await reader.read()).done, true);
  assert.equal((await send('/api/sites', viewerToken)).status, 401);
  assert.deepEqual(await names(await login('viewer')), ['Future']);
  assert.equal((await send('/api/users/' + manager.body._id, root, 'PUT', { projectIds: [] })).status, 200);
  assert.equal((await send('/api/sites', managerToken)).status, 401);
  assert.deepEqual(await names(await login('manager')), []);
});
