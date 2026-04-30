const { EventEmitter } = require('events');
const Site = require('../models/Site');
const Deployment = require('../models/Deployment');
const gitService = require('../services/git.service');
const scriptService = require('../services/script.service');
const iisService = require('../services/iis.service');

// In-memory emitter per deploymentId for SSE streaming
const deploymentEmitters = new Map();

function getEmitter(id) {
  if (!deploymentEmitters.has(id)) {
    const em = new EventEmitter();
    em.setMaxListeners(20);
    deploymentEmitters.set(id, em);
    setTimeout(() => deploymentEmitters.delete(id), 10 * 60 * 1000);
  }
  return deploymentEmitters.get(id);
}

async function list(req, res) {
  const filter = {};
  if (req.query.siteId) filter.site = req.query.siteId;
  const deployments = await Deployment.find(filter).sort({ createdAt: -1 }).limit(100);
  res.json(deployments);
}

async function getOne(req, res) {
  const d = await Deployment.findById(req.params.id);
  if (!d) return res.status(404).json({ error: 'Deployment not found' });
  res.json(d);
}

async function create(req, res) {
  const { siteId, gitRef } = req.body;
  if (!siteId || !gitRef) return res.status(400).json({ error: 'siteId and gitRef required' });

  const site = await Site.findById(siteId);
  if (!site) return res.status(404).json({ error: 'Site not found' });
  if (!site.gitRepo) return res.status(400).json({ error: 'Site has no git repo configured' });

  const deployment = await Deployment.create({
    site: site._id,
    siteName: site.name,
    gitRef,
    status: 'pending',
    deployedBy: req.user._id,
    deployedByUsername: req.user.username,
    startedAt: new Date(),
  });

  // Run deployment asynchronously
  runDeployment(deployment, site).catch(() => {});

  res.status(202).json(deployment);
}

async function stream(req, res) {
  const deployment = await Deployment.findById(req.params.id);
  if (!deployment) return res.status(404).json({ error: 'Deployment not found' });

  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders();

  // Send existing logs
  for (const log of deployment.logs) {
    res.write(`data: ${JSON.stringify({ log })}\n\n`);
  }

  if (deployment.status === 'success' || deployment.status === 'failed') {
    res.write(`data: ${JSON.stringify({ status: deployment.status, done: true })}\n\n`);
    return res.end();
  }

  const em = getEmitter(req.params.id);

  const onLog = (log) => res.write(`data: ${JSON.stringify({ log })}\n\n`);
  const onDone = ({ status }) => {
    res.write(`data: ${JSON.stringify({ status, done: true })}\n\n`);
    res.end();
  };

  em.on('log', onLog);
  em.once('done', onDone);

  req.on('close', () => {
    em.off('log', onLog);
    em.off('done', onDone);
  });
}

async function runDeployment(deployment, site) {
  const em = getEmitter(deployment._id.toString());

  function log(msg) {
    const line = `[${new Date().toISOString()}] ${msg}`;
    deployment.logs.push(line);
    em.emit('log', line);
  }

  async function saveStatus(status) {
    deployment.status = status;
    deployment.finishedAt = new Date();
    await deployment.save();
    em.emit('done', { status });
  }

  try {
    deployment.status = 'running';
    await deployment.save();

    log(`Starting deployment of '${site.name}' @ ${deployment.gitRef}`);

    // Pre-deploy script
    if (site.preDeployScript) {
      log('--- Running pre-deploy script ---');
      await runScriptAndLog(site.preDeployScript, 'powershell', log);
    }

    // Git fetch + checkout
    log('--- Git: fetching and checking out ---');
    await gitService.cloneOrFetch(site.gitRepo, site.physicalPath, log);
    const commit = await gitService.checkout(site.physicalPath, deployment.gitRef, log);
    deployment.resolvedCommit = commit || '';

    // Post-deploy script
    if (site.postDeployScript) {
      log('--- Running post-deploy script ---');
      await runScriptAndLog(site.postDeployScript, 'powershell', log);
    }

    // Restart app pool
    if (site.appPoolName) {
      log(`--- Restarting app pool: ${site.appPoolName} ---`);
      try {
        await iisService.restartAppPool(site.appPoolName);
        log('App pool restarted.');
      } catch (err) {
        log(`Warning: could not restart app pool: ${err.message}`);
      }
    }

    site.lastDeployedAt = new Date();
    site.lastDeployedRef = deployment.gitRef;
    await site.save();

    log('--- Deployment successful ---');
    await saveStatus('success');
  } catch (err) {
    log(`ERROR: ${err.message}`);
    await saveStatus('failed');
  }
}

function runScriptAndLog(content, type, log) {
  return new Promise((resolve, reject) => {
    scriptService.runScript({
      type,
      content,
      onData: (d) => d.split('\n').filter(Boolean).forEach((l) => log(l)),
      onError: (d) => d.split('\n').filter(Boolean).forEach((l) => log(`[stderr] ${l}`)),
      onClose: (code) => {
        if (code === 0) resolve();
        else reject(new Error(`Script exited with code ${code}`));
      },
    });
  });
}

module.exports = { list, getOne, create, stream };
