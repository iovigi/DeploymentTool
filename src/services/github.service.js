const { projectFilter, requireProjectAdmin } = require('./access.service');
const { createHmac, timingSafeEqual } = require('node:crypto');
const { z } = require('zod');
const Site = require('../models/Site');
const Deployment = require('../models/Deployment');
const GitHubRun = require('../models/GitHubRun');
const { siteId, gitRef } = require('./management.service');

const { pipelineFor } = require('./pipeline.service');
const Pipeline = require('../models/Pipeline');
const { branchMatches, siteKey } = require('./pipeline.schema');

const githubId = z.number().int().positive();
const events = z.enum(['push', 'workflow_dispatch']);
const repositoryName = z.string().regex(/^[a-zA-Z0-9-]+\/[a-zA-Z0-9_.-]+$/);
const rank = { requested: 1, in_progress: 2, completed: 3 };
const trigger = z.object({
  workflowId: githubId,
  branch: gitRef.default('main'),
  event: events.default('push'),
  enabled: z.boolean().default(true),
  autoDeploy: z.boolean().default(false),
});
const triggerConfig = siteId.extend({
  triggers: z.array(trigger).max(20).refine(rows => {
    const keys = rows.map(row => JSON.stringify([row.workflowId, row.branch, row.event]));
    return new Set(keys).size === keys.length;
  }, 'Each workflow, branch and event combination must be unique'),
});
const repository = z.object({ id: githubId, full_name: repositoryName });
const workflowPayload = z.object({
  action: z.enum(['requested', 'in_progress', 'completed']),
  repository,
  workflow_run: z.object({
    id: githubId,
    name: z.string().max(512).nullable(),
    workflow_id: githubId,
    run_attempt: githubId,
    head_branch: gitRef.nullable(),
    head_sha: z.string().regex(/^[a-f0-9]{40}$/),
    head_repository: repository.nullable(),
    event: z.string(),
    conclusion: z.string().max(40).nullable(),
    updated_at: z.iso.datetime({ offset: true }),
  }),
});

function getRepository(remote) {
  try {
    const url = new URL(remote);
    if (url.origin !== 'https://github.com' || url.username || url.password || url.search || url.hash) return null;
    const name = url.pathname.replace(/^\//, '').replace(/\/$/, '').replace(/\.git$/i, '');
    return repositoryName.safeParse(name).success ? name.toLowerCase() : null;
  } catch { return null; }
}

function repositoryFor(site, pipeline) {
  return getRepository(pipeline ? pipeline.repository : site.gitRepo);
}

function matchingTriggers(site, run, pipeline) {
  if ((site.githubPipeline || null) !== (pipeline?.file || null)) return [];
  if (pipeline ? !branchMatches(pipeline.branches, run.branch) : site.iisImport?.readOnly) return [];
  if (repositoryFor(site, pipeline) !== run.repository || site.githubRepository !== run.repository) return [];
  return site.githubTriggers.filter(rule =>
    rule.enabled && rule.workflowId === run.workflowId && rule.branch === run.branch && rule.event === run.event);
}

function isStillEnabled(site, run, pipeline) {
  return matchingTriggers(site, run, pipeline).some(rule => rule.autoDeploy);
}

function error(status, message) {
  return Object.assign(new Error(message), { status });
}

async function configure(input, user) {
  requireProjectAdmin(user);
  const { id, triggers } = triggerConfig.parse(input);
  const site = await Site.findOne(projectFilter(user, id)).select('name gitRepo provisioning iisImport.readOnly');
  if (!site) throw error(404, 'Site not found');
  const pipeline = (await pipelineFor(site))?.summary;
  if (triggers.length && !pipeline && site.iisImport?.readOnly) throw error(409, 'This imported site is registered for inventory only');
  if (site.provisioning) throw error(409, 'Complete site provisioning first');
  const name = repositoryFor(site, pipeline);
  if (pipeline && triggers.some(rule => !branchMatches(pipeline.branches, rule.branch))) {
    throw error(400, 'Each trigger branch must be allowed by the release pipeline');
  }
  if (triggers.length && !name) throw error(400, 'Configure a github.com HTTPS Git repository for the site first');
  const updated = await Site.updateOne({ _id: id, name: site.name, gitRepo: site.gitRepo, provisioning: { $ne: true } }, {
    $set: { githubRepository: name, githubPipeline: pipeline?.file || null, githubTriggers: triggers },
  });
  if (!updated.matchedCount) throw error(409, 'Site Git configuration changed. Reload and try again.');
  return { repository: name, pipeline: pipeline?.file || null, triggers };
}

async function activity(id, user) {
  siteId.parse({ id });
  const site = await Site.findOne(projectFilter(user, id)).select('name gitRepo githubRepository githubPipeline githubTriggers');
  if (!site) throw error(404, 'Site not found');
  const pipeline = (await pipelineFor(site))?.summary;
  const runs = await GitHubRun.find({ site: id }).select('-site -statusRank').sort({ runUpdatedAt: -1, _id: -1 }).limit(50).lean();
  const deployments = await Deployment.find({ 'github.key': { $in: runs.map(run => run._id) } }).select('github.key status').lean();
  const byKey = new Map(deployments.map(item => [item.github.key, { id: item._id, status: item.status }]));
  return {
    repository: repositoryFor(site, pipeline),
    pipeline: pipeline?.file || null,
    allowedBranches: pipeline?.branches || null,
    configuredPipeline: site.githubPipeline || null,
    configuredRepository: site.githubRepository || null,
    triggers: site.githubTriggers,
    webhookEnabled: Boolean(process.env.GITHUB_WEBHOOK_SECRET),
    runs: runs.map(run => ({ ...run, deployment: byKey.get(run._id) || null })),
  };
}

function verifySignature(body, signature, secret) {
  if (!Buffer.isBuffer(body) || !/^sha256=[a-f0-9]{64}$/.test(signature || '')) return false;
  const expected = createHmac('sha256', secret).update(body).digest();
  return timingSafeEqual(expected, Buffer.from(signature.slice(7), 'hex'));
}

async function rememberRun(key, site, run) {
  const filter = {
    _id: key,
    $or: [
      { statusRank: { $lt: rank[run.status] } },
      { statusRank: rank[run.status], runUpdatedAt: { $lte: run.runUpdatedAt } },
    ],
  };
  const update = { $set: { ...run, site, statusRank: rank[run.status] } };
  try {
    await GitHubRun.updateOne(filter, update, { upsert: true });
  } catch (err) {
    if (err.code !== 11000) throw err;
    await GitHubRun.updateOne(filter, update);
  }
}

async function queueRun(key, site, run) {
  const { repository, runId, attempt, event, branch, workflowId } = run;
  try {
    const outcome = await Deployment.updateOne({ 'github.key': key }, { $setOnInsert: {
      site: site._id,
      siteName: site.name,
      gitRef: run.commit,
      ...(site.githubPipeline && { pipeline: site.githubPipeline, branch, commit: run.commit }),
      deployedByUsername: 'GitHub Actions',
      workerQueued: true,
      github: { key, repository, runId, attempt, event, branch, workflowId },
    } }, { upsert: true, timestamps: { updatedAt: false } });
    return outcome.upsertedCount;
  } catch (err) {
    if (err.code !== 11000) throw err;
    return 0;
  }
}

async function receive(req, res) {
  const secret = process.env.GITHUB_WEBHOOK_SECRET;
  if (!secret) return res.status(503).json({ error: 'GitHub webhook is disabled' });
  if (!verifySignature(req.body, req.get('X-Hub-Signature-256'), secret)) {
    return res.status(401).json({ error: 'Invalid GitHub webhook signature' });
  }
  if (req.get('X-GitHub-Event') !== 'workflow_run') return res.json({ ignored: true });
  let body;
  try { body = JSON.parse(req.body.toString('utf8')); }
  catch { return res.status(400).json({ error: 'Invalid GitHub webhook JSON' }); }
  if (!Object.hasOwn(rank, body?.action)) return res.json({ ignored: true });
  if (!events.safeParse(body.workflow_run?.event).success || !gitRef.safeParse(body.workflow_run?.head_branch).success) {
    return res.json({ ignored: true });
  }
  const payload = workflowPayload.parse(body);
  const source = payload.repository;
  const data = payload.workflow_run;
  if (source.id !== data.head_repository?.id ||
      source.full_name.toLowerCase() !== data.head_repository.full_name.toLowerCase()) {
    return res.json({ ignored: true });
  }
  const run = {
    repository: source.full_name.toLowerCase(),
    runId: data.id,
    workflowName: data.name,
    workflowId: data.workflow_id,
    attempt: data.run_attempt,
    branch: data.head_branch,
    commit: data.head_sha,
    event: data.event,
    status: payload.action,
    conclusion: payload.action === 'completed' ? data.conclusion : null,
    runUpdatedAt: new Date(data.updated_at),
  };
  const sites = await Site.find({ githubRepository: run.repository, provisioning: { $ne: true } })
    .select('name gitRepo iisImport.readOnly githubRepository githubPipeline githubTriggers');
  const records = await Pipeline.find({ valid: true, _id: { $in: sites.map(site => siteKey(site.name)) } })
    .select('summary').lean();
  const pipelines = new Map(records.map(record => [record._id, record.summary]));
  let watched = 0;
  let queued = 0;
  for (const site of sites) {
    const pipeline = pipelines.get(siteKey(site.name));
    const rules = matchingTriggers(site, run, pipeline);
    if (!rules.length) continue;
    const key = `${site.id}:${source.id}:${data.id}:${data.run_attempt}`;
    await rememberRun(key, site._id, run);
    watched++;
    if (run.status === 'completed' && run.conclusion === 'success' && rules.some(rule => rule.autoDeploy)) {
      queued += await queueRun(key, site, run);
    }
  }
  res.json({ watched, queued });
}

module.exports = { configure, activity, receive, isStillEnabled, triggerConfig };
