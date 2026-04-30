const Site = require('../models/Site');
const iisService = require('../services/iis.service');
const gitService = require('../services/git.service');

async function list(req, res) {
  const sites = await Site.find().sort({ name: 1 });
  let iisSites = [];
  try {
    iisSites = await iisService.getSites();
  } catch {}

  const enriched = sites.map((s) => {
    const iis = iisSites.find((i) => i.name === s.name);
    return { ...s.toObject(), iisState: iis ? iis.state : 'Unknown' };
  });

  res.json(enriched);
}

async function getOne(req, res) {
  const site = await Site.findById(req.params.id);
  if (!site) return res.status(404).json({ error: 'Site not found' });
  res.json(site);
}

async function create(req, res) {
  const { name, physicalPath, appPoolName, bindings, gitRepo, gitBranch, preDeployScript, postDeployScript } = req.body;
  if (!name || !physicalPath) {
    return res.status(400).json({ error: 'Name and physicalPath required' });
  }

  const site = await Site.create({
    name,
    physicalPath,
    appPoolName: appPoolName || `${name}Pool`,
    bindings: bindings || [{ protocol: 'http', port: 80, hostname: '' }],
    gitRepo: gitRepo || '',
    gitBranch: gitBranch || 'main',
    preDeployScript: preDeployScript || '',
    postDeployScript: postDeployScript || '',
    createdBy: req.user._id,
  });

  try {
    await iisService.createSite({
      name: site.name,
      physicalPath: site.physicalPath,
      appPoolName: site.appPoolName,
      bindings: site.bindings,
    });
  } catch (err) {
    await Site.findByIdAndDelete(site._id);
    return res.status(500).json({ error: `IIS error: ${err.message}` });
  }

  if (gitRepo) {
    try {
      await gitService.cloneOrFetch(gitRepo, physicalPath, () => {});
    } catch (err) {
      return res.status(207).json({ site, warning: `IIS site created, but git clone failed: ${err.message}` });
    }
  }

  res.status(201).json(site);
}

async function update(req, res) {
  const site = await Site.findById(req.params.id);
  if (!site) return res.status(404).json({ error: 'Site not found' });

  const fields = ['physicalPath', 'appPoolName', 'bindings', 'gitRepo', 'gitBranch', 'preDeployScript', 'postDeployScript'];
  fields.forEach((f) => { if (req.body[f] !== undefined) site[f] = req.body[f]; });
  await site.save();

  try {
    await iisService.updateSite({
      name: site.name,
      physicalPath: site.physicalPath,
      appPoolName: site.appPoolName,
      bindings: site.bindings,
    });
  } catch (err) {
    return res.status(207).json({ site, warning: `Saved, but IIS update failed: ${err.message}` });
  }

  res.json(site);
}

async function remove(req, res) {
  const site = await Site.findById(req.params.id);
  if (!site) return res.status(404).json({ error: 'Site not found' });

  try {
    await iisService.deleteSite(site.name);
  } catch (err) {
    return res.status(500).json({ error: `IIS error: ${err.message}` });
  }

  await site.deleteOne();
  res.json({ message: 'Site deleted' });
}

async function getRefs(req, res) {
  const site = await Site.findById(req.params.id);
  if (!site) return res.status(404).json({ error: 'Site not found' });
  if (!site.gitRepo) return res.status(400).json({ error: 'No git repo configured' });

  try {
    const refs = await gitService.getRemoteRefs(site.gitRepo);
    res.json(refs);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
}

module.exports = { list, getOne, create, update, remove, getRefs };
