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
const { runOperation, deploy } = require('./jobs');
const { invoke, checkHttp, configuredProbe } = require('./windows');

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
  let saved = Promise.resolve();
  const log = message => {
    const line = `[${new Date().toISOString()}] ${message}`;
    saved = saved.then(() => Deployment.updateOne({ _id: deployment._id }, { $push: { logs: line } }))
      .catch(logError);
  };
  let update;
  try {
    update = { status: 'success', resolvedCommit: await deploy(deployment, log) };
  } catch (error) {
    update = { status: 'failed' };
    log('ERROR: ' + publicError(error));
  }
  await saved;
  await Deployment.updateOne({ _id: deployment._id }, { ...update, finishedAt: new Date() });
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
  await Promise.all([Operation.init(), Deployment.init(), Site.init(), VaultEntry.init()]);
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
    if (!monitoring) monitoring = snapshot().catch(logError).finally(() => { monitoring = null; });
  };
  sample();
  const timer = setInterval(sample, 30000);
  console.log('DeploymentTool worker ready');
  try {
    while (!stopping) {
      const worked = await processOperation();
      if (stopping) break;
      const deployed = await processDeployment();
      if (!worked && !deployed) await delay(1000);
    }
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
