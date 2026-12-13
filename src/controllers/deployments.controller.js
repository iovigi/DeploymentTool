const User = require('../models/User');
const { projectScope, projectFilter, requireDeployAccess } = require('../services/access.service');
const Site = require('../models/Site');
const Deployment = require('../models/Deployment');
const validation = require('../services/management.service');
const { pipelineDeployment } = require('../services/pipeline.service');

async function list(req, res) {
  const filter = req.query.siteId === undefined ? projectScope(req.user, 'site') :
    projectFilter(req.user, validation.siteId.parse({ id: req.query.siteId }).id, 'site');
  res.json(await Deployment.find(filter).select('-logs').sort({ createdAt: -1 }).limit(100));
}

function findDeployment(id, user) {
  return Deployment.findOne({ _id: id, ...projectScope(user, 'site') });
}

async function getOne(req, res) {
  const { id } = validation.siteId.parse(req.params);
  const deployment = await findDeployment(id, req.user);
  if (!deployment) return res.status(404).json({ error: 'Deployment not found' });
  res.json(deployment);
}

// Body: { siteId, gitRef } for classic Git checkouts, or { siteId, branch?, commit? } for a release pipeline.
// For pipeline sites gitRef is also accepted as a branch name or commit SHA.
async function enqueueDeployment({ siteId, gitRef, branch, commit }, user) {
  requireDeployAccess(user);
  validation.siteId.parse({ id: siteId });
  if (gitRef !== undefined) validation.gitRef.parse(gitRef);
  const site = await Site.findOne(projectFilter(user, siteId));
  if (!site) throw Object.assign(new Error('Site not found'), { status: 404 });
  if (site.provisioning) throw Object.assign(new Error('Site provisioning is incomplete'), { status: 409 });
  const owner = { site: site._id, siteName: site.name, workerQueued: true, deployedBy: user._id, deployedByUsername: user.username };

  // A local release pipeline is the administrator's enrollment, so it also covers inventory-only imports.
  const release = await pipelineDeployment(site, { gitRef, branch, commit });
  if (release) return Deployment.create({ ...owner, ...release });

  if (gitRef === undefined) throw Object.assign(new Error('Enter a Git ref to deploy'), { status: 400 });
  if (site.iisImport?.readOnly) throw Object.assign(new Error('This imported site is registered for inventory only'), { status: 409 });
  if (!site.gitRepo) throw Object.assign(new Error('Site has no Git repository or release pipeline'), { status: 400 });
  return Deployment.create({ ...owner, gitRef });
}

async function create(req, res) {
  res.status(202).json(await enqueueDeployment(req.body, req.user));
}

async function stream(req, res) {
  const { id } = validation.siteId.parse(req.params);
  let deployment = await findDeployment(id, req.user).lean();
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
        const user = await User.findById(req.user.id).select('+authVersion');
        if (!user?.active || user.authVersion !== req.user.authVersion) return res.end();
        deployment = await findDeployment(id, user).lean();
        if (!deployment) return res.end();
        update();
      } catch { res.end(); }
    }, 1500);
  }
  update();
}

module.exports = { list, getOne, create, stream, enqueueDeployment, findDeployment };
