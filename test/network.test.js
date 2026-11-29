const { test } = require('node:test');
const assert = require('node:assert/strict');
const { parse, replace } = require('../src/services/hosts.service');
const { preview, createClient } = require('../src/services/cloudflare.service');
const { hostname, ip, checkMailDomain } = require('../src/services/network.validation');

test('hosts edits preserve original bytes, reject conflicts and use a revision', () => {
  const original = Buffer.from('\uFEFF# Café \r\n192.0.2.5 manual.example.net alias.example.net # note\r\n', 'utf8');
  const first = parse(original);
  assert.deepEqual(first.external, [
    { ip: '192.0.2.5', hostname: 'manual.example.net' }, { ip: '192.0.2.5', hostname: 'alias.example.net' },
  ]);
  const updated = replace(original, { revision: first.revision, entries: [
    { hostname: 'site.example.net', ip: '127.0.0.1' }, { hostname: 'ipv6.example.net', ip: '::1' },
  ] });
  assert.deepEqual(updated.subarray(0, original.length), original);
  assert.throws(() => replace(updated, { revision: first.revision, entries: [] }), /changed/);
  const current = parse(updated);
  assert.equal(current.managed.length, 2);
  assert.throws(() => replace(updated, { revision: current.revision, entries: [{ hostname: 'MANUAL.EXAMPLE.NET', ip: '127.0.0.1' }] }), /manual mapping/);
  assert.throws(() => replace(updated, { revision: current.revision, entries: [{ hostname: 'localhost', ip: '127.0.0.2' }] }), /system or manual/);
  assert.deepEqual(replace(updated, { revision: current.revision, entries: [] }), original);
  const bomOnly = Buffer.from('\uFEFF');
  const withSection = replace(bomOnly, { revision: parse(bomOnly).revision, entries: [{ hostname: 'dev.example.net', ip: '::1' }] });
  assert.deepEqual(replace(withSection, { revision: parse(withSection).revision, entries: [] }), bomOnly);
});

test('SMTP and IIS previews produce usable IPv4 and IPv6 records', () => {
  const mail = preview({ purpose: 'mail', domain: 'example.net', mailHost: 'mail.example.net', ip: '192.0.2.5' });
  assert.equal(mail.records[0].proxied, false);
  assert.deepEqual(mail.records.find(record => record.type === 'MX'),
    { type: 'MX', name: 'example.net', content: 'mail.example.net', priority: 10, ttl: 1 });
  assert.match(mail.records[2].content, /ip4:192\.0\.2\.5/);
  const withDkim = preview({
    purpose: 'mail', domain: 'example.net', mailHost: 'mail.example.net', ip: '2001:db8::5',
    selector: 'default', dkimPublicKey: 'a'.repeat(400),
  });
  const dkim = withDkim.records.at(-1);
  assert.equal(dkim.name, 'default._domainkey.example.net');
  assert.ok(dkim.content.split(' ').length > 1);
  assert.equal(withDkim.records[0].type, 'AAAA');
  assert.deepEqual(preview({ purpose: 'iis', domain: 'app.example.net', ip: '2001:db8::5', proxied: true }).records,
    [{ type: 'AAAA', name: 'app.example.net', content: '2001:db8::5', ttl: 1, proxied: true }]);
  assert.throws(() => preview({ purpose: 'mail', domain: 'example.net', mailHost: 'example.com', ip: '192.0.2.5' }), /within this domain/);
  assert.equal(hostname.safeParse('example.net/file').success, false);
  assert.equal(ip.safeParse('fe80::1%eth0').success, false);
});

test('mail rejects cross-domain changes and self-forward loops', () => {
  assert.throws(() => checkMailDomain({ domain: 'example.net', address: 'box@example.org' }), /belong/);
  assert.throws(() => checkMailDomain({ domain: 'example.net', address: 'box@example.net', target: 'box@example.net' }), /itself/);
  assert.doesNotThrow(() => checkMailDomain({ domain: 'example.net', address: 'box@example.net', forwardTo: 'other@example.org' }));
});

test('Cloudflare requests stay on the provider API and redact token echoes', async () => {
  const token = 'private-fixture-token-for-test';
  const client = createClient(token, async (url, init) => {
    assert.equal(new URL(url).origin, 'https://api.cloudflare.com');
    assert.equal(init.redirect, 'error');
    assert.equal(init.headers.Authorization, 'Bearer ' + token);
    return new Response(JSON.stringify({ success: false, errors: [{ message: 'invalid ' + token }] }), { status: 403 });
  });
  await assert.rejects(client('GET', '/zones'), { message: 'Cloudflare: invalid [redacted]', status: 403 });
});
