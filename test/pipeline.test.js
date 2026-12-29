const { test } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { parsePipeline, branchMatches, summarize, loadPipelines } = require('../src/services/pipeline.schema');
const pipeline = require('../src/worker/pipeline');

const templatesDir = path.join(__dirname, '..', 'pipelines', 'templates');
const base = {
  site: 'Demo', repository: 'https://github.com/example/demo.git', baseDir: 'C:\\Sites\\Demo',
};
const valid = overrides => JSON.stringify({ ...base, ...overrides });

test('every bundled template is a valid pipeline once filled in', () => {
  const values = {
    __SITE__: 'demo.example.com', __REPOSITORY__: base.repository, __BRANCH__: 'main', __BASE_DIR__: base.baseDir,
    __HEALTH_URL__: 'http://demo.example.com/', __CREDENTIAL__: 'github-example',
  };
  const files = fs.readdirSync(templatesDir).filter(file => file.endsWith('.json'));
  assert.ok(files.length >= 4);
  for (const file of files) {
    const text = fs.readFileSync(path.join(templatesDir, file), 'utf8')
      .replace(/__[A-Z_]+__/g, key => JSON.stringify(values[key]).slice(1, -1));
    const definition = parsePipeline(text, file);
    assert.equal(definition.site, 'demo.example.com', file);
    assert.ok(definition.health.url.startsWith('http://'), file);
  }
});

test('pipeline validation rejects unsafe paths and ambiguous steps', () => {
  assert.equal(parsePipeline(valid({})).defaultBranch, 'main');
  const bad = [
    { baseDir: 'C:\\' }, { baseDir: 'relative\\dir' }, { baseDir: 'C:\\Windows\\Temp\\x' },
    { repository: 'http://github.com/example/demo.git' }, { repository: 'https://user:pass@github.com/x.git' },
    { shared: [{ path: '..\\escape', target: 'data' }] }, { shared: [{ path: 'C:\\abs', target: 'data' }] },
    { writable: ['a/../../b'] }, { serve: '../up' },
    { steps: [{ name: 'Both', run: 'npm.cmd', powershell: 'x.ps1' }] }, { steps: [{ name: 'Neither' }] },
    { steps: [{ name: 'Path script', powershell: '..\\x.ps1' }] },
    { steps: [{ name: 'Newline', run: 'node.exe', args: ['a\nb'] }] },
    { branches: ['main'], defaultBranch: 'develop' }, { credential: 'Bad Name' },
  ];
  for (const overrides of bad) {
    assert.throws(() => parsePipeline(valid(overrides)), undefined, JSON.stringify(overrides));
  }
  assert.throws(() => parsePipeline('{not json'), /invalid JSON/);
});

test('branch patterns allow wildcards within one path segment', () => {
  assert.ok(branchMatches(['*'], 'feature/x'));
  assert.ok(branchMatches(['main', 'release/*'], 'release/2026.12'));
  assert.ok(!branchMatches(['release/*'], 'release/a/b'));
  assert.ok(!branchMatches(['main'], 'main2'));
  assert.ok(!branchMatches(['ma.n'], 'main'));
});

test('summary exposes step names but not commands, arguments or variables', () => {
  const definition = parsePipeline(valid({
    environment: { fromAppPool: true, variables: { API_TOKEN: 'secret-value' } },
    steps: [{ name: 'Build', run: 'npm.cmd', args: ['run', 'build', '--token=secret-value'] }],
  }));
  const text = JSON.stringify(summarize({ ...definition, file: 'demo.json' }));
  assert.ok(text.includes('Build'));
  assert.ok(!text.includes('secret-value') && !text.includes('npm.cmd'));
});

test('loadPipelines reports invalid files and duplicate sites without executing anything', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dt-pipelines-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, 'a.json'), valid({}));
  fs.writeFileSync(path.join(dir, 'b.json'), valid({ site: 'demo' }));
  fs.writeFileSync(path.join(dir, 'c.json'), '{"site": 1}');
  fs.writeFileSync(path.join(dir, 'notes.txt'), 'ignored');
  const { valid: ok, invalid } = await loadPipelines(dir);
  assert.equal(ok.size, 1);
  assert.equal(invalid.length, 2);
  assert.ok(invalid.some(item => /another pipeline/.test(item.error)));
});

test('redaction masks secret-looking variables and long values only', () => {
  const redact = pipeline.redactor({ NODE_ENV: 'production', MONGODB_URI: 'mongodb://u:p@h/db', SESSION_SECRET: 'abcdef123', LONG: 'x'.repeat(30) });
  assert.equal(redact('NODE_ENV=production uri=mongodb://u:p@h/db s=abcdef123 l=' + 'x'.repeat(30)), 'NODE_ENV=production uri=*** s=*** l=***');
});

test('cmd quoting refuses characters cmd.exe would expand', () => {
  assert.equal(pipeline.quoteCmd('run'), 'run');
  assert.equal(pipeline.quoteCmd('C:\\a b\\c'), '"C:\\a b\\c"');
  assert.throws(() => pipeline.quoteCmd('a"b'));
  assert.throws(() => pipeline.quoteCmd('%PATH%'));
});

test('placeholders and release paths', () => {
  assert.equal(pipeline.substitute('{release}\\x {sha7} {unknown}', { release: 'C:\\r', sha7: 'abc1234' }), 'C:\\r\\x abc1234 {unknown}');
  const releases = 'C:\\Sites\\Demo\\releases';
  assert.equal(pipeline.releaseOf(releases + '\\20261213-002957-355d68a\\publish', releases), releases + '\\20261213-002957-355d68a');
  assert.equal(pipeline.releaseOf(releases + '\\manual-copy', releases), null);
  assert.equal(pipeline.releaseOf('C:\\Projects\\Demo', releases), null);
  assert.match(pipeline.timestamp(new Date(2026, 0, 2, 3, 4, 5)), /^20260102-030405$/);
});

test('commit resolution requires the commit to be on the selected branch', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dt-git-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=f@example.test', ...args], { cwd: dir, encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main');
  git('commit', '--allow-empty', '-qm', 'one');
  const first = git('rev-parse', 'HEAD');
  git('commit', '--allow-empty', '-qm', 'two');
  const tip = git('rev-parse', 'HEAD');
  git('checkout', '-q', '-b', 'side', first);
  git('commit', '--allow-empty', '-qm', 'side');
  const side = git('rev-parse', 'HEAD');
  const repoInfo = { dir: path.join(dir, '.git'), env: process.env, redact: text => text };
  assert.equal(await pipeline.resolveCommit(repoInfo, 'main'), tip);
  assert.equal(await pipeline.resolveCommit(repoInfo, 'main', tip, { requireTip: true }), tip);
  await assert.rejects(pipeline.resolveCommit(repoInfo, 'main', first, { requireTip: true }), /no longer the tip/);
  assert.equal(await pipeline.resolveCommit(repoInfo, 'main', first.slice(0, 8)), first);
  await assert.rejects(pipeline.resolveCommit(repoInfo, 'main', side), /not on branch main/);
  await assert.rejects(pipeline.resolveCommit(repoInfo, 'missing'), /was not found/);
  await assert.rejects(pipeline.resolveCommit(repoInfo, 'main', 'deadbeef'), /was not found/);
});

test('releases are byte-exact exports even when Git converts line endings system-wide', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dt-eol-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=f@example.test', ...args], { cwd: dir, encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(dir, 'index.html'), '<p>one</p>\n<p>two</p>\n');
  git('-c', 'core.autocrlf=false', 'add', 'index.html');
  git('commit', '-qm', 'lf file');
  // Simulate Git for Windows with core.autocrlf=true in its system configuration.
  const env = { ...process.env, GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'core.autocrlf', GIT_CONFIG_VALUE_0: 'true' };
  const archive = (flags) => execFileSync('git', [...flags, 'archive', '--format=tar', 'HEAD', 'index.html'], { cwd: dir, env });
  // git archive starts with a pax header carrying the commit id; find the file data instead of assuming an offset.
  const content = tar => { const text = tar.toString('latin1'); const start = text.indexOf('<p>one</p>'); return text.slice(start, start + 24).replace(/\0+$/, ''); };
  assert.match(content(archive([])), /\r\n/, 'without the flag git archive rewrites LF to CRLF');
  assert.equal(content(archive(pipeline.GIT_FLAGS)), '<p>one</p>\n<p>two</p>\n');
});

test('release cleanup keeps the newest releases and never follows shared junctions', { skip: process.platform !== 'win32' }, async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dt-releases-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const releases = path.join(dir, 'releases');
  const data = path.join(dir, 'data', 'uploads');
  fs.mkdirSync(data, { recursive: true });
  fs.writeFileSync(path.join(data, 'keep.txt'), 'persistent');
  const names = ['20260101-000000-aaaaaaa', '20260102-000000-bbbbbbb', '20260103-000000-ccccccc', '20260104-000000-ddddddd', '20260105-000000-eeeeeee'];
  for (const name of names) {
    fs.mkdirSync(path.join(releases, name, 'public'), { recursive: true });
    fs.symlinkSync(data, path.join(releases, name, 'public', 'uploads'), 'junction');
  }
  fs.mkdirSync(path.join(releases, 'not-a-release'));
  const definition = { keepReleases: 3, shared: [{ path: 'public/uploads', target: 'data/uploads' }] };
  const logs = [];
  // The active release is an old one (after a rollback): it must survive along with the newest.
  await pipeline.pruneReleases(definition, releases, [path.join(releases, names[4]), path.join(releases, names[0])], line => logs.push(line));
  assert.deepEqual(fs.readdirSync(releases).sort(), [names[0], names[3], names[4], 'not-a-release'].sort());
  assert.equal(fs.readFileSync(path.join(data, 'keep.txt'), 'utf8'), 'persistent');
  assert.equal(logs.length, 2);
});

test('failed releases and build output are removed without touching live releases or shared data', { skip: process.platform !== 'win32' }, async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dt-failed-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const releases = path.join(dir, 'releases');
  const data = path.join(dir, 'data');
  fs.mkdirSync(data);
  fs.writeFileSync(path.join(data, 'keep.txt'), 'persistent');
  const names = ['20260101-000000-aaaaaaa', '20260102-000000-bbbbbbb', '20260103-000000-ccccccc'];
  for (const name of names) {
    fs.mkdirSync(path.join(releases, name, '.next', 'cache', 'webpack'), { recursive: true });
    fs.mkdirSync(path.join(releases, name, '.next', 'cache', 'images'));
    fs.symlinkSync(data, path.join(releases, name, 'uploads'), 'junction');
  }
  const definition = { shared: [{ path: 'uploads', target: 'data' }], cleanup: ['.next/cache/webpack', 'absent'] };
  const live = path.join(releases, names[1]);
  await pipeline.removeFailedReleases(definition, releases, [names[0], names[1], '..', 'gone'], [live, null], () => {});
  assert.deepEqual(fs.readdirSync(releases).sort(), [names[1], names[2]]);
  await pipeline.cleanBuildOutput(definition, live, () => {});
  assert.deepEqual(fs.readdirSync(path.join(live, '.next', 'cache')), ['images']);
  assert.equal(fs.readFileSync(path.join(data, 'keep.txt'), 'utf8'), 'persistent');
  assert.throws(() => parsePipeline(valid({ cleanup: ['../data'] })));
});

test('pipeline sites deploy by branch and commit through REST and MCP', { skip: !process.env.DT_TEST_MONGO_URI }, async t => {
  const { randomBytes } = require('node:crypto');
  const mongoose = require('mongoose');
  const app = require('../src/app');
  const User = require('../src/models/User');
  const Site = require('../src/models/Site');
  const Deployment = require('../src/models/Deployment');
  const Operation = require('../src/models/Operation');
  const Pipeline = require('../src/models/Pipeline');
  process.env.JWT_SECRET = randomBytes(32).toString('hex');
  await mongoose.connect(process.env.DT_TEST_MONGO_URI, { dbName: 'dt_pipeline_' + randomBytes(8).toString('hex') });
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  let answer = null;
  t.after(async () => {
    // Stop the simulated worker before closing the database, or its in-flight query is interrupted.
    clearInterval(answer);
    await new Promise(resolve => server.close(resolve));
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  });
  const url = 'http://127.0.0.1:' + server.address().port;
  const password = 'Pipeline fixture long password';
  await User.create({ username: 'root', password, role: 'superadmin' });
  const site = await Site.create({ name: 'Atelier-Demo', physicalPath: 'C:\\Sites\\Demo\\releases\\x', appPoolName: 'Demo',
    iisImport: { server: 'web01', siteId: 7, readOnly: true, importedAt: new Date() } });
  const plain = await Site.create({ name: 'Plain', physicalPath: 'C:\\Plain', iisImport: { server: 'web01', siteId: 8, readOnly: true, importedAt: new Date() } });
  const definition = parsePipeline(valid({ site: 'Atelier-Demo', branches: ['main', 'release/*'] }));
  await Pipeline.create({ _id: 'atelier-demo', site: 'Atelier-Demo', file: 'demo.json', valid: true, summary: summarize({ ...definition, file: 'demo.json' }), syncedAt: new Date() });

  const call = async (path, token, method = 'GET', body, headers = {}) => {
    const response = await fetch(url + path, { method, headers: {
      ...(token && { Authorization: 'Bearer ' + token }), ...(body && { 'Content-Type': 'application/json' }), ...headers,
    }, ...(body && { body: JSON.stringify(body) }) });
    return { status: response.status, body: await response.json() };
  };
  const token = (await call('/api/auth/login', null, 'POST', { username: 'root', password })).body.token;

  const listed = (await call('/api/sites', token)).body;
  assert.equal(listed.find(item => item.name === 'Atelier-Demo').pipeline.file, 'demo.json');
  assert.equal(listed.find(item => item.name === 'Plain').pipeline, null);
  assert.equal((await call(`/api/sites/${site.id}/pipeline`, token)).body.defaultBranch, 'main');
  assert.equal((await call(`/api/sites/${plain.id}/pipeline`, token)).status, 404);

  const tip = await call('/api/deployments', token, 'POST', { siteId: site.id });
  assert.equal(tip.status, 202);
  assert.deepEqual([tip.body.branch, tip.body.gitRef, tip.body.pipeline, tip.body.commit], ['main', 'main', 'demo.json', undefined]);
  const pinned = await call('/api/deployments', token, 'POST', { siteId: site.id, branch: 'release/1.2', commit: 'ABCDEF1234567' });
  assert.equal(pinned.status, 202);
  assert.equal(pinned.body.commit, 'abcdef1234567');
  assert.equal(pinned.body.gitRef, 'release/1.2@abcdef123456');
  assert.equal((await call('/api/deployments', token, 'POST', { siteId: site.id, branch: 'feature/x' })).status, 400);
  assert.equal((await call('/api/deployments', token, 'POST', { siteId: site.id, commit: 'not-hex' })).status, 400);
  assert.equal((await call('/api/deployments', token, 'POST', { siteId: plain.id, gitRef: 'main' })).status, 409);
  const list = (await call('/api/deployments', token)).body;
  assert.ok(list.length === 2 && list.every(item => item.logs === undefined));

  // The worker answers commit listings; simulate it so the API returns its result.
  answer = setInterval(async () => {
    try {
      const job = await Operation.findOne({ kind: 'pipeline.refs', status: 'pending' }).select('+payload');
      if (job) await Operation.updateOne({ _id: job._id }, { status: 'success', result: { branch: job.payload.branch || 'main', branches: [], commits: [] } });
    } catch { /* the database closes when the test ends */ }
  }, 100);
  assert.equal((await call(`/api/sites/${site.id}/pipeline/refs?branch=release/1.2`, token)).body.branch, 'release/1.2');

  const mcp = async (method, params) => (await call('/mcp', token, 'POST', { jsonrpc: '2.0', id: 1, method, params },
    { Accept: 'application/json, text/event-stream' })).body.result;
  const tools = (await mcp('tools/list', {})).tools.map(item => item.name);
  for (const name of ['get_site_pipeline', 'list_site_commits', 'deploy_site', 'get_deployment']) assert.ok(tools.includes(name), name);
  const queued = await mcp('tools/call', { name: 'deploy_site', arguments: { siteId: site.id, branch: 'main', commit: 'abcdef1' } });
  assert.equal(JSON.parse(queued.content[0].text).commit, 'abcdef1');
  await Deployment.updateOne({ _id: JSON.parse(queued.content[0].text)._id }, { logs: Array.from({ length: 200 }, (_, i) => 'line ' + i) });
  const record = JSON.parse((await mcp('tools/call', { name: 'get_deployment', arguments: { id: JSON.parse(queued.content[0].text)._id, tail: 5 } })).content[0].text);
  assert.deepEqual([record.logCount, record.logs.length, record.logs[4]], [200, 5, 'line 199']);
});

test('runProcess runs .cmd programs with quoted arguments and reports exit codes', { skip: process.platform !== 'win32' }, async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dt-cmd dir-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const script = path.join(dir, 'echo args.cmd');
  fs.writeFileSync(script, '@echo off\r\necho [%~1] [%~2]\r\nexit /b 3\r\n');
  const lines = [];
  const code = await pipeline.runProcess(script, ['two words', 'C:\\x y'], {
    cwd: dir, env: process.env, timeoutMs: 20000, onLine: line => lines.push(line),
  });
  assert.equal(code, 3);
  assert.deepEqual(lines, ['[two words] [C:\\x y]']);
});

test('worker PowerShell scripts can run native tools and read their exit code', { skip: process.platform !== 'win32' }, () => {
  const { localEnvironment } = require('../src/worker/windows');
  const env = localEnvironment();
  assert.ok(env.PATHEXT, 'PATHEXT must reach PowerShell, or .exe files are opened through the shell');
  const output = execFileSync(path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'), [
    '-NoLogo', '-NoProfile', '-NonInteractive', '-Command',
    "$exe = Join-Path $env:SystemRoot 'System32\\icacls.exe'; $null = & $exe (Join-Path $env:SystemRoot 'win.ini'); 'exit=' + $LASTEXITCODE",
  ], { env, encoding: 'utf8', windowsHide: true });
  assert.match(output, /exit=0/);
});

test('persistent files are seeded once from the live site and copied into each release before the build', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dt-files-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const live = path.join(root, 'live'); const base = path.join(root, 'base'); const release = path.join(base, 'releases', 'r1');
  fs.mkdirSync(path.join(live, 'public', 'uploads', 'a'), { recursive: true });
  fs.mkdirSync(release, { recursive: true });
  fs.writeFileSync(path.join(live, '.env.local'), 'TOKEN=live');
  fs.writeFileSync(path.join(live, 'public', 'uploads', 'a', 'pic.png'), 'png');
  const definition = parsePipeline(valid({
    baseDir: base,
    files: [{ path: '.env.local', source: 'shared\\.env.local' }],
    shared: [{ path: 'public\\uploads', target: 'data\\uploads' }],
  }));
  const lines = [];
  await pipeline.placeFiles(definition, base, release, live, line => lines.push(line));
  assert.equal(fs.readFileSync(path.join(base, 'shared', '.env.local'), 'utf8'), 'TOKEN=live');
  assert.equal(fs.readFileSync(path.join(release, '.env.local'), 'utf8'), 'TOKEN=live');
  // Later releases use the stored copy, never the live site again.
  fs.writeFileSync(path.join(live, '.env.local'), 'TOKEN=changed-live');
  fs.writeFileSync(path.join(base, 'shared', '.env.local'), 'TOKEN=stored');
  const release2 = path.join(base, 'releases', 'r2'); fs.mkdirSync(release2, { recursive: true });
  await pipeline.placeFiles(definition, base, release2, live, () => {});
  assert.equal(fs.readFileSync(path.join(release2, '.env.local'), 'utf8'), 'TOKEN=stored');

  await pipeline.seedShared(definition, base, live, line => lines.push(line));
  assert.equal(fs.readFileSync(path.join(base, 'data', 'uploads', 'a', 'pic.png'), 'utf8'), 'png');
  fs.writeFileSync(path.join(live, 'public', 'uploads', 'a', 'late.png'), 'x');
  await pipeline.seedShared(definition, base, live, () => {});
  assert.ok(!fs.existsSync(path.join(base, 'data', 'uploads', 'a', 'late.png')), 'a non-empty target is never seeded again');

  const missing = parsePipeline(valid({ baseDir: base, files: [{ path: 'secret.json', source: 'shared\\secret.json' }] }));
  await assert.rejects(pipeline.placeFiles(missing, base, release2, null, () => {}), /secret\.json is missing/);
  assert.throws(() => parsePipeline(valid({ baseDir: base, files: [{ path: 'x', source: 'releases\\x' }] })), /outside the releases/);
  assert.equal(pipeline.liveRootOf('C:\\Projects\\site\\src', 'src'), 'C:\\Projects\\site');
  assert.equal(pipeline.liveRootOf('C:\\Projects\\site', 'src'), null);
  assert.equal(pipeline.liveRootOf('C:\\Projects\\site', ''), 'C:\\Projects\\site');
});

test('a release link is one folder directly under baseDir that holds no persistent data', () => {
  assert.equal(parsePipeline(valid({})).link, '');
  const definition = parsePipeline(valid({ link: 'current' }));
  assert.equal(definition.link, 'current');
  assert.equal(summarize({ ...definition, file: 'demo.json' }).link, 'current');
  const bad = [
    { link: 'releases' }, { link: 'Releases' }, { link: 'releases\\current' }, { link: 'a\\current' }, { link: 'a/current' },
    { link: '..' }, { link: 'C:\\Sites\\Demo\\current' },
    { link: 'shared', shared: [{ path: 'uploads', target: 'shared\\uploads' }] },
    { link: 'data', files: [{ path: '.env', source: 'data/.env' }] },
  ];
  for (const overrides of bad) assert.throws(() => parsePipeline(valid(overrides)), undefined, JSON.stringify(overrides));
});

test('release cleanup keeps the release a link pointed to before the deployment', { skip: process.platform !== 'win32' }, async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dt-link-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const releases = path.join(dir, 'releases');
  const names = ['20260101-000000-aaaaaaa', '20260102-000000-bbbbbbb', '20260103-000000-ccccccc', '20260104-000000-ddddddd'];
  for (const name of names) fs.mkdirSync(path.join(releases, name), { recursive: true });
  // The site was served from outside releases (no previous release), the link pointed to the oldest release.
  await pipeline.pruneReleases({ keepReleases: 2, shared: [] }, releases,
    [path.join(releases, names[3]), null, pipeline.releaseOf(path.join(releases, names[0]), releases)], () => {});
  assert.deepEqual(fs.readdirSync(releases).sort(), [names[0], names[3]]);
});

test('services and migrate steps validate, and the summary shows names only', () => {
  const definition = parsePipeline(valid({
    services: [{ name: 'demo-api', application: '.venv\\Scripts\\python.exe' }, { name: 'demo-worker', application: '.venv\\Scripts\\python.exe', directory: 'worker' }],
    migrate: [{ name: 'Migrate database', run: 'python.exe', args: ['-m', 'alembic', 'upgrade', 'head'] }],
    health: { url: 'http://demo.example.com/api/health', headers: { 'X-Forwarded-Proto': 'https' } },
  }));
  assert.equal(definition.services[0].stopTimeoutSeconds, 120);
  assert.deepEqual(definition.health.headers, { 'X-Forwarded-Proto': 'https' });
  const summary = summarize({ ...definition, file: 'demo.json' });
  assert.deepEqual(summary.services, ['demo-api', 'demo-worker']);
  assert.deepEqual(summary.migrate, ['Migrate database']);
  assert.ok(!JSON.stringify(summary).includes('python.exe') && !JSON.stringify(summary).includes('alembic'));
  const targets = pipeline.serviceTargets(definition, 'C:\\Sites\\Demo\\releases\\r1');
  assert.equal(targets[0].application, 'C:\\Sites\\Demo\\releases\\r1\\.venv\\Scripts\\python.exe');
  assert.equal(targets[0].directory, 'C:\\Sites\\Demo\\releases\\r1');
  assert.equal(targets[1].directory, 'C:\\Sites\\Demo\\releases\\r1\\worker');
  const bad = [
    { services: [{ name: 'a b', application: 'x.exe' }] },
    { services: [{ name: 'svc', application: 'C:\\Windows\\x.exe' }] },
    { services: [{ name: 'svc', application: '..\\x.exe' }] },
    { services: [{ name: 'Svc', application: 'x.exe' }, { name: 'svc', application: 'y.exe' }] },
    { health: { url: 'http://demo.example.com/', headers: { Host: 'evil.example.com' } } },
    { health: { url: 'http://demo.example.com/', headers: { 'X-A': 'a\r\nX-B: b' } } },
  ];
  for (const overrides of bad) assert.throws(() => parsePipeline(valid(overrides)), undefined, JSON.stringify(overrides));
});

test('health checks send the configured headers but keep their own Host', async t => {
  const http = require('node:http');
  let seen;
  const server = http.createServer((req, res) => { seen = req.headers; res.end('{"ok":true}'); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const { port } = server.address();
  const result = await pipeline.checkHealth({
    url: `http://demo.example.com:${port}/api/health`, address: '127.0.0.1', status: 200, contains: '"ok":true',
    headers: { 'X-Forwarded-Proto': 'https' },
  }, value => value);
  assert.ok(result.ok, result.detail);
  assert.equal(seen['x-forwarded-proto'], 'https');
  assert.equal(seen.host, `demo.example.com:${port}`);
});

test('private persistent files are readable only by Administrators and SYSTEM', { skip: process.platform !== 'win32' }, async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dt-private-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const release = path.join(root, 'releases', 'r1');
  const live = path.join(root, 'live');
  fs.mkdirSync(live, { recursive: true });
  fs.mkdirSync(release, { recursive: true });
  fs.writeFileSync(path.join(live, '.env'), 'SECRET=1');
  const definition = parsePipeline(valid({ baseDir: root, files: [{ path: '.env', source: 'shared\\app.env', private: true }] }));
  await pipeline.placeFiles(definition, root, release, live, () => {});
  assert.equal(fs.readFileSync(path.join(root, 'shared', 'app.env'), 'utf8'), 'SECRET=1', 'seeded from the live site');
  assert.equal(fs.readFileSync(path.join(release, '.env'), 'utf8'), 'SECRET=1');
  for (const file of [path.join(release, '.env'), path.join(root, 'shared', 'app.env')]) {
    const acl = execFileSync('icacls.exe', [file], { encoding: 'utf8' });
    const entries = acl.replace(file, '').split(/\r?\n/).slice(0, -2).join('\n');
    assert.ok(!/\(I\)/.test(entries), `inheritance removed: ${acl}`);
    assert.ok(!/Everyone|Users|Authenticated/i.test(entries), `only administrators and SYSTEM: ${acl}`);
  }
});

test('service operations refuse services that are not hosted by NSSM', { skip: process.platform !== 'win32' }, async () => {
  const { invoke } = require('../src/worker/windows');
  await assert.rejects(invoke('services.ps1', { action: 'inspect', services: ['W32Time'] }), /not hosted by NSSM/);
  await assert.rejects(invoke('services.ps1', { action: 'inspect', services: ['dt-missing-service-xyz'] }), /was not found/);
  await assert.rejects(invoke('services.ps1', { action: 'inspect', services: ['bad name'] }), /Invalid service name/);
});
