#!/usr/bin/env node
// Local administrator CLI for release pipelines. Run from an elevated PowerShell on the worker machine:
//   npm run pipeline -- templates
//   npm run pipeline -- new --template nextjs-iisnode --site "My Site" --repo https://github.com/org/repo.git --host my.example.com
//   npm run pipeline -- check [file.json]
//   npm run pipeline -- register --site "My Site"
//   <token> | npm run pipeline -- credential --name github-org      (reads the token from stdin)
//   npm run pipeline -- deploy --site "My Site" [--branch main] [--commit abc1234] [--no-follow]
// It reads the worker environment file (DOTENV_CONFIG_PATH or C:\ProgramData\DeploymentTool\worker.env).
const path = require('node:path').win32;
const fs = require('node:fs/promises');
const fsSync = require('node:fs');
const { execFileSync } = require('node:child_process');

const envFile = process.env.DOTENV_CONFIG_PATH || path.join(process.env.ProgramData || 'C:\\ProgramData', 'DeploymentTool', 'worker.env');
if (fsSync.existsSync(envFile)) require('dotenv').config({ path: envFile, quiet: true });

const { parsePipeline, loadPipelines, pipelinesDir, summarize, siteKey } = require('../src/services/pipeline.schema');
const templatesDir = path.join(__dirname, '..', 'pipelines', 'templates');

function options(argv) {
  const result = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i].startsWith('--')) {
      const key = argv[i].slice(2);
      result[key] = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : true;
    } else result._.push(argv[i]);
  }
  return result;
}

function fail(message) {
  console.error('ERROR: ' + message);
  process.exit(1);
}

// Pipelines run as the worker identity, so only SYSTEM and Administrators may change them.
function protectDirectory(dir) {
  fsSync.mkdirSync(dir, { recursive: true });
  execFileSync(path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'icacls.exe'),
    [dir, '/inheritance:r', '/grant:r', '*S-1-5-18:(OI)(CI)F', '*S-1-5-32-544:(OI)(CI)F'], { stdio: 'ignore' });
}

async function withDatabase(fn) {
  const mongoose = require('mongoose');
  if (!process.env.MONGODB_URI) fail(`MONGODB_URI is not set (looked for ${envFile})`);
  await mongoose.connect(process.env.MONGODB_URI, { serverSelectionTimeoutMS: 10000 });
  try { return await fn(); } finally { await mongoose.disconnect(); }
}

async function templates() {
  for (const file of (await fs.readdir(templatesDir)).filter(name => name.endsWith('.json'))) {
    const json = JSON.parse(await fs.readFile(path.join(templatesDir, file), 'utf8'));
    console.log(`${file.replace(/\.json$/, '').padEnd(18)} ${json.description}`);
  }
}

async function create(opts) {
  for (const key of ['template', 'site', 'repo']) if (!opts[key]) fail(`--${key} is required`);
  const templateFile = path.join(templatesDir, String(opts.template).replace(/\.json$/, '') + '.json');
  if (!fsSync.existsSync(templateFile)) fail(`Unknown template ${opts.template}. Run "npm run pipeline -- templates".`);
  const slug = siteKey(String(opts.site)).replace(/[^a-z0-9.-]+/g, '-');
  const host = opts.host || (String(opts.site).includes('.') ? String(opts.site).toLowerCase() : '');
  const values = {
    __SITE__: opts.site, __REPOSITORY__: opts.repo, __BRANCH__: opts.branch || 'main',
    __BASE_DIR__: opts.base || path.join(process.env.SystemDrive || 'C:', '\\Sites', slug),
    __HEALTH_URL__: opts['health-url'] || (host ? `http://${host}/` : ''),
    __CREDENTIAL__: opts.credential || '',
  };
  let json = JSON.parse(await fs.readFile(templateFile, 'utf8'));
  json = JSON.parse(JSON.stringify(json, (key, value) => typeof value === 'string' && Object.hasOwn(values, value) ? values[value] : value));
  if (!json.credential) delete json.credential;
  if (!json.health?.url) delete json.health;
  if (opts.serve !== undefined) json.serve = opts.serve === true ? '' : opts.serve;
  const text = JSON.stringify(json, null, 2) + '\n';
  const definition = parsePipeline(text, 'generated pipeline');
  const dir = pipelinesDir();
  protectDirectory(dir);
  const file = path.join(dir, (opts.file || slug) + '.json');
  if (fsSync.existsSync(file) && !opts.force) fail(`${file} already exists (use --force to replace it)`);
  const { valid } = await loadPipelines(dir);
  const other = valid.get(siteKey(definition.site));
  if (other && other.file.toLowerCase() !== path.basename(file).toLowerCase()) fail(`${other.file} already targets site ${definition.site}`);
  await fs.writeFile(file, text);
  console.log(`Created ${file}`);
  console.log('Review the steps, shared folders and health check, then run: npm run pipeline -- check ' + path.basename(file));
}

async function inspectSite(name) {
  const { invoke } = require('../src/worker/windows');
  try { return await invoke('pipeline.ps1', { action: 'inspect', site: name, withEnvironment: false }); }
  catch (error) { return { error: error.message }; }
}

async function check(opts) {
  const dir = pipelinesDir();
  const { valid, invalid } = await loadPipelines(dir);
  const only = opts._[1]?.toLowerCase();
  let problems = 0;
  for (const item of invalid) {
    if (only && item.file.toLowerCase() !== only) continue;
    problems++;
    console.log(`✖ ${item.error}`);
  }
  await withDatabase(async () => {
    const Site = require('../src/models/Site');
    const VaultEntry = require('../src/models/VaultEntry');
    for (const definition of valid.values()) {
      if (only && definition.file.toLowerCase() !== only) continue;
      const notes = [];
      const iis = await inspectSite(definition.site);
      if (iis.error) notes.push('IIS: ' + iis.error);
      const site = await Site.findOne({ name: new RegExp('^' + definition.site.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '$', 'i') }).select('name').lean();
      if (!site) notes.push('not registered in DeploymentTool (run: npm run pipeline -- register --site "' + definition.site + '")');
      if (definition.credential && !await VaultEntry.exists({ name: definition.credential })) {
        notes.push(`Vault entry "${definition.credential}" is missing (run: npm run pipeline -- credential --name ${definition.credential})`);
      }
      if (!fsSync.existsSync(definition.baseDir)) notes.push(`baseDir ${definition.baseDir} does not exist yet (it is created on first deploy)`);
      for (const step of [...definition.steps, ...definition.verify]) {
        if (step.powershell && !fsSync.existsSync(path.join(dir, step.powershell))) notes.push(`step "${step.name}": ${step.powershell} is missing in ${dir}`);
      }
      const blocking = notes.filter(note => !note.includes('created on first deploy'));
      problems += blocking.length;
      const summary = summarize(definition);
      console.log(`${blocking.length ? '✖' : '✔'} ${definition.file}: ${definition.site} ← ${definition.repository} (${definition.defaultBranch}; branches ${definition.branches.join(', ')})`);
      if (!iis.error) console.log(`    IIS pool ${iis.appPoolName}, serving ${iis.physicalPath}`);
      console.log(`    steps: ${summary.steps.join(' → ') || '(none)'}; health: ${summary.health || '(none)'}; verify: ${summary.verify.join(', ') || '(none)'}`);
      for (const note of notes) console.log('    • ' + note);
    }
  });
  if (!valid.size && !invalid.length) console.log(`No pipelines in ${dir}. Create one with: npm run pipeline -- new ...`);
  process.exitCode = problems ? 1 : 0;
}

async function register(opts) {
  if (!opts.site) fail('--site is required');
  await withDatabase(async () => {
    const imports = require('../src/worker/iis-import');
    const iis = await inspectSite(opts.site);
    if (iis.error) fail(iis.error);
    const server = require('node:os').hostname().toLowerCase();
    const preview = await imports.inventory({ server, offset: 0 });
    let found;
    for (let offset = 0; !found; offset += preview.limit) {
      const page = offset ? await imports.inventory({ server, offset }) : preview;
      found = page.sites.find(site => site.id === iis.siteId);
      if (offset + page.limit >= page.total) break;
    }
    if (!found) fail('The IIS site was not found in the inventory');
    if (found.registered) return console.log(`${opts.site} is already registered.`);
    const result = await imports.register({ server, manageEligible: true, sites: [{ id: found.id, revision: found.revision }] });
    for (const site of result.sites) console.log(`${site.status}: ${site.name}${site.managed === false ? ' (inventory only: ' + site.reason + ')' : ''}`);
    console.log('A release pipeline deploys inventory-only sites too; IIS settings stay managed outside DeploymentTool.');
  });
}

async function credential(opts) {
  if (!opts.name) fail('--name is required');
  const { secretName } = require('../src/services/management.service');
  const name = secretName.parse(opts.name);
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  const value = Buffer.concat(chunks).toString('utf8').trim();
  if (!value || value.includes('\n')) fail('Pipe exactly one token (or user:token) on stdin');
  const { seal } = require('../src/services/vault.service');
  await withDatabase(async () => {
    const VaultEntry = require('../src/models/VaultEntry');
    await VaultEntry.findOneAndUpdate({ name }, { $set: { name, kind: 'service', encrypted: seal(value, name, 'service') } }, { upsert: true });
  });
  console.log(`Stored Git credential in Vault entry "${name}". Reference it with "credential": "${name}" in the pipeline.`);
}

// Queues a deployment through the same validation as the dashboard and follows its log.
async function deploy(opts) {
  if (!opts.site) fail('--site is required');
  await withDatabase(async () => {
    const Site = require('../src/models/Site');
    const Deployment = require('../src/models/Deployment');
    const { pipelineDeployment } = require('../src/services/pipeline.service');
    const site = await Site.findOne({ name: new RegExp('^' + String(opts.site).replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '$', 'i') });
    if (!site) fail(`Site ${opts.site} is not registered (run: npm run pipeline -- register --site "${opts.site}")`);
    const release = await pipelineDeployment(site, { branch: opts.branch || undefined, commit: opts.commit || undefined });
    if (!release) fail('The worker has not published a valid pipeline for this site yet. Run "check" and wait 30 seconds.');
    const user = `${process.env.USERDOMAIN || ''}\\${process.env.USERNAME || 'local'}`.replace(/^\\/, '');
    const record = await Deployment.create({
      site: site._id, siteName: site.name, workerQueued: true, deployedByUsername: 'console:' + user, ...release,
    });
    console.log(`Queued deployment ${record.id}: ${site.name} ${record.gitRef}`);
    if (opts['no-follow']) return;
    let printed = 0;
    for (;;) {
      const current = await Deployment.findById(record._id).lean();
      for (const line of current.logs.slice(printed)) console.log(line);
      printed = current.logs.length;
      if (['success', 'failed'].includes(current.status)) {
        console.log(`Deployment ${current.status}${current.rolledBack ? ' (rolled back)' : ''}${current.resolvedCommit ? ' at ' + current.resolvedCommit : ''}`);
        process.exitCode = current.status === 'success' ? 0 : 1;
        return;
      }
      await new Promise(resolve => setTimeout(resolve, 2000));
    }
  });
}

const opts = options(process.argv.slice(2));
const commands = { templates, new: create, check, register, credential, deploy };
const command = commands[opts._[0]];
if (!command) {
  console.log('Usage: npm run pipeline -- <templates|new|check|register|credential|deploy> [options]\nSee README.md, "Release pipelines".');
  process.exit(opts._[0] ? 1 : 0);
}
command(opts).catch(error => fail(error.message));
