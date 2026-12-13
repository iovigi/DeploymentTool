const { setTimeout: delay } = require('node:timers/promises');
const { z } = require('zod');
const Site = require('../models/Site');
const Pipeline = require('../models/Pipeline');
const Operation = require('../models/Operation');
const { projectFilter } = require('./access.service');
const { reserveAttempt } = require('./auth.service');
const { gitRef, siteId } = require('./management.service');
const { branchMatches, siteKey } = require('./pipeline.schema');

const commit = z.string().regex(/^[0-9a-f]{7,64}$/i, 'Use a commit SHA (7-64 hex characters)').transform(value => value.toLowerCase());
const refsInput = siteId.extend({ branch: gitRef.optional() });

async function scopedSite(id, user) {
  const site = await Site.findOne(projectFilter(user, siteId.parse({ id }).id)).select('name provisioning').lean();
  if (!site) throw Object.assign(new Error('Site not found'), { status: 404 });
  return site;
}

async function pipelineFor(site) {
  const record = await Pipeline.findById(siteKey(site.name)).lean();
  return record?.valid ? record : null;
}

async function getPipeline(id, user) {
  const record = await pipelineFor(await scopedSite(id, user));
  if (!record) throw Object.assign(new Error('This site has no release pipeline'), { status: 404 });
  return { ...record.summary, syncedAt: record.syncedAt };
}

// Branches and recent commits come from the worker, which holds the Git credentials and the mirror.
async function listRefs({ id, branch }, user) {
  const input = refsInput.parse({ id, branch });
  const site = await scopedSite(input.id, user);
  if (!await pipelineFor(site)) throw Object.assign(new Error('This site has no release pipeline'), { status: 404 });
  await reserveAttempt('pipeline:refs:' + user.id, 120, Math.floor(Date.now() / 900000));
  const job = await Operation.create({
    kind: 'pipeline.refs', site: site._id, payload: { id: input.id, ...(input.branch && { branch: input.branch }) },
    requestedBy: user.username, mcpConnection: user.mcpConnection,
  });
  const until = Date.now() + 45000;
  while (Date.now() < until) {
    await delay(400);
    const done = await Operation.findById(job._id).select('status result error').lean();
    if (done?.status === 'success') return done.result;
    if (done?.status === 'failed') throw Object.assign(new Error(done.error || 'Listing commits failed'), { status: 502, expose: true });
  }
  throw Object.assign(new Error('The worker did not answer in time. Check that the DeploymentTool worker is running.'), { status: 504, expose: true });
}

// Validates a pipeline deployment request against the published pipeline summary.
async function pipelineDeployment(site, input) {
  const record = await pipelineFor(site);
  if (!record) return null;
  const summary = record.summary;
  const requestedCommit = input.commit ? commit.parse(input.commit) : undefined;
  let branch = input.branch;
  if (!branch && input.gitRef && !/^[0-9a-f]{7,64}$/i.test(input.gitRef)) branch = input.gitRef;
  branch = gitRef.parse(branch || summary.defaultBranch);
  if (!branchMatches(summary.branches, branch)) {
    throw Object.assign(new Error(`Branch ${branch} is not allowed by the site's pipeline`), { status: 400 });
  }
  const sha = requestedCommit || (input.gitRef && /^[0-9a-f]{7,64}$/i.test(input.gitRef) ? input.gitRef.toLowerCase() : undefined);
  return { pipeline: record.file, branch, ...(sha && { commit: sha }), gitRef: sha ? `${branch}@${sha.slice(0, 12)}` : branch };
}

module.exports = { getPipeline, listRefs, pipelineDeployment, pipelineFor, commit };
