const { randomUUID } = require('node:crypto');
const { z } = require('zod');
const Site = require('../models/Site');
const { siteId } = require('./management.service');
const { projectScope, projectFilter, requireProjectAdmin } = require('./access.service');
const { bindingFor } = require('../worker/warmup');

const config = siteId.extend({
  enabled: z.boolean(),
  intervalSeconds: z.number().int().min(30).max(86400),
  healthPath: z.string().max(200).regex(/^(?:\/[a-zA-Z0-9_-]+)*$/),
});

async function configure(input, user) {
  requireProjectAdmin(user);
  const { id, ...settings } = config.parse(input);
  const filter = projectFilter(user, id);
  const site = await Site.findOne(filter).select('bindings provisioning iisImport.readOnly').lean();
  if (!site) throw Object.assign(new Error('Site not found'), { status: 404 });
  if (settings.enabled && (site.provisioning || site.iisImport?.readOnly || !bindingFor(site))) {
    throw Object.assign(new Error('Choose an active managed site with a hostname binding'), { status: 400 });
  }
  const warmup = { ...settings, revision: randomUUID(), nextAt: settings.enabled ? new Date() : null };
  await Site.updateOne(filter, { $set: { warmup } });
  return warmup;
}

async function status(user, id) {
  const filter = id ? projectFilter(user, id) : { ...projectScope(user), 'warmup.enabled': true };
  const sites = await Site.find(filter).select('name warmup').lean();
  if (id && !sites.length) throw Object.assign(new Error('Site not found'), { status: 404 });
  const worker = await Site.db.collection('warmupWorkers').findOne({ _id: 'local' });
  return { worker: { ...worker, online: !!worker && Date.now() - worker.heartbeat < 60000 }, sites };
}

module.exports = { config, configure, status };
