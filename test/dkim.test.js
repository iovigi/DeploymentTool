const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createPublicKey, createSign, createVerify } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const dkim = require('../src/worker/dkim');

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dt-dkim-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('DKIM keys produce a TXT record whose public key verifies signatures of the private key', async t => {
  const directory = tempDir(t);
  const { file, record } = await dkim.createKey('example.com', 'dt202612', { directory, acl: false });
  assert.equal(path.basename(file), 'example.com.dt202612.pem');
  assert.equal(record.name, 'dt202612._domainkey.example.com');
  assert.equal(record.type, 'TXT');
  assert.match(record.value, /^v=DKIM1; k=rsa; p=[A-Za-z0-9+/]+=*$/);
  const pem = fs.readFileSync(file, 'utf8');
  assert.match(pem, /^-----BEGIN RSA PRIVATE KEY-----/, 'hMailServer reads PKCS#1 PEM keys');
  const publicKey = createPublicKey({ key: Buffer.from(record.value.split('p=')[1], 'base64'), format: 'der', type: 'spki' });
  assert.equal(publicKey.asymmetricKeyDetails.modulusLength, 2048);
  const signature = createSign('sha256').update('mail').sign(pem);
  assert.ok(createVerify('sha256').update('mail').verify(publicKey, signature));
  await assert.rejects(dkim.createKey('example.com', 'dt202612', { directory, acl: false }), /EEXIST/,
    'an existing selector key is never overwritten');
  assert.deepEqual(await dkim.readRecord('example.com', 'dt202612', file, directory), record);
});

test('a protected DKIM key stays readable by administrators and services (non-empty access list)', { skip: process.platform !== 'win32' }, async t => {
  const directory = tempDir(t);
  const previous = process.env.DKIM_KEY_READER;
  process.env.DKIM_KEY_READER = '';
  t.after(() => { if (previous === undefined) delete process.env.DKIM_KEY_READER; else process.env.DKIM_KEY_READER = previous; });
  const { file, record } = await dkim.createKey('example.org', 'dt1', { directory, acl: true });
  // An empty access list (inheritance removed, grants dropped) makes the key unreadable even for its creator.
  assert.deepEqual(await dkim.readRecord('example.org', 'dt1', file, directory), record);
  const acl = require('node:child_process').execFileSync(path.join(process.env.SystemRoot, 'System32', 'icacls.exe'), [file], { encoding: 'utf8' });
  assert.match(acl, /(S-1-5-32-544|Administrators):\(I\)\(F\)/);
});

test('DKIM selectors, paths and key locations are validated', () => {
  assert.equal(dkim.defaultSelector(new Date('2026-12-13T00:00:00Z')), 'dt202612');
  for (const bad of ['', 'UPPER', '-x', 'x-', 'a_b', 'a.b', 'x'.repeat(64)]) {
    assert.throws(() => dkim.checkSelector(bad), undefined, bad);
  }
  assert.throws(() => dkim.keyPath('../evil', 'dt1', 'C:\\Keys'));
  assert.equal(dkim.keyPath('example.com', 'dt1', 'C:\\Keys'), 'C:\\Keys\\example.com.dt1.pem');
  assert.ok(dkim.insideDirectory('C:\\Keys\\example.com.dt1.pem', 'C:\\Keys'));
  assert.ok(!dkim.insideDirectory('C:\\Keys-other\\x.pem', 'C:\\Keys'));
  assert.ok(!dkim.insideDirectory('C:\\Keys\\..\\x.pem', 'C:\\Keys'));
  assert.equal(dkim.validAccount('NT SERVICE\\hMailServer'), 'NT SERVICE\\hMailServer');
  assert.equal(dkim.validAccount('LocalSystem'), null);
  assert.equal(dkim.validAccount('evil:(F) /grant x'), null);
});

test('enabling DKIM reuses the managed key, creates one when missing and rotates only to a new selector', async t => {
  const directory = tempDir(t);
  const previous = process.env.DKIM_KEY_DIR;
  process.env.DKIM_KEY_DIR = directory;
  process.env.HMAILSERVER_ADMIN_PASSWORD = process.env.HMAILSERVER_ADMIN_PASSWORD || 'test-only';
  t.after(() => { if (previous === undefined) delete process.env.DKIM_KEY_DIR; else process.env.DKIM_KEY_DIR = previous; });
  const { mail } = require('../src/worker/network');

  // A fake hMailServer domain that stores what the worker configures.
  const state = { enabled: false, selector: '', keyFile: '' };
  const calls = [];
  const run = async request => {
    calls.push(request.action);
    if (request.action === 'read') return { domain: 'example.com', dkim: { ...state }, accounts: [], aliases: [] };
    if (request.action === 'dkim') {
      if (request.enabled) Object.assign(state, { selector: request.selector, keyFile: request.keyFile });
      state.enabled = request.enabled;
      return { domain: 'example.com', dkim: { ...state } };
    }
    throw new Error('unexpected ' + request.action);
  };

  const first = await mail('dkim', { domain: 'example.com', enabled: true, rotate: false }, { run });
  assert.equal(first.created, true);
  assert.equal(first.dkim.enabled, true);
  assert.equal(first.dkim.managed, true);
  assert.match(first.dkim.dns.name, /^dt\d{6}\._domainkey\.example\.com$/);
  assert.ok(state.keyFile.startsWith(directory));

  const again = await mail('dkim', { domain: 'example.com', enabled: true, rotate: false }, { run });
  assert.equal(again.created, false, 'enabling again keeps the published key');
  assert.deepEqual(again.dkim.dns, first.dkim.dns);

  await assert.rejects(mail('dkim', { domain: 'example.com', enabled: true, rotate: true, selector: state.selector }, { run }),
    /new selector/);
  const rotated = await mail('dkim', { domain: 'example.com', enabled: true, rotate: true, selector: 'dt-rotated' }, { run });
  assert.equal(rotated.created, true);
  assert.equal(rotated.dkim.dns.name, 'dt-rotated._domainkey.example.com');
  assert.notEqual(rotated.dkim.dns.value, first.dkim.dns.value);
  assert.ok(fs.existsSync(path.join(directory, `example.com.${first.dkim.selector}.pem`)),
    'the previous key stays on disk until its DNS record is retired');

  const read = await mail('read', { domain: 'example.com', offset: 0 }, { run });
  assert.equal(read.dkim.selector, 'dt-rotated');
  assert.equal(read.dkim.keyFile, undefined, 'the server-side key path is not returned');
  assert.ok(read.dkim.dns.value.startsWith('v=DKIM1;'));

  const disabled = await mail('dkim', { domain: 'example.com', enabled: false, rotate: false }, { run });
  assert.equal(disabled.dkim.enabled, false);
  assert.ok(calls.includes('dkim'));

  // A key configured outside the DKIM folder is never read or advertised.
  Object.assign(state, { enabled: true, selector: 'foreign', keyFile: 'C:\\Elsewhere\\key.pem' });
  const foreign = await mail('read', { domain: 'example.com', offset: 0 }, { run });
  assert.equal(foreign.dkim.managed, false);
  assert.equal(foreign.dkim.dns, undefined);
});
