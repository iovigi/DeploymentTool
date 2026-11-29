const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const fs = require('node:fs/promises');
const path = require('node:path');
const { repo, gitRef } = require('./management.service');
const { localEnvironment } = require('../worker/windows');

const exec = promisify(execFile);

function gitEnvironment() {
  const env = { ...localEnvironment(), GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'Never' };
  for (const name of ['HOME', 'XDG_CONFIG_HOME', 'https_proxy', 'HTTPS_PROXY', 'http_proxy', 'HTTP_PROXY',
    'all_proxy', 'ALL_PROXY', 'no_proxy', 'NO_PROXY', 'SSL_CERT_FILE', 'SSL_CERT_DIR']) {
    if (process.env[name]) env[name] = process.env[name];
  }
  return env;
}

async function git(args, cwd, action) {
  try {
    const { stdout } = await exec(process.env.GIT_EXECUTABLE || 'git', [
      '-c', 'core.hooksPath=NUL', '-c', 'protocol.allow=never', '-c', 'protocol.https.allow=always',
      '-c', 'submodule.recurse=false', '-c', 'http.followRedirects=false', '-c', 'core.symlinks=false', ...args,
    ], {
      cwd, timeout: 90000, windowsHide: true, maxBuffer: 1024 * 1024,
      env: gitEnvironment(),
    });
    return stdout.trim();
  } catch {
    throw new Error(`Git could not ${action}. Verify the repository, ref and local Git credentials.`);
  }
}

async function cloneOrFetch(url, dir, log, { branch } = {}) {
  repo.parse(url);
  const marker = await fs.lstat(path.join(dir, '.git')).catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return null;
  });
  if (marker) {
    if (!marker.isDirectory() || marker.isSymbolicLink()) throw new Error('Unexpected Git metadata directory');
    const remote = await git(['remote', 'get-url', 'origin'], dir, 'read the origin URL');
    if (remote !== url) throw new Error('The existing checkout belongs to another Git repository');
    if (branch) {
      gitRef.parse(branch);
      log(`Fetching GitHub Actions branch ${branch}`);
      await git(['fetch', '--no-tags', 'origin', `+refs/heads/${branch}:refs/remotes/origin/${branch}`], dir, 'fetch the tested branch');
    } else {
      log('Fetching branches and tags');
      await git(['fetch', '--prune', '--tags', 'origin'], dir, 'fetch');
    }
  } else {
    log('Cloning repository');
    await git(['clone', '--no-checkout', '--', url, dir], undefined, 'clone');
  }
}

async function checkout(dir, ref, log) {
  gitRef.parse(ref);
  const candidates = ref.startsWith('refs/heads/') ? ['refs/remotes/origin/' + ref.slice(11)] :
    ref.startsWith('refs/') ? [ref] : ['refs/remotes/origin/' + ref, 'refs/tags/' + ref, ref];
  let commit;
  for (const candidate of candidates) {
    try {
      commit = await git(['rev-parse', '--verify', '--end-of-options', candidate + '^{commit}'], dir, 'resolve the ref');
      if (/^[a-f0-9]{40,64}$/.test(commit)) break;
    } catch { commit = undefined; }
  }
  if (!commit || !/^[a-f0-9]{40,64}$/.test(commit)) throw new Error('Git ref was not found');
  await git(['checkout', '--detach', commit], dir, 'check out the commit');
  log(`Checked out ${commit}`);
  return commit;
}

async function checkoutVerifiedWorkflow(dir, branch, commit, log, beforeCheckout) {
  const current = await git(['rev-parse', '--verify', '--end-of-options', `refs/remotes/origin/${branch}^{commit}`],
    dir, 'resolve the GitHub Actions branch');
  if (current !== commit) {
    throw new Error('The tested commit is no longer at the configured branch tip; deploy a successful run for the current tip');
  }
  await beforeCheckout();
  await git(['checkout', '--detach', commit], dir, 'check out the tested GitHub commit');
  const checkedOut = await git(['rev-parse', '--verify', 'HEAD'], dir, 'verify the checked-out commit');
  if (checkedOut !== commit) throw new Error('The checkout did not match the tested GitHub commit');
  log(`Checked out tested commit ${commit}`);
  return commit;
}

async function getRemoteRefs(url) {
  repo.parse(url);
  const result = await git(['ls-remote', '--heads', '--tags', '--refs', '--', url], undefined, 'list remote refs');
  return result.split('\n').filter(Boolean).map(line => {
    const [hash, ref] = line.trim().split('\t');
    const type = ref.startsWith('refs/heads/') ? 'branch' : 'tag';
    return { type, name: ref.replace(/^refs\/(heads|tags)\//, ''), hash };
  });
}

module.exports = { cloneOrFetch, checkout, checkoutVerifiedWorkflow, getRemoteRefs };
