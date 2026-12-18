const { test } = require('node:test');
const assert = require('node:assert/strict');
const admin = require('../src/services/server-admin.service');
const { schemas } = require('../src/services/management.service');

const policy = admin.policySchema.parse({
  version: 1,
  grants: ['iis.read', 'iis.write', 'file.read', 'file.write', 'service.read', 'service.control', 'php.read', 'php.write'],
  sites: { exclude: ['secret-*'] },
  files: { maxWriteBytes: 2048, denyWrite: ['uploads/**'], denyRead: ['wp-config.php'] },
  services: { read: ['*'], control: ['hMailServer', 'MySQL80'] },
});
const site = { name: 'blog.example.org', appPoolName: 'blog', physicalPath: 'C:\\Sites\\blog' };
const parse = value => admin.payload.parse(value);
const siteId = 'a'.repeat(24);

test('policy defaults and unknown grants', () => {
  assert.deepEqual(policy.sites.include, ['*']);
  assert.equal(policy.php.iniFile, 'C:\\PHP\\php.ini');
  assert.equal(admin.policySchema.safeParse({ version: 1, grants: ['root'] }).success, false);
  assert.equal(admin.policySchema.safeParse({ version: 1, grants: [], extra: true }).success, false);
});

test('server.admin is a worker job kind with the same schema', () => {
  assert.equal(schemas['server.admin'], admin.payload);
});

test('relative paths stay inside the site', () => {
  for (const path of ['../x', 'a/../../b', 'C:/Windows/win.ini', 'file.txt:stream', 'con', 'aux.txt', 'dir./x', 'a\\..\\b']) {
    assert.equal(admin.payload.safeParse({ action: 'file.read', siteId, params: { path } }).success, false, path);
  }
  assert.equal(parse({ action: 'file.read', siteId, params: { path: '\\public\\index.php' } }).params.path, 'public/index.php');
});

test('policy grants, site scope and protected sites', () => {
  const read = parse({ action: 'iis.site.get', siteId, params: {} });
  assert.equal(admin.authorize(policy, read, site).write, false);
  assert.throws(() => admin.authorize(policy, read, { ...site, name: 'secret-app' }), /does not cover/);
  const write = parse({ action: 'iis.pool.set', siteId, params: { settings: { maxProcesses: 2 } } });
  assert.throws(() => admin.authorize(policy, write, site, { isProtected: () => true }), /protected/);
  assert.throws(() => admin.authorize(policy, write, { ...site, iisImport: { readOnly: true } }), /inventory only/);
  const control = parse({ action: 'iis.control', siteId, params: { target: 'pool', operation: 'recycle' } });
  assert.throws(() => admin.authorize(policy, control, site), /does not grant iis.control/);
});

test('application pool identity is never a setting', () => {
  assert.equal(admin.payload.safeParse({ action: 'iis.pool.set', siteId, params: { settings: { identityType: 'LocalSystem' } } }).success, false);
  assert.equal(admin.payload.safeParse({ action: 'iis.pool.set', siteId, params: { settings: {} } }).success, false);
});

test('file writes: executables, .git, policy denies and size', () => {
  const write = path => parse({ action: 'file.write', siteId, params: { path, content: 'x' } });
  for (const path of ['tool.exe', 'bin/x.dll', 'run.PS1', 'deploy.cmd', '.git/config', 'sub/.git/hooks/pre-commit', 'uploads/a.txt']) {
    assert.throws(() => admin.authorize(policy, write(path), site), /does not allow writing/, path);
  }
  assert.equal(admin.authorize(policy, write('web.config'), site).write, true);
  assert.equal(admin.authorize(policy, write('public/.htaccess'), site).write, true);
  const big = parse({ action: 'file.write', siteId, params: { path: 'a.txt', content: 'x'.repeat(3000) } });
  assert.throws(() => admin.authorize(policy, big, site), /policy limit/);
});

test('file reads refuse secrets', () => {
  const read = path => parse({ action: 'file.read', siteId, params: { path } });
  for (const path of ['.env', 'config/.env.production', 'certs/site.pfx', 'wp-config.php', '.git/config']) {
    assert.throws(() => admin.authorize(policy, read(path), site), /does not allow reading/, path);
  }
  assert.equal(admin.authorize(policy, read('index.php'), site).write, false);
});

test('service control: allowlist, hard-denied services and confirmation', () => {
  const control = (name, operation = 'restart') => parse({ action: 'service.control', params: { name, operation, confirm: true } });
  assert.equal(admin.authorize(policy, control('MySQL80'), null).write, true);
  assert.throws(() => admin.authorize(policy, control('Spooler'), null), /does not allow controlling/);
  const wide = { ...policy, services: { read: ['*'], control: ['W3SVC', 'DeploymentToolWorker', 'MongoDB'] } };
  for (const name of ['W3SVC', 'DeploymentToolWorker', 'MongoDB']) {
    assert.throws(() => admin.authorize(wide, control(name), null), /never managed/, name);
  }
  assert.equal(admin.payload.safeParse({ action: 'service.control', params: { name: 'MySQL80', operation: 'stop' } }).success, false);
  assert.equal(admin.payload.safeParse({ action: 'service.control', params: { name: 'MySQL80', operation: 'start' } }).success, true);
});

test('PHP directives are allowlisted and values cannot inject lines', () => {
  const site = directives => admin.payload.safeParse({ action: 'php.site.set', siteId, params: { directives } }).success;
  assert.equal(site({ memory_limit: '512M', 'date.timezone': 'Europe/Sofia', error_reporting: 'E_ALL & ~E_DEPRECATED' }), true);
  assert.equal(site({ auto_prepend_file: 'x.php' }), false);
  assert.equal(site({ 'opcache.memory_consumption': '512' }), false); // PHP_INI_SYSTEM: global only
  assert.equal(site({ memory_limit: '1G\nauto_prepend_file=x' }), false);
  const global = directives => admin.payload.safeParse({ action: 'php.global.set', params: { directives, confirm: true } }).success;
  assert.equal(global({ 'opcache.memory_consumption': '512', 'opcache.jit': 'tracing' }), true);
  for (const name of ['disable_functions', 'open_basedir', 'extension_dir', 'allow_url_include', 'zend_extension']) {
    assert.equal(global({ [name]: 'x' }), false, name);
  }
  assert.equal(admin.payload.safeParse({ action: 'php.global.set', params: { directives: { memory_limit: '1G' } } }).success, false);
});

test('disruptive IIS operations need confirmation', () => {
  const ok = params => admin.payload.safeParse({ action: 'iis.control', siteId, params }).success;
  assert.equal(ok({ target: 'pool', operation: 'recycle' }), true);
  assert.equal(ok({ target: 'site', operation: 'recycle' }), false);
  assert.equal(ok({ target: 'site', operation: 'stop' }), false);
  assert.equal(ok({ target: 'site', operation: 'stop', confirm: true }), true);
});

test('roles: project admins read their sites; changes and server-wide reads need a super administrator', () => {
  const projectAdmin = { role: 'admin' };
  admin.requireRole(parse({ action: 'php.get', siteId, params: {} }), projectAdmin);
  admin.requireRole(parse({ action: 'diag.processes', siteId, params: {} }), projectAdmin);
  assert.throws(() => admin.requireRole(parse({ action: 'diag.processes', params: {} }), projectAdmin), /Super administrator/);
  assert.throws(() => admin.requireRole(parse({ action: 'file.write', siteId, params: { path: 'a', content: '' } }), projectAdmin), /Super administrator/);
  assert.throws(() => admin.requireRole(parse({ action: 'php.get', siteId, params: {} }), { role: 'operator' }), /Super administrator/);
  admin.requireRole(parse({ action: 'service.control', params: { name: 'MySQL80', operation: 'start' } }), { role: 'superadmin' });
});
