// Release pipeline runner. Builds a Git commit into a fresh release directory, switches the IIS site to it,
// checks health and rolls back on failure. Runs inside the worker service with its (administrative) identity.
const { spawn, execFile } = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('node:fs/promises');
const fsSync = require('node:fs');
const path = require('node:path').win32;
const http = require('node:http');
const https = require('node:https');
const { promisify } = require('node:util');
const Site = require('../models/Site');
const Deployment = require('../models/Deployment');
const VaultEntry = require('../models/VaultEntry');
const vault = require('../services/vault.service');
const github = require('../services/github-oauth.service');
const { gitRef } = require('../services/management.service');
const { pipelineForSite, branchMatches, pipelinesDir, siteKey } = require('../services/pipeline.schema');
const { invoke, localEnvironment } = require('./windows');
const { isProtected } = require('./site-paths');

const execFileAsync = promisify(execFile);
const windows = process.env.SystemRoot || 'C:\\Windows';
const RELEASE_NAME = /^\d{8}-\d{6}-[0-9a-f]{7,40}$/;
const MAX_LOG_LINES = 6000;

function workDir() {
  return path.resolve(process.env.PIPELINE_WORK_DIR || path.join(process.env.ProgramData || 'C:\\ProgramData', 'DeploymentTool', 'work'));
}

// One Git operation per mirror at a time: the refs lane and the deployment lane share mirrors.
const locks = new Map();
function withLock(key, fn) {
  const previous = locks.get(key) || Promise.resolve();
  const next = previous.catch(() => {}).then(fn);
  locks.set(key, next.finally(() => { if (locks.get(key) === next) locks.delete(key); }));
  return next;
}

// Child processes get the Windows basics, never the worker's own configuration (database URI, Vault key).
function baseEnvironment() {
  const env = localEnvironment();
  for (const name of ['PATHEXT', 'ComSpec', 'COMPUTERNAME', 'USERNAME', 'USERDOMAIN', 'NUMBER_OF_PROCESSORS',
    'PROCESSOR_ARCHITECTURE', 'HOMEDRIVE', 'HOMEPATH', 'OS', 'CommonProgramFiles', 'CommonProgramFiles(x86)',
    'ProgramW6432', 'PUBLIC', 'ALLUSERSPROFILE', 'SSL_CERT_FILE', 'SSL_CERT_DIR', 'HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY']) {
    if (process.env[name]) env[name] = process.env[name];
  }
  return env;
}

const SECRET_NAME = /SECRET|PASSWORD|PASSWD|TOKEN|KEY|URI|URL|CONNECTION|CREDENTIAL|AUTH|PRIVATE|SALT|DSN/i;

// Masks values of secret-looking variables (and any long value) in step output and error messages.
function redactor(variables) {
  const values = [...new Set(Object.entries(variables)
    .filter(([name, value]) => typeof value === 'string' && value.length >= 6 && (SECRET_NAME.test(name) || value.length >= 24))
    .map(([, value]) => value))].sort((a, b) => b.length - a.length);
  return text => values.reduce((out, value) => out.split(value).join('***'), String(text));
}

function quoteCmd(arg) {
  if (/["%\r\n]/.test(arg)) throw new Error('Arguments for .cmd/.bat programs cannot contain quotes or percent signs');
  return /[\s&|<>^()]/.test(arg) || arg === '' ? `"${arg}"` : arg;
}

// Runs a program without a shell (cmd.exe only for .cmd/.bat, which Windows requires) and streams its output.
function runProcess(file, args, { cwd, env, timeoutMs, onLine }) {
  return new Promise((resolve, reject) => {
    let command = file;
    let commandArgs = args;
    let options = { cwd, env, windowsHide: true };
    if (/\.(cmd|bat)$/i.test(file)) {
      command = path.join(windows, 'System32', 'cmd.exe');
      commandArgs = ['/d', '/s', '/c', `"${[quoteCmd(file), ...args.map(quoteCmd)].join(' ')}"`];
      options = { ...options, windowsVerbatimArguments: true };
    }
    let child;
    try { child = spawn(command, commandArgs, options); } catch (error) { return reject(error); }
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      execFile(path.join(windows, 'System32', 'taskkill.exe'), ['/PID', String(child.pid), '/T', '/F'], () => {});
    }, timeoutMs);
    const pending = { stdout: '', stderr: '' };
    const consume = stream => chunk => {
      pending[stream] += chunk.toString('utf8');
      const lines = pending[stream].split(/\r?\n/);
      pending[stream] = lines.pop();
      for (const line of lines) if (line.trim()) onLine(line);
    };
    child.stdout.on('data', consume('stdout'));
    child.stderr.on('data', consume('stderr'));
    child.on('error', error => { clearTimeout(timer); reject(error); });
    child.on('close', code => {
      clearTimeout(timer);
      for (const rest of Object.values(pending)) if (rest.trim()) onLine(rest);
      if (timedOut) return reject(new Error(`timed out after ${Math.round(timeoutMs / 60000)} minute(s)`));
      resolve(code);
    });
  });
}

/* ---------- Git ---------- */

// core.autocrlf=false: releases are byte-exact copies of the commit. Git for Windows often sets
// core.autocrlf=true system-wide, which makes git archive rewrite LF files to CRLF.
// A repository's own .gitattributes eol rules still apply.
const GIT_FLAGS = ['-c', 'core.hooksPath=NUL', '-c', 'protocol.allow=never', '-c', 'protocol.https.allow=always',
  '-c', 'submodule.recurse=false', '-c', 'http.followRedirects=false', '-c', 'core.symlinks=false',
  '-c', 'core.autocrlf=false'];

async function gitCredential(definition) {
  if (!definition.credential) return null;
  const entry = await VaultEntry.findOne({ name: definition.credential }).select('+encrypted');
  if (!entry) throw new Error(`Vault entry "${definition.credential}" for the Git credential was not found`);
  // GitHub sign-ins from the dashboard may hold an expiring token, which is renewed here when needed.
  const value = entry.github ? await github.accessToken(entry) : vault.open(entry).trim();
  return value.includes(':') ? value : 'x-access-token:' + value;
}

function gitEnv(definition, credential) {
  const env = { ...baseEnvironment(), GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'Never' };
  if (credential) {
    const origin = new URL(definition.repository).origin + '/';
    Object.assign(env, {
      GIT_CONFIG_COUNT: '2',
      GIT_CONFIG_KEY_0: `http.${origin}.extraheader`,
      GIT_CONFIG_VALUE_0: 'AUTHORIZATION: basic ' + Buffer.from(credential).toString('base64'),
      GIT_CONFIG_KEY_1: 'credential.helper', GIT_CONFIG_VALUE_1: '',
    });
  }
  return env;
}

async function git(args, { cwd, env, redact = text => text, allowExit = [] }) {
  try {
    const { stdout } = await execFileAsync(process.env.GIT_EXECUTABLE || 'git', [...GIT_FLAGS, ...args], {
      cwd, env, windowsHide: true, timeout: 600000, maxBuffer: 16 * 1024 * 1024,
    });
    return { code: 0, stdout: stdout.trim() };
  } catch (error) {
    if (typeof error.code === 'number' && allowExit.includes(error.code)) return { code: error.code, stdout: '' };
    const detail = redact(String(error.stderr || error.message || '')).trim().split(/\r?\n/).slice(-3).join(' | ');
    throw new Error(`git ${args[0]} failed: ${detail.slice(0, 400) || 'unknown error'}`);
  }
}

function mirrorDir(definition) {
  const hash = createHash('sha256').update(definition.repository.toLowerCase()).digest('hex').slice(0, 10);
  const name = siteKey(definition.site).replace(/[^a-z0-9-]+/g, '-');
  return path.join(workDir(), 'repos', `${name}-${hash}.git`);
}

// Keeps a bare mirror of the repository's branches in the worker's work directory and fetches it.
async function fetchMirror(definition, redact) {
  const credential = await gitCredential(definition);
  const env = gitEnv(definition, credential);
  const scrub = text => redact(credential ? text.split(credential).join('***') : text);
  const dir = mirrorDir(definition);
  if (!fsSync.existsSync(path.join(dir, 'HEAD'))) {
    await fs.mkdir(dir, { recursive: true });
    await git(['init', '--bare', '--quiet', dir], { env, redact: scrub });
    await git(['-C', dir, 'remote', 'add', 'origin', definition.repository], { env, redact: scrub });
  }
  const remote = (await git(['-C', dir, 'remote', 'get-url', 'origin'], { env, redact: scrub })).stdout;
  if (remote !== definition.repository) throw new Error('The cached mirror belongs to another repository');
  await git(['-C', dir, 'fetch', '--prune', '--no-tags', '--quiet', 'origin', '+refs/heads/*:refs/heads/*'], { env, redact: scrub });
  return { dir, env, redact: scrub };
}

async function resolveCommit(repoInfo, branch, commit, { requireTip = false } = {}) {
  const { dir, env, redact } = repoInfo;
  const tip = (await git(['-C', dir, 'rev-parse', '--verify', '--quiet', `refs/heads/${branch}^{commit}`],
    { env, redact, allowExit: [1] })).stdout;
  if (!/^[0-9a-f]{40,64}$/.test(tip)) throw new Error(`Branch ${branch} was not found in the repository`);
  if (requireTip && commit !== tip) throw new Error(`The tested GitHub commit is no longer the tip of ${branch}`);
  if (!commit || commit === tip) return tip;
  const full = (await git(['-C', dir, 'rev-parse', '--verify', '--quiet', `${commit}^{commit}`],
    { env, redact, allowExit: [1, 128] })).stdout;
  if (!/^[0-9a-f]{40,64}$/.test(full)) throw new Error(`Commit ${commit} was not found`);
  const ancestor = await git(['-C', dir, 'merge-base', '--is-ancestor', full, tip], { env, redact, allowExit: [1] });
  if (ancestor.code !== 0) throw new Error(`Commit ${commit} is not on branch ${branch}`);
  return full;
}

async function listRefs(definition, branch) {
  return withLock(mirrorDir(definition), async () => {
    const repoInfo = await fetchMirror(definition, text => text);
    const { dir, env, redact } = repoInfo;
    const heads = (await git(['-C', dir, 'for-each-ref', '--sort=-committerdate', '--count=200',
      '--format=%(refname:strip=2)%1f%(objectname)%1f%(committerdate:iso-strict)', 'refs/heads'], { env, redact })).stdout;
    const branches = heads.split('\n').filter(Boolean).map(line => {
      const [name, sha, date] = line.split('\x1f');
      return { name, sha, date };
    }).filter(item => branchMatches(definition.branches, item.name)).slice(0, 100);
    const selected = branch || definition.defaultBranch;
    if (!branches.some(item => item.name === selected)) {
      return { defaultBranch: definition.defaultBranch, branch: selected, branches, commits: [] };
    }
    const log = (await git(['-C', dir, 'log', '-n', '30', '--format=%H%x1f%an%x1f%aI%x1f%s', `refs/heads/${selected}`],
      { env, redact })).stdout;
    const commits = log.split('\n').filter(Boolean).map(line => {
      const [sha, author, date, subject] = line.split('\x1f');
      return { sha, author, date, subject: (subject || '').slice(0, 200) };
    });
    return { defaultBranch: definition.defaultBranch, branch: selected, branches, commits };
  });
}

/* ---------- Releases ---------- */

function timestamp(date = new Date()) {
  const pad = value => String(value).padStart(2, '0');
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}

function isInside(child, parent) {
  return child.toLowerCase().startsWith(parent.toLowerCase().replace(/\\+$/, '') + '\\');
}

// The release directory that contains an IIS path, or null when the site is served from elsewhere.
function releaseOf(physicalPath, releasesDir) {
  if (!physicalPath || !isInside(physicalPath, releasesDir)) return null;
  const name = physicalPath.slice(releasesDir.length + 1).split('\\')[0];
  return RELEASE_NAME.test(name) ? path.join(releasesDir, name) : null;
}

// The live site's release root: the IIS path, minus the pipeline's serve subfolder when it is served from one.
function liveRootOf(physicalPath, serve) {
  if (!physicalPath) return null;
  if (!serve) return physicalPath;
  const suffix = '\\' + path.normalize(serve).replace(/\\+$/, '');
  return physicalPath.toLowerCase().endsWith(suffix.toLowerCase()) ? physicalPath.slice(0, -suffix.length) : null;
}

// Copies the pipeline's persistent files into the release. A missing source is seeded once from the live site.
// Removes inherited access so only Administrators and SYSTEM can open the file (well-known SIDs, any language).
async function restrictFile(file) {
  await execFileAsync(path.join(windows, 'System32', 'icacls.exe'),
    [file, '/inheritance:r', '/grant:r', '*S-1-5-32-544:(F)', '*S-1-5-18:(F)', '/Q'], { windowsHide: true, timeout: 60000 });
}

// Creates a new file and locks it down while it is still empty, so its content is never readable through
// inherited access.
async function writePrivate(file, content) {
  await fs.writeFile(file, '', { flag: 'wx' });
  await restrictFile(file);
  await fs.writeFile(file, content);
}

async function placeFiles(definition, baseDir, release, liveRoot, log) {
  for (const item of definition.files) {
    const source = path.join(baseDir, item.source);
    if (!isInside(source, baseDir) || isInside(source, path.join(baseDir, 'releases'))) throw new Error(`Invalid file source ${item.source}`);
    if (!fsSync.existsSync(source) && item.seed && liveRoot) {
      const live = path.join(liveRoot, item.path);
      const stat = await fs.lstat(live).catch(() => null);
      if (stat?.isFile()) {
        await fs.mkdir(path.dirname(source), { recursive: true });
        if (item.private) await writePrivate(source, await fs.readFile(live));
        else await fs.copyFile(live, source, fsSync.constants.COPYFILE_EXCL);
        log(`Seeded ${item.source} from the live site's ${item.path}`);
      }
    }
    if (!fsSync.existsSync(source)) throw new Error(`Persistent file ${item.source} is missing under ${baseDir}`);
    const destination = path.join(release, item.path);
    await fs.mkdir(path.dirname(destination), { recursive: true });
    if (item.private) {
      await restrictFile(source);
      await writePrivate(destination, await fs.readFile(source));
    } else {
      await fs.copyFile(source, destination);
    }
  }
  if (definition.files.length) log(`Placed ${definition.files.length} persistent file(s) in the release`);
}

// Fills empty shared targets once from the live site's real folders (never from links), right before the switch.
async function seedShared(definition, baseDir, liveRoot, log) {
  if (!liveRoot) return;
  for (const item of definition.shared) {
    if (!item.seed) continue;
    const target = path.join(baseDir, item.target);
    const existing = await fs.readdir(target).catch(() => []);
    if (existing.length) continue;
    const live = path.join(liveRoot, item.path);
    const stat = await fs.lstat(live).catch(() => null);
    if (!stat?.isDirectory() || stat.isSymbolicLink()) continue;
    if (!(await fs.readdir(live)).length) continue;
    await fs.mkdir(target, { recursive: true });
    await fs.cp(live, target, { recursive: true, errorOnExist: false, force: false, verbatimSymlinks: true,
      filter: async src => !(await fs.lstat(src)).isSymbolicLink() });
    log(`Seeded shared ${item.target} from the live site's ${item.path}`);
  }
}

async function sameFiles(a, b, files) {
  for (const file of files) {
    try {
      const [left, right] = await Promise.all([fs.readFile(path.join(a, file)), fs.readFile(path.join(b, file))]);
      if (!left.equals(right)) return false;
    } catch { return false; }
  }
  return true;
}

async function removeRelease(dir, definition) {
  // Remove shared junctions first so a recursive delete can never reach persistent data.
  for (const item of definition.shared) {
    const link = path.join(dir, item.path);
    const stat = await fs.lstat(link).catch(() => null);
    if (stat?.isSymbolicLink()) await fs.rmdir(link).catch(() => fs.unlink(link));
  }
  await fs.rm(dir, { recursive: true, force: true, maxRetries: 3 });
}

async function pruneReleases(definition, releasesDir, keep, log) {
  const entries = await fs.readdir(releasesDir, { withFileTypes: true });
  const names = entries.filter(entry => entry.isDirectory() && RELEASE_NAME.test(entry.name)).map(entry => entry.name).sort().reverse();
  const protectedNames = new Set(keep.filter(Boolean).map(dir => path.basename(dir).toLowerCase()));
  let kept = 0;
  for (const name of names) {
    if (protectedNames.has(name.toLowerCase())) continue;
    if (kept + protectedNames.size < definition.keepReleases) { kept++; continue; }
    try {
      await removeRelease(path.join(releasesDir, name), definition);
      log(`Removed old release ${name}`);
    } catch (error) {
      log(`WARNING: could not remove old release ${name}: ${error.message}`);
    }
  }
}

// Releases left by failed or interrupted deployments. One that later served as the previous release of a
// successful deployment is a real rollback target, so it stays under the normal keepReleases rule.
async function failedReleases(siteId, releasesDir) {
  const records = await Deployment.find({ site: siteId, status: { $in: ['failed', 'success'] } })
    .select('status releasePath previousPath').lean();
  const names = (status, field) => records.filter(item => item.status === status && item[field])
    .map(item => releaseOf(item[field], releasesDir)).filter(Boolean).map(dir => path.basename(dir));
  const used = new Set([...names('success', 'releasePath'), ...names('success', 'previousPath')].map(name => name.toLowerCase()));
  return [...new Set(names('failed', 'releasePath'))].filter(name => !used.has(name.toLowerCase()));
}

async function removeFailedReleases(definition, releasesDir, failed, keep, log) {
  const protectedNames = new Set(keep.filter(Boolean).map(dir => path.basename(dir).toLowerCase()));
  for (const name of failed) {
    const dir = path.join(releasesDir, name);
    if (!RELEASE_NAME.test(name) || protectedNames.has(name.toLowerCase()) || !fsSync.existsSync(dir)) continue;
    try {
      await removeRelease(dir, definition);
      log(`Removed failed release ${name}`);
    } catch (error) { log(`WARNING: could not remove failed release ${name}: ${error.message}`); }
  }
}

// Runs before the shared folders are linked, so only files of this release can be deleted.
async function cleanBuildOutput(definition, release, log) {
  for (const item of definition.cleanup || []) {
    const target = path.join(release, item);
    if (!fsSync.existsSync(target)) continue;
    try {
      await fs.rm(target, { recursive: true, force: true, maxRetries: 3 });
      log(`Removed build output ${item}`);
    } catch (error) { log(`WARNING: could not remove build output ${item}: ${error.message}`); }
  }
}

function checkHealth(health, redact) {
  const url = new URL(health.url);
  const client = url.protocol === 'https:' ? https : http;
  return new Promise(resolve => {
    const request = client.request({
      hostname: health.address, port: url.port || (url.protocol === 'https:' ? 443 : 80), path: url.pathname + url.search,
      method: 'GET', agent: false,
      headers: { ...(health.headers || {}), Host: url.host, 'Cache-Control': 'no-cache', 'User-Agent': 'DeploymentTool-Pipeline' },
      ...(url.protocol === 'https:' && { servername: url.hostname }), signal: AbortSignal.timeout(20000),
    }, response => {
      let body = '';
      response.setEncoding('utf8');
      response.on('data', chunk => { if (body.length < 200000) body += chunk; });
      response.on('end', () => {
        const ok = response.statusCode === health.status && (!health.contains || body.includes(health.contains));
        resolve({ ok, detail: `HTTP ${response.statusCode}${ok ? '' : ' ' + redact(body.replace(/\s+/g, ' ').slice(0, 160))}` });
      });
    });
    request.on('error', error => resolve({ ok: false, detail: error.code || error.message }));
    request.end();
  });
}

async function waitForHealth(health, log, redact) {
  const until = Date.now() + health.timeoutSeconds * 1000;
  let last;
  do {
    last = await checkHealth(health, redact);
    if (last.ok) { log(`Health check passed: ${health.url} (${last.detail})`); return; }
    await new Promise(resolve => setTimeout(resolve, 3000));
  } while (Date.now() < until);
  throw new Error(`Health check failed after ${health.timeoutSeconds}s: ${last.detail}`);
}

/* ---------- Runner ---------- */

function substitute(value, vars) {
  return value.replace(/\{(release|baseDir|commit|sha7|branch|site|timestamp|previousRelease|pipelinesDir)\}/g, (_, key) => vars[key] ?? '');
}

async function runStep(step, context) {
  const { vars, env, log, redact } = context;
  const cwd = path.join(vars.release, step.cwd || '.');
  if (!isInside(cwd, vars.release) && cwd.toLowerCase() !== vars.release.toLowerCase()) throw new Error('Step directory is outside the release');
  const args = step.args.map(arg => substitute(arg, vars));
  const stepEnv = { ...env };
  for (const [name, value] of Object.entries(step.env)) stepEnv[name] = substitute(value, vars);
  let file = step.run ? substitute(step.run, vars) : path.join(windows, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  let fileArgs = args;
  if (step.powershell) {
    const script = path.join(vars.pipelinesDir, step.powershell);
    fileArgs = ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script, ...args];
  }
  const started = Date.now();
  log(`▶ ${step.name}`);
  const tail = [];
  const code = await runProcess(file, fileArgs, {
    cwd, env: stepEnv, timeoutMs: step.timeoutMinutes * 60000,
    onLine: line => {
      const clean = redact(line).slice(0, 2000);
      tail.push(clean);
      if (tail.length > 40) tail.shift();
      context.output(clean);
    },
  }).catch(error => { throw new Error(`${step.name} could not run: ${redact(error.message)}`); });
  if (code !== 0) {
    if (context.truncated()) for (const line of tail) log('  | ' + line);
    throw new Error(`${step.name} failed with exit code ${code}`);
  }
  log(`✔ ${step.name} (${Math.round((Date.now() - started) / 1000)}s)`);
}

/* ---------- Windows services ---------- */

function serviceTargets(definition, release) {
  return definition.services.map(item => ({
    name: item.name, timeoutSeconds: item.stopTimeoutSeconds,
    application: path.join(release, item.application), directory: path.join(release, item.directory || '.'),
  }));
}

// Puts every service back on the program and folder it ran before, and starts the ones that were running.
async function restoreServices(previous, definition, log) {
  const settings = Object.fromEntries(definition.services.map(item => [item.name.toLowerCase(), item]));
  const all = previous.map(item => ({ name: item.name, timeoutSeconds: settings[item.name.toLowerCase()].stopTimeoutSeconds }));
  await invoke('services.ps1', { action: 'stop', services: all }, { timeout: 15 * 60000 });
  await invoke('services.ps1', {
    action: 'configure', restore: true,
    services: previous.map(item => ({ name: item.name, application: item.application, directory: item.directory })),
  });
  const running = previous.filter(item => item.state === 'Running')
    .map(item => ({ name: item.name, timeoutSeconds: settings[item.name.toLowerCase()].startTimeoutSeconds }));
  if (running.length) await invoke('services.ps1', { action: 'start', services: running }, { timeout: 15 * 60000 });
  log(`Services restored to their previous program and folder: ${previous.map(item => item.name).join(', ')}`);
}

async function runPipeline(deployment, site, definition, log, update) {
  if (isProtected(site.name, site.appPoolName || '')) throw new Error('This IIS site or pool is protected');
  const branch = deployment.branch || definition.defaultBranch;
  gitRef.parse(branch);
  if (!branchMatches(definition.branches, branch)) throw new Error(`Branch ${branch} is not allowed by the pipeline`);

  const baseDir = path.resolve(definition.baseDir);
  const releasesDir = path.join(baseDir, 'releases');
  let lines = 0;
  let truncated = false;
  const output = line => {
    if (++lines <= MAX_LOG_LINES) return log('  ' + line);
    if (!truncated) { truncated = true; log('  … output truncated; the last lines of a failing step are shown below'); }
  };

  await update({ stage: 'inspect' });
  const linkPath = definition.link ? path.join(baseDir, definition.link) : '';
  const iis = await invoke('pipeline.ps1', {
    action: 'inspect', site: site.name, withEnvironment: definition.environment.fromAppPool,
    ...(linkPath && { link: { path: linkPath, baseDir } }),
  });
  const previousLink = linkPath ? iis.linkTarget || '' : '';
  const linkSwitch = (expected, target) => linkPath ? { link: { path: linkPath, baseDir, expected, target } } : {};
  if (site.appPoolName && iis.appPoolName.toLowerCase() !== site.appPoolName.toLowerCase()) {
    throw new Error('The IIS site pool does not match the registered pool');
  }
  if (isProtected(site.name, iis.appPoolName)) throw new Error('This IIS site or pool is protected');
  const poolEnv = iis.environment || {};
  const redact = redactor({ ...poolEnv, ...definition.environment.variables });
  log(`Pipeline ${definition.file}: site ${iis.site}, pool ${iis.appPoolName}, currently serving ${iis.physicalPath}`);
  if (linkPath) log(`Release link ${linkPath} currently points to ${previousLink || '(nothing)'}`);
  // Checked before anything is built: each service exists, is hosted by NSSM and does not run as LocalSystem.
  const previousServices = definition.services.length
    ? (await invoke('services.ps1', { action: 'inspect', services: definition.services.map(item => item.name) })).services
    : [];
  for (const item of previousServices) log(`Service ${item.name} (${item.account}, ${item.state}) runs ${item.application} in ${item.directory}`);

  await update({ stage: 'fetch' });
  log(`Fetching ${definition.repository} (${branch})`);
  const { commit, repoInfo } = await withLock(mirrorDir(definition), async () => {
    const info = await fetchMirror(definition, redact);
    return { repoInfo: info, commit: await resolveCommit(info, branch, deployment.commit, { requireTip: Boolean(deployment.github?.key) }) };
  });
  const sha7 = commit.slice(0, 7);
  log(`Deploying ${branch} @ ${commit}`);

  const releaseName = `${timestamp()}-${sha7}`;
  const release = path.join(releasesDir, releaseName);
  const currentRelease = releaseOf(iis.physicalPath, releasesDir);
  const target = definition.serve ? path.join(release, definition.serve) : release;
  // Free disk space before the build needs it. Anything IIS, the link or a service uses now is kept.
  const inUse = [currentRelease, releaseOf(previousLink, releasesDir),
    ...previousServices.flatMap(item => [item.directory, item.application]).filter(Boolean).map(item => releaseOf(item, releasesDir))];
  try {
    await removeFailedReleases(definition, releasesDir, await failedReleases(site._id, releasesDir), inUse, log);
    if (fsSync.existsSync(releasesDir)) await pruneReleases(definition, releasesDir, inUse, log);
  } catch (error) { log('WARNING: cleanup before the build failed: ' + error.message); }
  await update({ stage: 'export', releasePath: target, previousPath: iis.physicalPath, resolvedCommit: commit });
  await fs.mkdir(release, { recursive: true });
  let activated = false;
  let servicesTouched = false;
  let migrated = false;
  try {
    const archive = path.join(workDir(), 'tmp', `${releaseName}.tar`);
    await fs.mkdir(path.dirname(archive), { recursive: true });
    await withLock(repoInfo.dir, () => git(['-C', repoInfo.dir, 'archive', '--format=tar', '-o', archive, commit],
      { env: repoInfo.env, redact: repoInfo.redact }));
    try {
      await execFileAsync(path.join(windows, 'System32', 'tar.exe'), ['-xf', archive, '-C', release], { windowsHide: true, timeout: 600000 });
    } finally { await fs.rm(archive, { force: true }); }
    log(`Exported ${sha7} to ${release}`);

    for (const file of definition.forbiddenFiles) {
      if (fsSync.existsSync(path.join(release, file))) throw new Error(`The repository contains forbidden file ${file}`);
    }
    const liveRoot = currentRelease ? null : liveRootOf(iis.physicalPath, definition.serve);
    await placeFiles(definition, baseDir, release, currentRelease || liveRoot, log);

    const reused = new Set();
    for (const item of definition.reuse) {
      const source = currentRelease && path.join(currentRelease, item.path);
      if (!source || !fsSync.existsSync(source) || !await sameFiles(currentRelease, release, item.whenUnchanged)) {
        log(`Not reusing ${item.path}: ${currentRelease ? 'inputs changed' : 'no previous release'}`);
        continue;
      }
      await update({ stage: 'reuse' });
      const result = await runProcess(path.join(windows, 'System32', 'robocopy.exe'),
        [source, path.join(release, item.path), '/E', '/SL', '/XJ', '/MT:8', '/R:1', '/W:1', '/NFL', '/NDL', '/NJH', '/NJS', '/NP'],
        { cwd: release, env: baseEnvironment(), timeoutMs: 30 * 60000, onLine: () => {} });
      if (result >= 8) throw new Error(`Copying ${item.path} from the previous release failed (robocopy ${result})`);
      reused.add(item.path.toLowerCase());
      log(`Reused ${item.path} from ${path.basename(currentRelease)} (${item.whenUnchanged.join(', ')} unchanged)`);
    }

    const vars = {
      release, baseDir, commit, sha7, branch, site: site.name, timestamp: releaseName.slice(0, 15),
      previousRelease: currentRelease || '', pipelinesDir: pipelinesDir(),
    };
    const env = {
      ...baseEnvironment(), ...poolEnv,
      ...Object.fromEntries(Object.entries(definition.environment.variables).map(([name, value]) => [name, substitute(value, vars)])),
      DT_RELEASE: release, DT_COMMIT: commit, DT_BRANCH: branch, DT_SITE: site.name, DT_BASE_DIR: baseDir,
      DT_PREVIOUS_RELEASE: currentRelease || '',
    };
    const context = { vars, env, log, redact, output, truncated: () => truncated };

    await update({ stage: 'build' });
    for (const step of definition.steps) {
      if (step.skipIfReused && reused.has(step.skipIfReused.toLowerCase())) { log(`↷ ${step.name} (skipped, ${step.skipIfReused} reused)`); continue; }
      await runStep(step, context);
    }
    for (const file of definition.requiredFiles) {
      if (!fsSync.existsSync(path.join(release, file))) throw new Error(`Build output is missing ${file}`);
    }
    await cleanBuildOutput(definition, release, log);

    await update({ stage: 'prepare' });
    await seedShared(definition, baseDir, liveRoot, log);
    await invoke('pipeline.ps1', {
      action: 'prepare', release, baseDir, appPoolName: iis.appPoolName, serveDir: target,
      shared: definition.shared.map(item => ({ link: item.path, target: item.target })), writable: definition.writable,
      readers: [...new Set(previousServices.map(item => item.account))],
      privateFiles: definition.files.filter(item => item.private).map(item => item.path),
    }, { timeout: 20 * 60000 });
    log(`Linked shared folders and granted the application pool${previousServices.length ? ' and the service accounts' : ''} access`);

    if (previousServices.length) {
      await update({ stage: 'stop-services' });
      servicesTouched = true;
      await invoke('services.ps1', { action: 'stop', services: serviceTargets(definition, release) }, { timeout: 15 * 60000 });
      log(`Stopped ${definition.services.map(item => item.name).join(', ')}`);
    }
    if (definition.migrate.length) {
      await update({ stage: 'migrate' });
      migrated = true;
      for (const step of definition.migrate) await runStep(step, context);
    }
    if (previousServices.length) {
      await update({ stage: 'start-services' });
      await invoke('services.ps1', { action: 'configure', baseDir, services: serviceTargets(definition, release) });
      await invoke('services.ps1', {
        action: 'start', services: definition.services.map(item => ({ name: item.name, timeoutSeconds: item.startTimeoutSeconds })),
      }, { timeout: 15 * 60000 });
      log(`Started ${definition.services.map(item => item.name).join(', ')} from ${release}`);
    }

    await update({ stage: 'activate' });
    await invoke('pipeline.ps1', {
      action: 'activate', site: site.name, appPoolName: iis.appPoolName, expected: iis.physicalPath, path: target,
      ...linkSwitch(previousLink, release),
    });
    activated = true;
    if (linkPath) log(`Pointed ${linkPath} to ${release}`);
    log(`Switched ${site.name} to ${target} and recycled ${iis.appPoolName}`);

    await update({ stage: 'verify' });
    if (definition.health) await waitForHealth(definition.health, log, redact);
    for (const step of definition.verify) await runStep(step, context);
  } catch (error) {
    if (migrated) log('WARNING: migrate steps ran and are not undone; the previous release runs against the migrated state');
    if (!activated) {
      if (servicesTouched) {
        log('ERROR: ' + error.message);
        await update({ stage: 'rollback' });
        try { await restoreServices(previousServices, definition, log); } catch (restoreError) {
          log('CRITICAL: restoring the services failed: ' + restoreError.message + ' - inspect them now');
          throw new Error('Deployment failed and the services could not be restored: ' + error.message);
        }
      }
      await removeRelease(release, definition).catch(() => log(`WARNING: could not remove failed release ${releaseName}`));
      throw error;
    }
    log('ERROR: ' + error.message);
    if (!definition.rollbackOnFailure) throw new Error('Deployment failed after activation; rollback is disabled for this pipeline');
    await update({ stage: 'rollback' });
    log(`Rolling back to ${iis.physicalPath}`);
    try {
      if (servicesTouched) await restoreServices(previousServices, definition, log);
      await invoke('pipeline.ps1', {
        action: 'activate', site: site.name, appPoolName: iis.appPoolName, expected: target, path: iis.physicalPath,
        ...linkSwitch(release, previousLink),
      });
      if (definition.health) await waitForHealth(definition.health, log, redact);
      await update({ rolledBack: true });
      log('Rollback completed; the previous release is serving again');
      await removeRelease(release, definition).then(() => log(`Removed failed release ${releaseName}`))
        .catch(() => log(`WARNING: could not remove failed release ${releaseName}; the next deployment retries`));
    } catch (rollbackError) {
      log('CRITICAL: rollback failed: ' + rollbackError.message + ' — inspect the IIS site now');
    }
    throw new Error('Deployment failed and was rolled back: ' + error.message);
  }

  await update({ stage: 'cleanup' });
  await Site.updateOne({ _id: site._id }, { physicalPath: target, lastDeployedAt: new Date(), lastDeployedRef: `${branch}@${sha7}` });
  // The release the link pointed to is the rollback target of the link, so it is kept like the previous release.
  await pruneReleases(definition, releasesDir, [release, currentRelease, releaseOf(previousLink, releasesDir)], log).catch(error => log('WARNING: release cleanup failed: ' + error.message));
  await update({ stage: 'done' });
  log(`Deployment of ${branch} @ ${sha7} completed`);
  return commit;
}

async function pipelineRefs({ id, branch }) {
  const site = await Site.findById(id).select('name').lean();
  if (!site) throw new Error('Site not found');
  const definition = await pipelineForSite(site.name);
  if (!definition) throw new Error('This site has no release pipeline');
  if (branch) gitRef.parse(branch);
  return listRefs(definition, branch);
}

module.exports = {
  runPipeline, pipelineRefs, listRefs, resolveCommit, fetchMirror, releaseOf, pruneReleases, removeFailedReleases, cleanBuildOutput, redactor, quoteCmd,
  substitute, timestamp, runProcess, RELEASE_NAME, liveRootOf, placeFiles, seedShared, GIT_FLAGS, serviceTargets, checkHealth,
};
