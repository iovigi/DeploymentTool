const simpleGit = require('simple-git');
const fs = require('fs');

async function isGitRepo(dir) {
  return fs.existsSync(`${dir}/.git`);
}

async function cloneOrFetch(repoUrl, dir, onLog) {
  const git = simpleGit({ baseDir: dir.includes('/') || dir.includes('\\') ? undefined : undefined });

  if (await isGitRepo(dir)) {
    onLog('Repository exists, fetching all refs...');
    const g = simpleGit(dir);
    await g.fetch(['--all', '--tags', '--prune']);
    onLog('Fetch complete.');
    return g;
  } else {
    onLog(`Cloning ${repoUrl} into ${dir}...`);
    fs.mkdirSync(dir, { recursive: true });
    await simpleGit().clone(repoUrl, dir);
    onLog('Clone complete.');
    return simpleGit(dir);
  }
}

async function checkout(repoDir, ref, onLog) {
  const g = simpleGit(repoDir);
  onLog(`Checking out ${ref}...`);
  await g.checkout(ref);
  const log = await g.log(['-1', '--format=%H %s']);
  const commit = log.latest ? `${log.latest.hash.slice(0, 8)} ${log.latest.message}` : ref;
  onLog(`HEAD is now at ${commit}`);
  return log.latest ? log.latest.hash : ref;
}

async function getRemoteRefs(repoUrl) {
  const g = simpleGit();
  const result = await g.listRemote(['--heads', '--tags', repoUrl]);
  const lines = result.trim().split('\n').filter(Boolean);
  const refs = [];
  for (const line of lines) {
    const [hash, refPath] = line.split('\t');
    if (!refPath) continue;
    if (refPath.startsWith('refs/heads/')) {
      refs.push({ type: 'branch', name: refPath.replace('refs/heads/', ''), hash });
    } else if (refPath.startsWith('refs/tags/') && !refPath.endsWith('^{}')) {
      refs.push({ type: 'tag', name: refPath.replace('refs/tags/', ''), hash });
    }
  }
  return refs;
}

async function getCurrentCommit(repoDir) {
  try {
    const g = simpleGit(repoDir);
    const log = await g.log(['-1']);
    return log.latest ? log.latest.hash : null;
  } catch {
    return null;
  }
}

module.exports = { cloneOrFetch, checkout, getRemoteRefs, getCurrentCommit, isGitRepo };
