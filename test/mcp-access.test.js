const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createHash, randomBytes } = require('node:crypto');
const http = require('node:http');
const mongoose = require('mongoose');
const User = require('../src/models/User');
const Site = require('../src/models/Site');
const Operation = require('../src/models/Operation');
const Snapshot = require('../src/models/ServerSnapshot');
const app = require('../src/app');
const { checkSiteHttp } = require('../src/worker/windows');

test('site HTTP health checks use HEAD and do not follow redirects', async t => {
  const requests = [];
  const server = http.createServer((req, res) => {
    requests.push({ method: req.method, path: req.url, host: req.headers.host });
    res.writeHead(302, { Location: '/other' }).end();
  });
  server.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const port = server.address().port;
  assert.deepEqual(await checkSiteHttp({ protocol: 'http', hostname: 'site.example.test', port }),
    { reachable: true, httpStatus: 302, ok: true });
  assert.deepEqual(requests, [{ method: 'HEAD', path: '/', host: 'site.example.test:' + port }]);
});

test('modern MCP, OAuth consent, project restrictions and refresh rotation', { skip: !process.env.DT_TEST_MONGO_URI }, async t => {
  process.env.JWT_SECRET = randomBytes(32).toString('hex');
  process.env.PUBLIC_ORIGIN = 'https://deploy.example.test';
  const origin = process.env.PUBLIC_ORIGIN;
  const resource = origin + '/mcp';
  await mongoose.connect(process.env.DT_TEST_MONGO_URI, { dbName: 'dt_mcp_' + randomBytes(8).toString('hex') });
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  });
  const base = 'http://127.0.0.1:' + server.address().port;
  const password = 'Integration test long password';
  const allowed = await Site.create({ name: 'Allowed', physicalPath: 'C:\\Allowed' });
  const denied = await Site.create({ name: 'Denied', physicalPath: 'C:\\Denied' });
  await User.create({ username: 'admin', password, role: 'superadmin' });
  const operator = await User.create({ username: 'operator', password, role: 'operator', projectIds: [allowed.id] });
  await Snapshot.create({ _id: 'local', sampledAt: new Date(), iis: { sites: [{ name: allowed.name, state: 'Started' }] } });

  async function send(path, method = 'GET', body, headers = {}) {
    const form = body instanceof URLSearchParams;
    const response = await fetch(base + path, { method, redirect: 'manual', headers: {
      ...(body && { 'Content-Type': form ? 'application/x-www-form-urlencoded' : 'application/json' }), ...headers,
    }, ...(body && { body: form ? body : JSON.stringify(body) }) });
    const text = await response.text();
    return { status: response.status, headers: response.headers,
      value: response.headers.get('Content-Type')?.includes('application/json') ? JSON.parse(text) : text };
  }
  async function login(username) {
    const headers = { Origin: origin, 'X-DeploymentTool-Request': '1' };
    const session = await send('/api/auth/session', 'POST', { username, password }, headers);
    assert.equal(session.status, 200);
    return { ...headers, Cookie: session.headers.get('Set-Cookie').split(';')[0] };
  }
  async function modern(token, method, params = {}) {
    const protocol = '2026-07-28';
    return send('/mcp', 'POST', { jsonrpc: '2.0', id: 1, method, params: {
      ...params, _meta: {
        'io.modelcontextprotocol/protocolVersion': protocol,
        'io.modelcontextprotocol/clientInfo': { name: 'fixture', version: '1' },
        'io.modelcontextprotocol/clientCapabilities': {},
      },
    } }, {
      Authorization: 'Bearer ' + token, Accept: 'application/json, text/event-stream',
      'MCP-Protocol-Version': protocol, 'Mcp-Method': method,
      ...(params.name && { 'Mcp-Name': params.name }),
    });
  }
  const guest = await send('/mcp', 'POST', { jsonrpc: '2.0', id: 1, method: 'tools/list' });
  assert.equal(guest.status, 401);
  assert.match(guest.headers.get('WWW-Authenticate'), /oauth-protected-resource\/mcp/);
  assert.equal((await send('/mcp', 'POST', {}, { Origin: 'https://other.example.test' })).status, 403);
  const metadata = await send('/.well-known/oauth-protected-resource/mcp');
  assert.equal(metadata.value.resource, resource);
  assert.equal((await send('/.well-known/oauth-authorization-server')).value.issuer, origin);
  assert.match((await send('/mcp-connect.html')).value, /MCP Connections/);

  const adminSession = await login('admin');
  const operatorSession = await login('operator');
  const grantPath = '/api/mcp-access';
  assert.equal((await send(grantPath, 'POST', { name: 'elevate', role: 'superadmin', allProjects: true }, operatorSession)).status, 403);
  assert.equal((await send(grantPath, 'POST', { name: 'foreign', role: 'viewer', projectIds: [denied.id] }, operatorSession)).status, 403);
  const desktop = await send(grantPath, 'POST', { name: 'Claude Code', role: 'viewer', projectIds: [allowed.id] }, adminSession);
  assert.equal(desktop.status, 201);
  const manual = desktop.value.token;
  assert.equal((await send('/api/sites', 'GET', null, { Authorization: 'Bearer ' + manual })).status, 401);
  const listed = await modern(manual, 'tools/list');
  assert.equal(listed.status, 200, JSON.stringify(listed.value));
  const names = listed.value.result.tools.map(tool => tool.name);
  assert.ok(names.includes('get_site_health') && !names.includes('deploy_site') && !names.includes('read_hmail'));
  assert.equal((await send('/api/sites/' + allowed.id + '/warmup', 'PUT', {}, operatorSession)).status, 403);
  const check = (name, args) => modern(manual, 'tools/call', { name, arguments: args });
  assert.ok(names.includes('get_warmup_status') && !names.includes('configure_site_warmup'));
  assert.equal((await check('get_warmup_status', { id: denied.id })).value.result.isError, true);
  const health = await check('get_site_health', { id: allowed.id });
  assert.equal(JSON.parse(health.value.result.content[0].text).iisState, 'Started');
  assert.equal((await check('get_site_health', { id: denied.id })).value.result.isError, true);
  assert.equal((await check('check_site_http', { id: denied.id })).value.result.isError, true);
  const queued = await check('check_site_http', { id: allowed.id });
  const jobId = JSON.parse(queued.value.result.content[0].text)._id;
  await Operation.updateOne({ _id: jobId }, { status: 'success', result: { httpStatus: 200 } });
  assert.equal(JSON.parse((await check('get_site_http_check', { id: jobId })).value.result.content[0].text).result.httpStatus, 200);
  const otherJob = await Operation.create({ kind: 'site.health', requestedBy: 'test', site: denied.id, payload: { id: denied.id } });
  assert.equal((await check('get_site_http_check', { id: otherJob.id })).value.result.isError, true);
  const list = await send(grantPath, 'GET', null, adminSession);
  assert.ok(!JSON.stringify(list.value).includes(manual));

  const redirect = 'http://127.0.0.1:23456/callback';
  const registration = await send('/oauth/register', 'POST', {
    client_name: 'Codex', redirect_uris: [redirect], token_endpoint_auth_method: 'none',
  });
  assert.equal(registration.status, 201);
  const clientId = registration.value.client_id;
  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  const params = new URLSearchParams({
    response_type: 'code', client_id: clientId, redirect_uri: redirect, code_challenge_method: 'S256',
    code_challenge: challenge, scope: 'mcp:access offline_access', state: 'example-state', resource,
  });
  const wrongAudience = new URLSearchParams(params);
  wrongAudience.set('resource', 'https://other.example.test/mcp');
  assert.equal((await send('/oauth/authorize?' + wrongAudience)).value.error, 'invalid_target');
  const authorization = await send('/oauth/authorize?' + params);
  assert.equal(authorization.status, 303);
  const pending = new URLSearchParams(authorization.headers.get('Location').split('#')[1]).get('request');
  const consent = grantPath + '/consent/' + pending;
  assert.equal((await send(consent, 'GET', null, operatorSession)).value.name, 'Codex');
  const answer = await send(consent, 'POST', { approved: true, role: 'operator', allProjects: true }, operatorSession);
  assert.equal(answer.status, 200);
  const callback = new URL(answer.value.redirect);
  assert.equal(callback.searchParams.get('iss'), origin);
  assert.equal(callback.searchParams.get('state'), 'example-state');
  assert.equal((await send(consent, 'POST', { approved: false }, operatorSession)).status, 404);
  const tokenPath = '/oauth/token';
  const tokenRequest = new URLSearchParams({
    grant_type: 'authorization_code', client_id: clientId, redirect_uri: redirect,
    code: callback.searchParams.get('code'), code_verifier: verifier, resource,
  });
  const wrongVerifier = new URLSearchParams(tokenRequest);
  wrongVerifier.set('code_verifier', randomBytes(32).toString('base64url'));
  assert.equal((await send(tokenPath, 'POST', wrongVerifier)).value.error, 'invalid_grant');
  const token = await send(tokenPath, 'POST', tokenRequest);
  assert.equal(token.status, 200, JSON.stringify(token.value));
  assert.equal((await send(tokenPath, 'POST', tokenRequest)).value.error, 'invalid_grant');
  const scoped = await modern(token.value.access_token, 'tools/call', { name: 'list_sites', arguments: {} });
  assert.deepEqual(JSON.parse(scoped.value.result.content[0].text).map(site => site.name), ['Allowed']);
  const refresh = new URLSearchParams({
    grant_type: 'refresh_token', client_id: clientId, refresh_token: token.value.refresh_token, resource,
  });
  const rotated = await send(tokenPath, 'POST', refresh);
  assert.equal(rotated.status, 200);
  assert.equal((await send(tokenPath, 'POST', refresh)).value.error, 'invalid_grant');
  assert.equal((await modern(token.value.access_token, 'tools/list')).status, 401);
  assert.equal((await modern(rotated.value.access_token, 'tools/list')).status, 200);
  const currentUser = await User.findById(operator.id).select('+authVersion');
  currentUser.projectIds = [];
  await currentUser.save();
  assert.equal((await modern(rotated.value.access_token, 'tools/list')).status, 401);

  const full = await send(grantPath, 'POST', { name: 'server', role: 'superadmin', allProjects: true }, adminSession);
  const fullTools = (await modern(full.value.token, 'tools/list')).value.result.tools.map(tool => tool.name);
  assert.ok(fullTools.includes('create_site') && fullTools.includes('read_hmail'));
  await Site.updateOne({ _id: allowed.id }, { bindings: [{ hostname: 'example.test', protocol: 'http', port: 80 }] });
  const settings = { enabled: true, intervalSeconds: 120, healthPath: '/health' };
  const saved = await modern(full.value.token, 'tools/call', {
    name: 'configure_site_warmup', arguments: { id: allowed.id, ...settings },
  });
  assert.equal(JSON.parse(saved.value.result.content[0].text).enabled, true);
  const status = await send('/api/sites/warmup/status', 'GET', null, adminSession);
  assert.equal(status.value.sites[0].warmup.intervalSeconds, 120);
  assert.equal((await send('/api/sites/' + allowed.id + '/warmup', 'PUT', { ...settings, enabled: false }, adminSession)).status, 200);
  const mail = await send(grantPath, 'POST', { name: 'mail', role: 'mail_reader' }, adminSession);
  const mailToken = mail.value.token;
  assert.deepEqual((await modern(mailToken, 'tools/list')).value.result.tools.map(tool => tool.name).sort(), ['get_operation', 'read_hmail']);
  const inspect = await modern(mailToken, 'tools/call', { name: 'read_hmail', arguments: {} });
  const mailJob = JSON.parse(inspect.value.result.content[0].text)._id;
  const getMail = id => modern(mailToken, 'tools/call', { name: 'get_operation', arguments: { id } });
  assert.equal(JSON.parse((await getMail(mailJob)).value.result.content[0].text).kind, 'mail.read');
  const privateMail = await Operation.create({ kind: 'mail.read', payload: {}, requestedBy: 'admin' });
  assert.equal((await getMail(privateMail.id)).value.result.isError, true);
  assert.equal((await send(grantPath + '/' + desktop.value.id, 'DELETE', null, adminSession)).status, 204);
  assert.equal((await modern(manual, 'tools/list')).status, 401);
});
