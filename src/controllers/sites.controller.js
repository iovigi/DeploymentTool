const { isSuperAdmin, projectFilter } = require('../services/access.service');
const Site = require('../models/Site');
const gitService = require('../services/git.service');
const service = require('../services/management.service');

async function list(req, res) {
  res.json(await service.listSites(req.user));
}

async function getOne(req, res) {
  const { id } = service.siteId.parse(req.params);
  const query = Site.findOne(projectFilter(req.user, id));
  if (!isSuperAdmin(req.user)) query.select('-preDeployScript -postDeployScript -secretBindings');
  const site = await query;
  if (!site) return res.status(404).json({ error: 'Site not found' });
  res.json(site);
}

async function create(req, res) {
  res.status(202).json(await service.enqueue('site.create', req.body, req.user));
}

function siteAction(kind) {
  return async (req, res) => {
    const { id } = service.siteId.parse(req.params);
    const site = await Site.findOne(projectFilter(req.user, id)).select('iisImport.readOnly');
    if (!site) return res.status(404).json({ error: 'Site not found' });
    if (site.iisImport?.readOnly && kind !== 'site.delete') {
      return res.status(409).json({ error: 'This imported site is registered for inventory only' });
    }
    res.status(202).json(await service.enqueue(kind, { ...req.body, id }, req.user));
  };
}

async function getRefs(req, res) {
  const { id } = service.siteId.parse(req.params);
  const site = await Site.findOne(projectFilter(req.user, id));
  if (!site) return res.status(404).json({ error: 'Site not found' });
  if (!site.gitRepo) return res.status(400).json({ error: 'No Git repo configured' });
  res.json(await gitService.getRemoteRefs(site.gitRepo));
}

module.exports = {
  list, getOne, create, getRefs,
  update: siteAction('site.update'),
  remove: siteAction('site.delete'),
  bindSecret: siteAction('site.secret'),
};
