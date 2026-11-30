const Site = require('../models/Site');
const Deployment = require('../models/Deployment');
const validation = require('../services/management.service');

async function list(req, res) {
  const filter = {};
  if (req.query.siteId) filter.site = validation.siteId.parse({ id: req.query.siteId }).id;
  res.json(await Deployment.find(filter).sort({ createdAt: -1 }).limit(100));
}

async function getOne(req, res) {
  const { id } = validation.siteId.parse(req.params);
  const deployment = await Deployment.findById(id);
  if (!deployment) return res.status(404).json({ error: 'Deployment not found' });
  res.json(deployment);
}

async function enqueueDeployment({ siteId, gitRef }, user) {
  validation.siteId.parse({ id: siteId });
  validation.gitRef.parse(gitRef);
  const site = await Site.findById(siteId);
  if (!site) throw Object.assign(new Error('Site not found'), { status: 404 });
  if (site.iisImport?.readOnly) throw Object.assign(new Error('This imported site is registered for inventory only'), { status: 409 });
  if (!site.gitRepo) throw Object.assign(new Error('Site has no Git repository'), { status: 400 });
  if (site.provisioning) throw Object.assign(new Error('Site provisioning is incomplete'), { status: 409 });
  return Deployment.create({
    site: site._id,
    siteName: site.name,
    gitRef,
    workerQueued: true,
    deployedBy: user._id,
    deployedByUsername: user.username,
  });
}

async function create(req, res) {
  res.status(202).json(await enqueueDeployment(req.body, req.user));
}

async function stream(req, res) {
  const { id } = validation.siteId.parse(req.params);
  let deployment = await Deployment.findById(id).lean();
  if (!deployment) return res.status(404).json({ error: 'Deployment not found' });

  res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform' });
  res.flushHeaders();
  let offset = 0;
  let timer;
  res.on('close', () => clearTimeout(timer));
  function send(data) { res.write(`data: ${JSON.stringify(data)}\n\n`); }
  function update() {
    if (res.destroyed) return;
    for (const log of deployment.logs.slice(offset)) send({ log });
    offset = deployment.logs.length;
    const done = ['success', 'failed'].includes(deployment.status);
    send({ status: deployment.status, done });
    if (done) return res.end();
    timer = setTimeout(async () => {
      try {
        deployment = await Deployment.findById(id).lean();
        if (!deployment) return res.end();
        update();
      } catch { res.end(); }
    }, 1500);
  }
  update();
}

module.exports = { list, getOne, create, stream, enqueueDeployment };
