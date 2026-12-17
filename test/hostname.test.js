const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const mongoose = require('mongoose');

process.env.VAULT_KEY = process.env.VAULT_KEY || randomBytes(32).toString('hex');
process.env.JWT_SECRET = process.env.JWT_SECRET || randomBytes(32).toString('hex');

const app = require('../src/app');
const User = require('../src/models/User');
const Site = require('../src/models/Site');
const SiteHostname = require('../src/models/SiteHostname');
const Operation = require('../src/models/Operation');
const { normalizeHostname, classify, policyInput } = require('../src/services/hostname.service');

const policy = policyInput.parse({ enabled: true, platformDomain: 'ez-waiter.eu', originAddress: '203.0.113.10', reservedLabels: ['billing'] });

test('tenant hostnames are normalized and classified strictly', () => {
  assert.equal(normalizeHostname(' Пица.BG. '), 'xn--80apu3a.bg');
  for (const bad of ['1.2.3.4', 'localhost', '*.ez-waiter.eu', 'a..b.com', '-a.com', 'a.com:443', 'http://a.com', 'a.b_c.com']) {
    assert.throws(() => normalizeHostname(bad), /Invalid hostname/, bad);
  }
  assert.equal(classify('pizza.ez-waiter.eu', policy), 'subdomain');
  assert.equal(classify('restaurant.bg', policy), 'custom');
  assert.equal(classify('www.restaurant.bg', policy), 'custom');
  assert.throws(() => classify('ez-waiter.eu', policy), /platform hostnames/);
  assert.throws(() => classify('www.ez-waiter.eu', policy), /platform hostnames/);
  assert.throws(() => classify('a.b.ez-waiter.eu', policy), /single label/);
  assert.throws(() => classify('connect.ez-waiter.eu', policy), /reserved/);
  assert.throws(() => classify('billing.ez-waiter.eu', policy), /reserved/);
  assert.throws(() => classify('x.com', { ...policy, allowCustomDomains: false }), /disabled/);
  assert.equal(policyInput.safeParse({ enabled: true }).success, false);
});

test('tenant hostname API: policy, ownership instructions, scope and queued jobs', { skip: !process.env.DT_TEST_MONGO_URI }, async t => {
  await mongoose.connect(process.env.DT_TEST_MONGO_URI, { dbName: 'dt_hostnames_' + randomBytes(8).toString('hex') });
  t.after(async () => { await mongoose.connection.dropDatabase(); await mongoose.disconnect(); });
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = 'http://127.0.0.1:' + server.address().port;

  const site = await Site.create({ name: 'ez-waiter.eu', physicalPath: 'C:\\Sites\\ez', appPoolName: 'ez-waiter.eu', managed: true });
  const other = await Site.create({ name: 'other', physicalPath: 'C:\\Sites\\other', managed: true });
  const password = 'local-fixture-password';
  await User.create([
    { username: 'root', role: 'superadmin', password },
    { username: 'owner', role: 'admin', projectIds: [site._id], password },
    { username: 'ops', role: 'operator', projectIds: [site._id], password },
    { username: 'stranger', role: 'admin', projectIds: [other._id], password },
  ]);
  async function call(path, { token, method = 'GET', body } = {}) {
    const response = await fetch(base + path, {
      method, body: body && JSON.stringify(body),
      headers: { ...(body && { 'Content-Type': 'application/json' }), ...(token && { Authorization: 'Bearer ' + token }) },
    });
    return { status: response.status, data: await response.json().catch(() => null) };
  }
  const login = async username => (await call('/api/auth/login', { method: 'POST', body: { username, password } })).data.token;
  const [root, owner, ops, stranger] = await Promise.all(['root', 'owner', 'ops', 'stranger'].map(login));
  const hostnames = `/api/sites/${site.id}/hostnames`;

  assert.equal((await call(hostnames, { token: owner, method: 'POST', body: { hostname: 'restaurant.bg' } })).status, 409, 'disabled by default');
  assert.equal((await call(`/api/sites/${site.id}/hostname-policy`, { token: owner, method: 'PUT', body: { enabled: true } })).status, 403);
  const set = await call(`/api/sites/${site.id}/hostname-policy`, {
    token: root, method: 'PUT', body: { enabled: true, platformDomain: 'EZ-Waiter.eu', originAddress: '203.0.113.10' },
  });
  assert.equal(set.status, 200);
  assert.equal(set.data.platformDomain, 'ez-waiter.eu');

  const custom = await call(hostnames, { token: owner, method: 'POST', body: { hostname: 'Restaurant.BG' } });
  assert.equal(custom.status, 201);
  assert.equal(custom.data.kind, 'custom');
  assert.equal(custom.data.status, 'pending');
  assert.equal(custom.data.token, undefined);
  assert.equal(custom.data.verification.name, '_dt-verify.restaurant.bg');
  assert.match(custom.data.verification.value, /^dt-verify=[a-f0-9]{32}$/);
  assert.deepEqual(custom.data.routing.records, [{ type: 'A', name: 'restaurant.bg', content: '203.0.113.10' }]);
  const again = await call(hostnames, { token: owner, method: 'POST', body: { hostname: 'restaurant.bg' } });
  assert.equal(again.data.verification.value, custom.data.verification.value, 'idempotent');

  const sub = await call(hostnames, { token: owner, method: 'POST', body: { hostname: 'pizza.ez-waiter.eu' } });
  assert.equal(sub.data.kind, 'subdomain');
  assert.equal(sub.data.verification, null);
  assert.equal((await call(hostnames, { token: owner, method: 'POST', body: { hostname: 'admin.ez-waiter.eu' } })).status, 409);
  assert.equal((await call(hostnames, { token: owner, method: 'POST', body: { hostname: '10.0.0.1' } })).status, 400);
  assert.equal((await call(hostnames, { token: ops, method: 'POST', body: { hostname: 'ops.bg' } })).status, 403);
  assert.equal((await call(hostnames, { token: stranger })).status, 404);
  assert.equal((await call(`/api/sites/${other.id}/hostnames`, { token: root, method: 'POST', body: { hostname: 'x.bg' } })).status, 409);

  const activation = await call(`${hostnames}/restaurant.bg/activate`, { token: owner, method: 'POST' });
  assert.equal(activation.status, 202);
  const job = await Operation.findById(activation.data._id).select('+payload').lean();
  assert.equal(job.kind, 'hostname.activate');
  assert.deepEqual(job.payload, { site: site.id, hostname: 'restaurant.bg' });
  assert.equal(String(job.site), site.id);
  await SiteHostname.updateOne({ hostname: 'restaurant.bg' }, { status: 'provisioning' });
  assert.equal((await call(`${hostnames}/restaurant.bg`, { token: owner, method: 'DELETE' })).status, 409, 'one job at a time');
  await SiteHostname.updateOne({ hostname: 'restaurant.bg' }, { status: 'active' });
  const removal = await call(`${hostnames}/restaurant.bg`, { token: owner, method: 'DELETE' });
  assert.equal(removal.status, 202);
  assert.equal(removal.data.kind, 'hostname.remove');
  assert.equal((await call(`${hostnames}/unknown.bg/activate`, { token: owner, method: 'POST' })).status, 404);

  const listed = await call(hostnames, { token: ops });
  assert.deepEqual(listed.data.map(item => item.hostname), ['pizza.ez-waiter.eu', 'restaurant.bg']);
  assert.ok(listed.data.every(item => item.token === undefined));
});
