// The service configuration points DOTENV_CONFIG_PATH at the worker's own protected file.
// dotenv only reads that variable through `dotenv/config`, so pass it explicitly here.
require('dotenv').config(process.env.DOTENV_CONFIG_PATH ? { path: process.env.DOTENV_CONFIG_PATH } : undefined);
const mongoose = require('mongoose');
const net = require('node:net');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const Operation = require('../models/Operation');
const Deployment = require('../models/Deployment');
const Site = require('../models/Site');
const VaultEntry = require('../models/VaultEntry');
const ServerSnapshot = require('../models/ServerSnapshot');
const Pipeline = require('../models/Pipeline');
const { runOperation, deploy } = require('./jobs');
const { loadPipelines, summarize } = require('../services/pipeline.schema');
const { invoke, checkHttp, configuredProbe } = require('./windows');
const github = require('../services/github-oauth.service');

const logError = error => console.error(error.name, error.code || '');
let stopping = false;
let lock;

function localLock() {
  lock = net.createServer(socket => socket.destroy());
  return new Promise((resolve, reject) => {
    lock.once('error', reject);
    lock.listen(47439, '127.0.0.1', resolve);
  });
}

async function snapshot() {
  const [system, web] = await Promise.allSettled([invoke('monitor.ps1'), checkHttp()]);
  const data = system.status === 'fulfilled' ? system.value : { sampleErrors: ['Windows metrics unavailable'] };
  const health = web.status === 'fulfilled' ? web.value : { ok: false };
  await ServerSnapshot.replaceOne({ _id: 'local' }, {
    ...data, iis: { ...data.iis, health }, sampledAt: new Date(),
  }, { upsert: true });
}

// Publishes a read-only summary of local pipeline files so the dashboard knows which sites use them.
async function syncPipelines() {
  const { valid, invalid } = await loadPipelines();
  const syncedAt = new Date();
  const ids = [];
  for (const [key, definition] of valid) {
    ids.push(key);
    await Pipeline.replaceOne({ _id: key }, {
      site: definition.site, file: definition.file, valid: true, summary: summarize(definition), syncedAt,
    }, { upsert: true });
  }
  for (const item of invalid) {
    const key = 'invalid:' + item.file.toLowerCase();
    ids.push(key);
    await Pipeline.replaceOne({ _id: key }, { file: item.file, valid: false, error: item.error, syncedAt }, { upsert: true });
  }
  await Pipeline.deleteMany({ _id: { $nin: ids } });
}

function claim(Model, filter = {}, projection = '') {
  return Model.findOneAndUpdate({ ...filter, status: 'pending' },
    { status: 'running', startedAt: new Date() },
    { sort: { createdAt: 1, _id: 1 }, new: true }).select(projection);
}

function publicError(error) {
  if (error.name === 'ZodError') return 'Job contains invalid configuration';
  if (['MongoServerError', 'ValidationError', 'CastError', 'MongoNetworkError'].includes(error.name)) {
    return 'Database operation failed; inspect worker state before retrying';
  }
  return String(error.message || 'Worker operation failed').slice(0, 600);
}

async function processOperation() {
  const operation = await claim(Operation, {}, '+payload');
  if (!operation) return false;
  let update;
  try {
    update = { status: 'success', result: await runOperation(operation) };
  } catch (error) {
    update = { status: 'failed', error: publicError(error) };
  }
  await Operation.updateOne({ _id: operation._id }, {
    $set: { ...update, finishedAt: new Date() }, $unset: { payload: 1 },
  });
  return true;
}

async function processDeployment() {
  const deployment = await claim(Deployment, { workerQueued: true });
  if (!deployment) return false;
  // Build output can be thousands of lines: batch log writes instead of one update per line.
  let saved = Promise.resolve();
  let buffer = [];
  let timer = null;
  const flush = () => {
    timer = null;
    if (!buffer.length) return saved;
    const lines = buffer;
    buffer = [];
    saved = saved.then(() => Deployment.updateOne({ _id: deployment._id }, { $push: { logs: { $each: lines } } }))
      .catch(logError);
    return saved;
  };
  const log = message => {
    buffer.push(`[${new Date().toISOString()}] ${message}`);
    if (buffer.length >= 200) flush();
    else if (!timer) timer = setTimeout(flush, 750);
  };
  const update = fields => {
    flush();
    saved = saved.then(() => Deployment.updateOne({ _id: deployment._id }, { $set: fields })).catch(logError);
    return saved;
  };
  let result;
  try {
    result = { status: 'success', resolvedCommit: await deploy(deployment, log, update) };
  } catch (error) {
    result = { status: 'failed' };
    log('ERROR: ' + publicError(error));
  }
  clearTimeout(timer);
  await flush();
  await Deployment.updateOne({ _id: deployment._id }, { ...result, finishedAt: new Date() });
  return true;
}

async function start() {
  if (process.platform !== 'win32') throw new Error('The DeploymentTool worker requires Windows');
  if (!/^[a-z]:\\.+/i.test(process.env.IIS_SITES_ROOT || '') ||
      path.parse(path.resolve(process.env.IIS_SITES_ROOT)).root === path.resolve(process.env.IIS_SITES_ROOT) ||
      !/[^\s,]/.test(process.env.IIS_PROTECTED_SITES || '') || !/[^\s,]/.test(process.env.IIS_PROTECTED_POOLS || '')) {
    throw new Error('Configure IIS_SITES_ROOT and the protected IIS site and pool names');
  }
  configuredProbe();
  await localLock();
  await mongoose.connect(process.env.MONGODB_URI || 'mongodb://localhost:27017/deployment-tool');
  await Promise.all([Operation.init(), Deployment.init(), Site.init(), VaultEntry.init(), Pipeline.init()]);
  const finishedAt = new Date();
  await Operation.updateMany({ status: 'running' }, {
    $set: { status: 'failed', error: 'Worker stopped mid-job; inspect IIS state before retrying', finishedAt },
    $unset: { payload: 1 },
  });
  await Deployment.updateMany({ status: 'running', workerQueued: true }, {
    $set: { status: 'failed', finishedAt }, $push: { logs: 'Worker stopped mid-deployment; inspect site before retrying' },
  });

  let monitoring;
  const sample = () => {
    if (!monitoring) {
      monitoring = Promise.allSettled([snapshot(), syncPipelines(), github.renewExpiring()
        .then(failed => failed.forEach(item => console.error('GitHub token renewal failed:', item)))])
        .then(results => results.forEach(item => item.status === 'rejected' && logError(item.reason)))
        .finally(() => { monitoring = null; });
    }
  };
  sample();
  const timer = setInterval(sample, 30000);
  console.log('DeploymentTool worker ready');
  // Deployments can build for many minutes, so they run in their own lane. Quick jobs such as listing
  // pipeline commits or HTTP probes keep flowing while a build runs. Each lane stays serial.
  async function lane(work) {
    while (!stopping) {
      let worked = false;
      try { worked = await work(); } catch (error) { logError(error); await delay(5000); }
      if (!worked && !stopping) await delay(1000);
    }
  }
  try {
    await Promise.all([lane(processOperation), lane(processDeployment)]);
  } finally {
    clearInterval(timer);
    await monitoring;
    await mongoose.disconnect();
    lock.close();
  }
}

process.on('SIGINT', () => { stopping = true; });
process.on('SIGTERM', () => { stopping = true; });
start().catch(error => {
  console.error('Worker startup or queue failure:', error.name, error.code || error.message);
  process.exit(1);
});
