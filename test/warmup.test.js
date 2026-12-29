const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { check, probe, tick } = require('../src/worker/warmup');
const { config, configure } = require('../src/services/warmup.service');

const site = {
  _id: 'a'.repeat(24), name: 'test', managed: true,
  bindings: [{ hostname: 'example.test', port: 80, protocol: 'http' }],
  warmup: { revision: 'v1', intervalSeconds: 30, healthPath: '/health' },
};

test('warmup configuration is scoped to admins and accepts local paths only', async () => {
  const input = { id: site._id, enabled: true, intervalSeconds: 300, healthPath: '' };
  assert.ok(config.safeParse(input).success);
  for (const healthPath of ['//host', '/../secret', 'https://host', '/a?b']) {
    assert.equal(config.safeParse({ ...input, healthPath }).success, false);
  }
  assert.equal(config.safeParse({ ...input, intervalSeconds: 0 }).success, false);
  await assert.rejects(configure(input, { role: 'operator' }), { status: 403 });
});

test('warm root before health, with health deciding availability', async () => {
  const paths = [];
  const result = await check(site, async (_, path) => {
    paths.push(path);
    return { ok: path === '/' };
  });
  assert.deepEqual(paths, ['/', '/health']);
  assert.equal(result.ok, false);
});

test('loopback GET preserves Host, rejects health redirects and does not wait for body', async t => {
  const requests = [];
  const server = http.createServer((req, res) => {
    requests.push([req.method, req.headers.host, req.url]);
    res.writeHead(302, { Location: '/elsewhere' });
    res.flushHeaders();
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const port = server.address().port;
  const binding = { ...site.bindings[0], port };
  assert.equal((await probe(binding, '/')).ok, true);
  assert.equal((await probe(binding, '/health')).ok, false);
  assert.deepEqual(requests, ['/', '/health'].map(path => ['GET', 'example.test:' + port, path]));
});

test('leased check cannot overwrite changed settings and schedules from completion', async () => {
  const start = Date.now();
  const db = { collection: () => ({
    findOneAndUpdate: async () => ({ ...site, bindings: [] }),
    updateOne: async (filter, { $set }) => {
      assert.equal(filter['warmup.revision'], 'v1');
      assert.ok(+$set['warmup.nextAt'] >= start + 30000);
      assert.ok($set['warmup.result'].error);
    },
  }) };
  assert.equal(await tick(db), true);
});

test('standalone worker records an outage, heartbeat and recovery', { skip: !process.env.DT_TEST_MONGO_URI }, async t => {
  const { MongoClient } = require('mongodb');
  const { spawn } = require('node:child_process');
  const { setTimeout: sleep } = require('node:timers/promises');
  const uri = new URL(process.env.DT_TEST_MONGO_URI);
  uri.pathname = '/dt_warmup_' + require('node:crypto').randomBytes(8).toString('hex');
  const client = await MongoClient.connect(uri.href);
  const db = client.db();
  let healthy = false;
  const server = http.createServer((req, res) => {
    res.writeHead(req.url === '/health' && !healthy ? 503 : 200).end();
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const sites = db.collection('sites');
  await sites.insertOne({ ...site, bindings: [{ ...site.bindings[0], port }],
    warmup: { ...site.warmup, enabled: true, nextAt: new Date() } });
  const worker = spawn(process.execPath, [require.resolve('../src/worker/warmup')], {
    env: { ...process.env, MONGODB_URI: uri.href, WARMUP_PORTS: String(port) },
  });
  t.after(async () => {
    worker.kill();
    server.close();
    await db.dropDatabase();
    await client.close();
  });
  async function waitFor(ok) {
    for (let attempt = 0; attempt < 100; attempt++) {
      const row = await sites.findOne({ 'warmup.result.ok': ok });
      if (row) return row.warmup.result;
      await sleep(100);
    }
    assert.fail('Timed out waiting for worker');
  }
  assert.ok((await waitFor(false)).downSince);
  const heartbeat = await db.collection('warmupWorkers').findOne({});
  assert.ok(heartbeat.rssBytes > 0);
  t.diagnostic('Startup RSS bytes ' + heartbeat.rssBytes);
  healthy = true;
  await sites.updateOne({}, { $set: { 'warmup.nextAt': new Date() } });
  assert.equal((await waitFor(true)).downSince, undefined);
});
