// Release pipeline definitions. A pipeline is a local JSON file in PIPELINES_DIR that only Windows
// administrators can write. It enrolls one IIS site for build-and-release deployments: the worker runs
// its steps with the worker service identity, so defining a pipeline is a local administrator action.
// Dashboard, REST and MCP users can only choose an allowed branch and commit and start a deployment.
const fs = require('node:fs/promises');
const path = require('node:path').win32;
const { z } = require('zod');
const { gitRef, repo, secretName } = require('./management.service');

const relative = z.string().min(1).max(200).refine(value => !path.isAbsolute(value) &&
  !value.split(/[\\/]+/).some(part => part === '..' || part === '') && !/[<>:"|?*\0]/.test(value),
'Use a relative path inside the release without "..", drive letters or wildcards');
const absolute = z.string().max(240).refine(value => /^[a-z]:\\[^<>:"|?*\0]+$/i.test(value) &&
  !value.split('\\').includes('..'), 'Use an absolute local path');
const branchPattern = z.string().max(200).regex(/^(?:\*|[a-zA-Z0-9_][a-zA-Z0-9_./*-]{0,199})$/, 'Invalid branch pattern');
const variableName = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,63}$/);
const headerName = z.string().regex(/^[A-Za-z0-9-]{1,64}$/).refine(value => !/^(host|content-length|transfer-encoding|connection)$/i.test(value),
  'This header is set by DeploymentTool');
const argument = z.string().max(2000).refine(value => !/[\0\r\n]/.test(value), 'Arguments cannot contain line breaks');

const step = z.object({
  name: z.string().min(1).max(100),
  run: z.string().max(240).regex(/^(?:[a-z]:\\)?[^<>"|?*\0]+$/i, 'Use an executable name or absolute path').optional(),
  powershell: z.string().max(120).regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]*\.ps1$/, 'Use a .ps1 file name from the pipelines directory').optional(),
  args: z.array(argument).max(50).default([]),
  cwd: relative.optional(),
  env: z.record(variableName, z.string().max(4000)).default({}),
  timeoutMinutes: z.number().int().min(1).max(180).default(30),
  skipIfReused: relative.optional(),
}).refine(value => Boolean(value.run) !== Boolean(value.powershell), 'Set exactly one of "run" or "powershell"');

const pipeline = z.object({
  $schema: z.string().optional(),
  version: z.literal(1).default(1),
  site: z.string().trim().regex(/^[a-zA-Z0-9][a-zA-Z0-9 ._-]{0,63}$/),
  description: z.string().max(300).optional(),
  repository: repo.refine(Boolean, 'Set the HTTPS Git repository'),
  credential: secretName.optional(),
  defaultBranch: gitRef.default('main'),
  branches: z.array(branchPattern).min(1).max(20).default(['*']),
  baseDir: absolute,
  serve: z.union([z.literal(''), relative]).default(''),
  // A directory junction under baseDir (for example "current") that the activation points at the new release root,
  // and a rollback points back. For sites whose server-wide registrations (IIS FastCGI applications, Windows
  // services) name a stable path rather than a release folder.
  link: z.union([z.literal(''), relative]).default(''),
  keepReleases: z.number().int().min(2).max(20).default(5),
  // Persistent folders linked into every release. With seed, an empty target is filled once from the live
  // site's folder, so the first switch from a checkout-based site to releases keeps its existing uploads.
  shared: z.array(z.object({ path: relative, target: relative, seed: z.boolean().default(true) })).max(20).default([]),
  // Single files kept under baseDir (for example shared/.env.local) and copied into each release before the
  // build steps. With seed, a missing source is taken once from the live site.
  // private: only Administrators, SYSTEM and the pipeline's service accounts may read the file (in shared storage
  // and in each release), for secrets such as .env that the IIS application pool does not need.
  files: z.array(z.object({ path: relative, source: relative, seed: z.boolean().default(true), private: z.boolean().default(false) }))
    .max(20).default([]),
  writable: z.array(relative).max(30).default([]),
  forbiddenFiles: z.array(relative).max(30).default(['.env', '.env.local', '.env.production']),
  requiredFiles: z.array(relative).max(30).default([]),
  // Build-only folders or files (for example .next/cache/webpack) deleted from each release after the build.
  cleanup: z.array(relative).max(30).default([]),
  reuse: z.array(z.object({ path: relative, whenUnchanged: z.array(relative).min(1).max(10) })).max(10).default([]),
  environment: z.object({
    fromAppPool: z.boolean().default(false),
    variables: z.record(variableName, z.string().max(4000)).default({}),
  }).default({ fromAppPool: false, variables: {} }),
  steps: z.array(step).max(40).default([]),
  // NSSM-hosted Windows services that run code from the release (APIs, queue workers). After the build they are
  // stopped, the migrate steps run, they are pointed at the new release and started again, and only then does
  // the IIS site switch. A failed deployment points them back at what they ran before.
  services: z.array(z.object({
    name: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/, 'Invalid Windows service name'),
    application: relative,
    directory: z.union([z.literal(''), relative]).default(''),
    stopTimeoutSeconds: z.number().int().min(5).max(600).default(120),
    startTimeoutSeconds: z.number().int().min(5).max(600).default(60),
  })).max(10).default([]),
  // Steps that change shared state, such as database migrations: they run after the services stop and before the
  // new release starts. They are not undone by a rollback, so they must stay compatible with the previous release.
  migrate: z.array(step).max(10).default([]),
  health: z.object({
    url: z.string().url().refine(value => /^https?:/.test(value), 'Use an HTTP(S) URL'),
    address: z.string().max(45).default('127.0.0.1'),
    status: z.number().int().min(100).max(599).default(200),
    contains: z.string().max(500).optional(),
    headers: z.record(headerName, z.string().max(500).refine(value => !/[\r\n\0]/.test(value), 'Invalid header value'))
      .refine(value => Object.keys(value).length <= 10, 'At most 10 headers').default({}),
    timeoutSeconds: z.number().int().min(10).max(900).default(180),
  }).optional(),
  verify: z.array(step).max(20).default([]),
  rollbackOnFailure: z.boolean().default(true),
}).superRefine((value, ctx) => {
  const base = path.normalize(value.baseDir).toLowerCase();
  if (path.parse(base).root === base.replace(/\\?$/, '\\')) {
    ctx.addIssue({ code: 'custom', path: ['baseDir'], message: 'baseDir cannot be a drive root' });
  }
  const system = [process.env.SystemRoot || 'C:\\Windows', process.env.ProgramFiles || 'C:\\Program Files',
    process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)'].map(item => path.normalize(item).toLowerCase());
  if (system.some(item => base === item || base.startsWith(item + '\\'))) {
    ctx.addIssue({ code: 'custom', path: ['baseDir'], message: 'baseDir cannot be inside Windows or Program Files' });
  }
  const persistent = [...value.shared.map((entry, index) => ['shared', index, 'target', entry.target]),
    ...value.files.map((entry, index) => ['files', index, 'source', entry.source])];
  for (const [field, index, key, location] of persistent) {
    if (/^releases([\\/]|$)/i.test(location)) {
      ctx.addIssue({ code: 'custom', path: [field, index, key], message: 'Persistent data must live outside the releases folder' });
    }
  }
  if (value.link) {
    const link = value.link.toLowerCase().replace(/\//g, '\\');
    const reserved = [...value.shared.map(entry => entry.target), ...value.files.map(entry => entry.source)]
      .map(item => item.toLowerCase().replace(/\//g, '\\'));
    if (/^releases(\\|$)/.test(link) || link.includes('\\')) {
      ctx.addIssue({ code: 'custom', path: ['link'], message: 'link must be a single folder name directly under baseDir, outside releases' });
    } else if (reserved.some(item => item === link || item.startsWith(link + '\\'))) {
      ctx.addIssue({ code: 'custom', path: ['link'], message: 'link cannot hold shared data or persistent files' });
    }
  }
  const names = value.services.map(item => item.name.toLowerCase());
  if (new Set(names).size !== names.length) ctx.addIssue({ code: 'custom', path: ['services'], message: 'Each service can be listed once' });
  if (!value.branches.some(pattern => branchMatches([pattern], value.defaultBranch))) {
    ctx.addIssue({ code: 'custom', path: ['defaultBranch'], message: 'defaultBranch must match an allowed branch pattern' });
  }
});

function branchMatches(patterns, branch) {
  return patterns.some(pattern => {
    if (pattern === '*') return true;
    const regex = new RegExp('^' + pattern.split('*').map(part => part.replace(/[.+?^${}()|[\]\\/-]/g, '\\$&')).join('[^/]*') + '$');
    return regex.test(branch);
  });
}

const siteKey = name => name.trim().toLowerCase();

function pipelinesDir() {
  return path.resolve(process.env.PIPELINES_DIR || path.join(process.env.ProgramData || 'C:\\ProgramData', 'DeploymentTool', 'pipelines'));
}

function parsePipeline(text, file = 'pipeline') {
  let json;
  try { json = JSON.parse(text.replace(/^\uFEFF/, '')); }
  catch (error) { throw new Error(`${file}: invalid JSON (${error.message})`); }
  const result = pipeline.safeParse(json);
  if (!result.success) {
    const issue = result.error.issues[0];
    throw new Error(`${file}: ${issue.path.join('.') || 'pipeline'} ${issue.message}`);
  }
  return result.data;
}

// Reads every *.json file in the pipelines directory. Invalid files are reported, never executed.
async function loadPipelines(dir = pipelinesDir()) {
  const entries = await fs.readdir(dir, { withFileTypes: true }).catch(error => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  const valid = new Map();
  const invalid = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.toLowerCase().endsWith('.json')) continue;
    try {
      const definition = parsePipeline(await fs.readFile(path.join(dir, entry.name), 'utf8'), entry.name);
      const key = siteKey(definition.site);
      if (valid.has(key)) throw new Error(`${entry.name}: another pipeline already targets site ${definition.site}`);
      valid.set(key, { ...definition, file: entry.name });
    } catch (error) {
      invalid.push({ file: entry.name, error: String(error.message).slice(0, 500) });
    }
  }
  return { valid, invalid };
}

async function pipelineForSite(name, dir) {
  const { valid } = await loadPipelines(dir);
  return valid.get(siteKey(name)) || null;
}

// What the dashboard may see: no commands, arguments or environment values.
function summarize(definition) {
  return {
    site: definition.site, file: definition.file, description: definition.description || '',
    repository: definition.repository, defaultBranch: definition.defaultBranch, branches: definition.branches,
    baseDir: definition.baseDir, serve: definition.serve, link: definition.link, keepReleases: definition.keepReleases,
    usesCredential: Boolean(definition.credential),
    credential: definition.credential || null,
    steps: definition.steps.map(item => item.name), verify: definition.verify.map(item => item.name),
    migrate: definition.migrate.map(item => item.name), services: definition.services.map(item => item.name),
    health: definition.health ? new URL(definition.health.url).origin + new URL(definition.health.url).pathname : null,
    rollbackOnFailure: definition.rollbackOnFailure,
  };
}

module.exports = { pipeline, step, parsePipeline, loadPipelines, pipelineForSite, summarize, branchMatches, siteKey, pipelinesDir };
