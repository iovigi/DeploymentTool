const http = require('node:http');
const https = require('node:https');
const { setTimeout: sleep } = require('node:timers/promises');
const { isProtected, csv } = require('./site-paths');

function bindingFor(site) {
  const valid = b => /^[a-z0-9][a-z0-9.-]*$/i.test(b.hostname || '') &&
    Number.isInteger(b.port) && b.port > 0 && b.port <= 65535;
  return ['https', 'http'].map(protocol =>
    site.bindings.find(b => b.protocol === protocol && valid(b))).find(Boolean);
}

function probe({ protocol, hostname, port }, path) {
  const secure = protocol === 'https';
  const client = secure ? https : http;
  return new Promise(resolve => {
    const request = client.get({
      hostname: '127.0.0.1', port, path, agent: false,
      headers: { Host: hostname + (port === (secure ? 443 : 80) ? '' : ':' + port) },
      ...(secure && { servername: hostname }),
      signal: AbortSignal.timeout(8000),
    }, response => {
      const status = response.statusCode;
      response.destroy(); // Only headers are needed. Never follow redirects or buffer bodies.
      resolve({ status, ok: status >= 200 && status < (path === '/' ? 400 : 300) });
    });
    request.on('error', error => resolve({ ok: false, error: error.code || error.name }));
  });
}

async function check(site, get = probe) {
  const binding = bindingFor(site);
  if (!binding || isProtected(site.name, site.appPoolName || '') ||
      (!site.managed && !csv('IIS_LEGACY_SITES').includes(site.name.toLowerCase())) ||
      !(binding.port === (binding.protocol === 'https' ? 443 : 80) ||
        csv('WARMUP_PORTS').includes(String(binding.port)))) {
    return { error: 'Check hostname, enrollment, protected sites and allowed ports' };
  }
  const warm = await get(binding, '/');
  const health = site.warmup.healthPath ? await get(binding, site.warmup.healthPath) : null;
  return { ok: (health || warm).ok, warm, health, hostname: binding.hostname };
}

async function tick(db) {
  const sites = db.collection('sites');
  const now = new Date();
  // Atomically lease a due site. A stopped process leaves at most a minute of delay.
  const site = await sites.findOneAndUpdate({
    'warmup.enabled': true, 'warmup.nextAt': { $lte: now },
    provisioning: { $ne: true }, 'iisImport.readOnly': { $ne: true },
  }, { $set: { 'warmup.nextAt': new Date(+now + 60000) } }, {
    sort: { 'warmup.nextAt': 1 },
    projection: { name: 1, appPoolName: 1, managed: 1, bindings: 1, warmup: 1 },
  });
  if (!site) return false;
  const result = await check(site);
  const checkedAt = new Date();
  const previous = site.warmup.result;
  if (result.ok === false) result.downSince = previous?.downSince || checkedAt;
  await sites.updateOne({ _id: site._id, 'warmup.revision': site.warmup.revision }, {
    $set: {
      'warmup.result': { ...result, checkedAt },
      'warmup.nextAt': new Date(+checkedAt + site.warmup.intervalSeconds * 1000),
    },
  });
  return true;
}

async function main() {
  require('dotenv/config');
  const { MongoClient } = require('mongodb');
  const client = new MongoClient(process.env.MONGODB_URI || 'mongodb://localhost:27017/deployment-tool',
    { maxPoolSize: 2, serverSelectionTimeoutMS: 5000 });
  await client.connect();
  const db = client.db();
  let nextBeat = 0;
  for (;;) {
    if (Date.now() >= nextBeat) {
      await db.collection('warmupWorkers').updateOne({ _id: 'local' },
        { $set: { heartbeat: new Date(), rssBytes: process.memoryUsage.rss() } }, { upsert: true });
      nextBeat = Date.now() + 15000;
    }
    if (!await tick(db)) await sleep(5000);
  }
}

if (require.main === module) main().catch(error => {
  console.error('Warm-up worker stopped', error.name, error.code);
  process.exit(1);
});

module.exports = { bindingFor, probe, check, tick };
