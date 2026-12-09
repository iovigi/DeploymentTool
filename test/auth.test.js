const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createHash, randomBytes } = require('node:crypto');
const jwt = require('jsonwebtoken');
const bcrypt = require('bcryptjs');
const mongoose = require('mongoose');
const User = require('../src/models/User');
const Session = require('../src/models/AuthSession');
const app = require('../src/app');
const { isNewPassword } = require('../src/services/auth.service');

test('password policy prevents bcrypt truncation and requires 14 characters', () => {
  assert.equal(isNewPassword('thirteen-char'), false);
  assert.equal(isNewPassword('fourteen-char!'), true);
  assert.equal(isNewPassword('😀'.repeat(18)), true);
  assert.equal(isNewPassword('😀'.repeat(19)), false);
  assert.equal(isNewPassword('long-enough\0for-null'), false);
});

test('browser sessions, API tokens, CSRF protection and throttling', { skip: !process.env.DT_TEST_MONGO_URI }, async t => {
  process.env.JWT_SECRET = randomBytes(32).toString('hex');
  delete process.env.AUTH_ALLOW_INSECURE_LOOPBACK;
  process.env.PUBLIC_ORIGIN = 'https://deploy.example.test';
  await mongoose.connect(process.env.DT_TEST_MONGO_URI, { dbName: 'dt_auth_' + randomBytes(8).toString('hex') });
  t.after(async () => {
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  });
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = 'http://127.0.0.1:' + server.address().port;
  const path = '/api/auth';
  const browserHeaders = { Origin: process.env.PUBLIC_ORIGIN, 'X-DeploymentTool-Request': '1' };
  const password = 'auth fixture password';

  // Existing account documents may predate authentication versioning.
  const { insertedId } = await User.collection.insertOne({
    username: 'admin', role: 'superadmin', active: true, password: await bcrypt.hash(password, 12), __v: 0,
  });
  const operator = await User.create({ username: 'operator', password, role: 'operator' });

  async function request(url, method = 'GET', body, headers = {}) {
    const response = await fetch(base + url, { method, headers: { 'Content-Type': 'application/json', ...headers },
      ...(body !== undefined && { body: JSON.stringify(body) }),
    });
    return { code: response.status, headers: response.headers, data: await response.json().catch(() => ({})) };
  }
  function credentials(username = 'admin', value = password) { return { username, password: value }; }
  const bearer = token => ({ Authorization: 'Bearer ' + token });
  const visit = (username = 'admin', value = password) => request(path + '/session', 'POST', credentials(username, value), browserHeaders);

  assert.equal((await request(path + '/session', 'POST', credentials())).code, 403);
  assert.equal((await request(path + '/session', 'POST', credentials(), { ...browserHeaders, Origin: 'https://other.example.test' })).code, 403);
  assert.equal((await request(path + '/session', 'POST', credentials(), { ...browserHeaders, 'Sec-Fetch-Site': 'cross-site' })).code, 403);
  const browser = await visit();
  assert.equal(browser.code, 200);
  assert.equal(browser.data.token, undefined);
  assert.equal(browser.data.user.authVersion, undefined);
  const cookie = browser.headers.get('Set-Cookie');
  assert.match(cookie, /^__Host-dt_session=[\w-]{43};/);
  for (const attribute of ['HttpOnly', 'Secure', 'Path=/', 'SameSite=Strict']) assert.ok(cookie.includes(attribute));
  const sessionCookie = cookie.split(';')[0];
  const sessionToken = sessionCookie.split('=')[1];
  const sessionDigest = createHash('sha256').update(sessionToken).digest('hex');
  assert.equal(await Session.countDocuments({ _id: sessionToken }), 0);
  assert.equal((await Session.findById(sessionDigest)).userId.toString(), insertedId.toString());
  assert.equal((await request(path + '/me', 'GET', undefined, { Cookie: sessionCookie })).code, 200);
  assert.equal((await request('/mcp', 'POST', {}, { Cookie: sessionCookie, ...browserHeaders })).code, 401);
  assert.equal((await request('/api/management/iis/restart', 'POST', { confirm: true }, { Cookie: sessionCookie })).code, 403);
  assert.equal((await request('/api/management/iis/restart', 'POST', { confirm: true }, { Cookie: sessionCookie, ...browserHeaders })).code, 202);
  assert.equal((await request(path + '/session', 'DELETE', undefined, { Cookie: sessionCookie })).code, 403);
  assert.equal((await request(path + '/session', 'DELETE', undefined, { Cookie: sessionCookie, ...browserHeaders })).code, 204);
  assert.equal((await request(path + '/me', 'GET', undefined, { Cookie: sessionCookie })).code, 401);

  const earlierToken = jwt.sign({ id: insertedId.toString() }, process.env.JWT_SECRET, { expiresIn: '1h' });
  assert.equal((await request(path + '/me', 'GET', undefined, bearer(earlierToken))).code, 401);
  const { data: { token } } = await request(path + '/login', 'POST', credentials());
  assert.equal((await request(path + '/me', 'GET', undefined, bearer(token))).code, 200);
  const current = (await visit()).headers.get('Set-Cookie').split(';')[0];
  const changeHeaders = { Cookie: current, ...browserHeaders };
  assert.equal((await request(path + '/change-password', 'PUT', { currentPassword: password, newPassword: 'short' }, changeHeaders)).code, 400);
  const change = { currentPassword: password, newPassword: 'new unique fixture password' };
  assert.equal((await request(path + '/change-password', 'PUT', change, changeHeaders)).code, 200);
  assert.equal((await request(path + '/me', 'GET', undefined, bearer(token))).code, 401);
  assert.equal((await request(path + '/me', 'GET', undefined, { Cookie: current })).code, 401);
  assert.equal((await visit('admin', change.newPassword)).code, 200);
  const nextAdmin = (await request(path + '/login', 'POST', credentials('admin', change.newPassword))).data.token;
  const oldOperator = (await request(path + '/login', 'POST', credentials('operator'))).data.token;
  const endpoint = '/api/users/' + operator.id;
  assert.equal((await request(endpoint, 'PUT', { password: 'too short' }, bearer(nextAdmin))).code, 400);
  assert.equal((await request(endpoint, 'PUT', { active: false }, bearer(nextAdmin))).code, 200);
  assert.equal((await request(endpoint, 'PUT', { active: true }, bearer(nextAdmin))).code, 200);
  assert.equal((await request(path + '/me', 'GET', undefined, bearer(oldOperator))).code, 401);

  for (let i = 0; i < 5; i++) {
    const denied = await request(path + '/login', 'POST', credentials('invalid', 'incorrect'));
    assert.equal(denied.code, 401);
    assert.equal(denied.data.error, 'Invalid username or password');
  }
  const blocked = await request(path + '/login', 'POST', credentials('invalid', 'incorrect'), { 'X-Forwarded-For': '203.0.113.50' });
  assert.equal(blocked.code, 429);
  assert.ok(Number(blocked.headers.get('Retry-After')) > 0);
  const html = await request('/');
  assert.match(html.headers.get('Content-Security-Policy'), /script-src 'self'/);
  assert.doesNotMatch(html.headers.get('Content-Security-Policy'), /unsafe-inline/);
});
