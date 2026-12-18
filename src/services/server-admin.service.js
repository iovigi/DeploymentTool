// Policy-scoped server management. Each action is a fixed, parameterized operation implemented in
// scripts/windows/server-admin.ps1; a locally approved policy file decides which actions, sites, files
// and services the worker may touch. Arbitrary PowerShell still requires per-hash approval (script.run).
const { z } = require('zod');
const Operation = require('../models/Operation');
const Site = require('../models/Site');
const { isSuperAdmin, canConfigureProject, projectFilter, projectScope } = require('./access.service');
const { setTimeout: delay } = require('node:timers/promises');

const id = z.string().regex(/^[a-f0-9]{24}$/i);
const confirm = z.literal(true);

// Grants a policy can hold. Site-scoped reads may be used by project administrators for their own sites;
// everything else requires a super administrator.
const grants = ['iis.read', 'iis.write', 'iis.control', 'php.read', 'php.write', 'php.global.write', 'fastcgi.write',
  'file.read', 'file.write', 'service.read', 'service.control', 'diag.read'];

const actions = {
  'policy.get': { grant: null, scope: 'server', write: false },
  'iis.site.get': { grant: 'iis.read', scope: 'site', write: false },
  'iis.pool.get': { grant: 'iis.read', scope: 'site', write: false },
  'php.get': { grant: 'php.read', scope: 'site', write: false },
  'file.list': { grant: 'file.read', scope: 'site', write: false },
  'file.read': { grant: 'file.read', scope: 'site', write: false },
  'diag.iislog': { grant: 'diag.read', scope: 'site', write: false },
  'diag.processes': { grant: 'diag.read', scope: 'optional', write: false },
  'diag.events': { grant: 'diag.read', scope: 'server', write: false },
  'service.list': { grant: 'service.read', scope: 'server', write: false },
  'iis.site.set': { grant: 'iis.write', scope: 'site', write: true },
  'iis.pool.set': { grant: 'iis.write', scope: 'site', write: true },
  'iis.control': { grant: 'iis.control', scope: 'site', write: true },
  'php.site.set': { grant: 'php.write', scope: 'site', write: true },
  'php.global.set': { grant: 'php.global.write', scope: 'server', write: true },
  'fastcgi.set': { grant: 'fastcgi.write', scope: 'server', write: true },
  'file.write': { grant: 'file.write', scope: 'site', write: true },
  'service.control': { grant: 'service.control', scope: 'server', write: true },
};

// Paths are relative to the site's registered physical path, with forward or back slashes.
const relativePath = z.string().max(400).transform(value => value.replace(/\\/g, '/').replace(/^\/+|\/+$/g, ''))
  .refine(value => value === '' || value.split('/').every(segment =>
    /^[^<>:"|?*\x00-\x1f]{1,128}$/.test(segment) && segment !== '.' && segment !== '..' &&
    !/[. ]$/.test(segment) && !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i.test(segment)),
  'Use a relative path inside the site without "..", drive letters, streams or reserved names');
const fileName = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/);
const serviceName = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9 ._$-]{0,79}$/);
const iniValue = z.string().max(200).refine(value => !/[\r\n\x00;"]/.test(value), 'INI values cannot contain newlines, ";" or quotes');

// INI directives that a site may set in its .user.ini (PHP_INI_PERDIR or PHP_INI_ALL).
const siteDirectives = ['memory_limit', 'max_execution_time', 'max_input_time', 'max_input_vars', 'max_input_nesting_level',
  'upload_max_filesize', 'post_max_size', 'max_file_uploads', 'display_errors', 'display_startup_errors', 'log_errors',
  'error_reporting', 'html_errors', 'date.timezone', 'default_charset', 'default_socket_timeout', 'output_buffering',
  'zlib.output_compression', 'zlib.output_compression_level', 'session.gc_maxlifetime', 'session.cookie_lifetime',
  'session.cookie_secure', 'session.cookie_httponly', 'session.cookie_samesite', 'session.use_strict_mode',
  'opcache.revalidate_freq', 'opcache.validate_timestamps', 'mbstring.language', 'precision', 'serialize_precision'];
// Additional server-wide directives for php.ini (PHP_INI_SYSTEM). Directives that load code, widen file access or
// disable protections (extension paths, auto_prepend_file, open_basedir, disable_functions, allow_url_include) are absent.
const globalDirectives = [...siteDirectives, 'opcache.enable', 'opcache.enable_cli', 'opcache.memory_consumption',
  'opcache.interned_strings_buffer', 'opcache.max_accelerated_files', 'opcache.max_wasted_percentage', 'opcache.jit',
  'opcache.jit_buffer_size', 'opcache.file_update_protection', 'opcache.huge_code_pages', 'realpath_cache_size',
  'realpath_cache_ttl', 'user_ini.cache_ttl', 'max_input_vars', 'expose_php', 'cgi.fix_pathinfo', 'fastcgi.impersonate',
  'session.save_path', 'upload_tmp_dir', 'sys_temp_dir', 'mysqli.default_socket'];
const directiveMap = names => z.partialRecord(z.enum([...new Set(names)]), iniValue.nullable())
  .refine(value => Object.keys(value).length > 0 && Object.keys(value).length <= 40, 'Change between 1 and 40 directives');

const poolSettings = z.object({
  managedRuntimeVersion: z.enum(['', 'v4.0', 'v2.0']),
  managedPipelineMode: z.enum(['Integrated', 'Classic']),
  enable32BitAppOnWin64: z.boolean(),
  startMode: z.enum(['OnDemand', 'AlwaysRunning']),
  autoStart: z.boolean(),
  queueLength: z.number().int().min(10).max(65535),
  idleTimeoutMinutes: z.number().int().min(0).max(43200),
  idleTimeoutAction: z.enum(['Terminate', 'Suspend']),
  maxProcesses: z.number().int().min(1).max(8),
  loadUserProfile: z.boolean(),
  pingingEnabled: z.boolean(),
  startupTimeLimitSeconds: z.number().int().min(10).max(3600),
  shutdownTimeLimitSeconds: z.number().int().min(1).max(3600),
  periodicRestartMinutes: z.number().int().min(0).max(43200),
  periodicRestartSchedule: z.array(z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/)).max(10),
  privateMemoryKB: z.number().int().min(0).max(1024 * 1024 * 1024),
  virtualMemoryKB: z.number().int().min(0).max(1024 * 1024 * 1024),
  requestsLimit: z.number().int().min(0).max(100000000),
  disallowOverlappingRotation: z.boolean(),
  cpuLimit: z.number().int().min(0).max(100000),
  cpuAction: z.enum(['NoAction', 'KillW3wp', 'Throttle', 'ThrottleUnderLoad']),
  rapidFailProtection: z.boolean(),
}).partial().strict().refine(value => Object.keys(value).length > 0, 'Change at least one setting');

const cacheProfile = z.object({
  extension: z.string().regex(/^\.[A-Za-z0-9]{1,16}$/),
  policy: z.enum(['DontCache', 'CacheUntilChange', 'CacheForTimePeriod', 'DisableCache']).default('DontCache'),
  kernelCachePolicy: z.enum(['DontCache', 'CacheUntilChange', 'CacheForTimePeriod', 'DisableCache']).default('DontCache'),
  durationSeconds: z.number().int().min(0).max(86400 * 30).default(0),
  varyByQueryString: z.string().max(200).regex(/^[A-Za-z0-9_,*-]*$/).default(''),
  varyByHeaders: z.string().max(200).regex(/^[A-Za-z0-9_,-]*$/).default(''),
  location: z.enum(['Any', 'Client', 'Downstream', 'Server', 'None', 'ServerAndClient']).default('Any'),
}).strict();

const siteSettings = z.object({
  defaultDocuments: z.array(fileName).min(1).max(20),
  urlCompression: z.object({ doStatic: z.boolean().optional(), doDynamic: z.boolean().optional() }).strict(),
  clientCache: z.object({
    mode: z.enum(['NoControl', 'DisableCache', 'UseMaxAge']),
    maxAgeSeconds: z.number().int().min(0).max(31536000).optional(),
  }).strict(),
  outputCaching: z.object({
    enabled: z.boolean().optional(), enableKernelCache: z.boolean().optional(),
    profiles: z.array(cacheProfile).max(30).optional(),
  }).strict(),
  maxAllowedContentLength: z.number().int().min(1024).max(4294967295),
  preloadEnabled: z.boolean(),
}).partial().strict().refine(value => Object.keys(value).length > 0, 'Change at least one setting');

const fastCgiSettings = z.object({
  maxInstances: z.number().int().min(0).max(256),
  instanceMaxRequests: z.number().int().min(1).max(10000000),
  activityTimeout: z.number().int().min(10).max(3600),
  requestTimeout: z.number().int().min(10).max(3600),
  idleTimeout: z.number().int().min(10).max(86400),
  queueLength: z.number().int().min(1).max(100000),
  rapidFailsPerMinute: z.number().int().min(1).max(1000),
  monitorIniChanges: z.boolean(),
  phpFcgiMaxRequests: z.number().int().min(0).max(10000000),
}).partial().strict().refine(value => Object.keys(value).length > 0, 'Change at least one setting');

const withSite = (action, params = z.object({}).strict()) => z.object({ action: z.literal(action), siteId: id, params });
const server = (action, params = z.object({}).strict()) => z.object({ action: z.literal(action), params });
const payload = z.discriminatedUnion('action', [
  server('policy.get'),
  withSite('iis.site.get'),
  withSite('iis.pool.get'),
  withSite('php.get'),
  withSite('file.list', z.object({ path: relativePath.default(''), depth: z.number().int().min(1).max(3).default(1) }).strict()),
  withSite('file.read', z.object({
    path: relativePath.refine(Boolean, 'Name a file'), offset: z.number().int().min(0).default(0),
    length: z.number().int().min(1).max(1048576).optional(),
  }).strict()),
  withSite('diag.iislog', z.object({ lines: z.number().int().min(1).max(500).default(100) }).strict()),
  z.object({ action: z.literal('diag.processes'), siteId: id.optional(), params: z.object({}).strict() }),
  server('diag.events', z.object({
    minutes: z.number().int().min(1).max(10080).default(60), level: z.enum(['error', 'warning']).default('warning'),
    max: z.number().int().min(1).max(200).default(50),
  }).strict()),
  server('service.list'),
  withSite('iis.site.set', z.object({ settings: siteSettings }).strict()),
  withSite('iis.pool.set', z.object({ settings: poolSettings }).strict()),
  withSite('iis.control', z.object({
    target: z.enum(['site', 'pool']), operation: z.enum(['start', 'stop', 'restart', 'recycle']), confirm: confirm.optional(),
  }).strict().superRefine((value, ctx) => {
    if (value.operation === 'recycle' && value.target !== 'pool') ctx.addIssue({ code: 'custom', message: 'Only an application pool recycles' });
    if (['stop', 'restart'].includes(value.operation) && !value.confirm) {
      ctx.addIssue({ code: 'custom', message: 'Stopping or restarting interrupts the site: pass confirm=true' });
    }
  })),
  withSite('php.site.set', z.object({ directives: directiveMap(siteDirectives) }).strict()),
  server('php.global.set', z.object({
    directives: directiveMap(globalDirectives).optional(),
    extensions: z.object({
      enable: z.array(z.string().regex(/^[a-z0-9_]{1,40}$/)).max(20).default([]),
      disable: z.array(z.string().regex(/^[a-z0-9_]{1,40}$/)).max(20).default([]),
    }).strict().optional(),
    recyclePhpPools: z.boolean().default(false),
    confirm,
  }).strict().refine(value => value.directives || value.extensions, 'Change directives or extensions')),
  server('fastcgi.set', z.object({ settings: fastCgiSettings, confirm }).strict()),
  withSite('file.write', z.object({
    path: relativePath.refine(Boolean, 'Name a file'),
    content: z.string().max(1500000),
    encoding: z.enum(['utf8', 'base64']).default('utf8'),
    // Optimistic concurrency: the SHA-256 the caller last read, or "absent" to create a new file only.
    expectedSha256: z.union([z.string().regex(/^[a-f0-9]{64}$/), z.literal('absent')]).optional(),
    createDirectories: z.boolean().default(false),
  }).strict()),
  server('service.control', z.object({
    name: serviceName, operation: z.enum(['start', 'stop', 'restart']), confirm: confirm.optional(),
  }).strict().superRefine((value, ctx) => {
    if (value.operation !== 'start' && !value.confirm) {
      ctx.addIssue({ code: 'custom', message: 'Stopping or restarting a service interrupts it: pass confirm=true' });
    }
  })),
]);

// Never managed through the policy, whatever the policy file says.
const hardDeniedServices = ['deploymenttoolworker', 'w3svc', 'was', 'mongodb', 'mongodbreplica', 'eventlog', 'rpcss',
  'winrm', 'termservice', 'schedule', 'lanmanserver', 'lanmanworkstation', 'mpssvc', 'windefend', 'samss', 'netlogon',
  'cryptsvc', 'dnscache', 'bfe', 'wuauserv', 'trustedinstaller', 'sense', 'vss', 'iisadmin'];
const hardDeniedWrite = ['.git', '.git/**', '**/.git', '**/.git/**', '*.exe', '*.dll', '*.com', '*.scr', '*.msi', '*.msp',
  '*.sys', '*.bat', '*.cmd', '*.ps1', '*.psm1', '*.psd1', '*.vbs', '*.vbe', '*.wsf', '*.wsh', '*.hta', '*.lnk', '*.reg', '*.cpl'];
const hardDeniedRead = ['.env', '.env.*', '*.pfx', '*.p12', '*.key', '*.pem', '.git/**', '**/.git/**'];

const pattern = z.string().min(1).max(200).regex(/^[^\x00-\x1f]+$/);
const policySchema = z.object({
  version: z.literal(1),
  description: z.string().max(1000).optional(),
  grants: z.array(z.enum(grants)).max(grants.length),
  sites: z.object({ include: z.array(pattern).max(200).default(['*']), exclude: z.array(pattern).max(200).default([]) }).strict().prefault({}),
  files: z.object({
    maxReadBytes: z.number().int().min(1024).max(1048576).default(262144),
    maxWriteBytes: z.number().int().min(1024).max(1048576).default(1048576),
    denyRead: z.array(pattern).max(100).default([]),
    denyWrite: z.array(pattern).max(100).default([]),
  }).strict().prefault({}),
  services: z.object({ read: z.array(pattern).max(100).default([]), control: z.array(serviceName).max(50).default([]) }).strict().prefault({}),
  php: z.object({
    iniFile: z.string().regex(/^[A-Za-z]:\\[^"<>|?*\r\n]+\\php\.ini$/i).default('C:\\PHP\\php.ini'),
    cgi: z.string().regex(/^[A-Za-z]:\\[^"<>|?*\r\n]+\\php-cgi\.exe$/i).default('C:\\PHP\\php-cgi.exe'),
  }).strict().prefault({}),
}).strict();

function glob(value) {
  let source = '';
  for (let i = 0; i < value.length; i++) {
    const char = value[i];
    if (char === '*' && value[i + 1] === '*') { source += '.*'; i++; }
    else if (char === '*') source += '[^/]*';
    else if (char === '?') source += '[^/]';
    else source += char.replace(/[-/\\^$+.()|[\]{}]/g, '\\$&');
  }
  return new RegExp('^' + source + '$', 'i');
}

// A pattern without "/" matches the file name in any folder; with "/" it matches the whole relative path.
function matchesPath(patterns, relative) {
  const name = relative.split('/').pop();
  return patterns.some(item => glob(item.replace(/\\/g, '/')).test(item.includes('/') ? relative : name));
}

const matchesName = (patterns, value) => patterns.some(item => glob(item).test(value));
const deny = (message) => Object.assign(new Error(message), { policyDenied: true });

// Decides whether a validated request may run. `site` is the registered Site document (or null for server scope).
function authorize(policy, request, site, { isProtected = () => false } = {}) {
  const action = actions[request.action];
  if (!action) throw deny('Unknown server management action');
  if (action.grant && !policy.grants.includes(action.grant)) {
    throw deny(`The approved server policy does not grant ${action.grant}`);
  }
  if (site) {
    if (!matchesName(policy.sites.include, site.name) || matchesName(policy.sites.exclude, site.name)) {
      throw deny('The approved server policy does not cover this site');
    }
    if (action.write) {
      if (isProtected(site.name, site.appPoolName)) throw deny('This IIS site or pool is protected');
      if (site.provisioning) throw deny('Complete site provisioning first');
      if (site.iisImport?.readOnly) throw deny('This imported site is registered for inventory only');
    }
  }
  const params = request.params || {};
  if (request.action === 'file.read' || request.action === 'file.list') {
    if (params.path && matchesPath([...hardDeniedRead, ...policy.files.denyRead], params.path)) {
      throw deny('The server policy does not allow reading this file');
    }
  }
  if (request.action === 'file.write') {
    if (matchesPath([...hardDeniedWrite, ...policy.files.denyWrite], params.path)) {
      throw deny('The server policy does not allow writing this file type or location');
    }
    const size = params.encoding === 'base64' ? Buffer.from(params.content, 'base64').length : Buffer.byteLength(params.content);
    if (size > policy.files.maxWriteBytes) throw deny(`The file exceeds the policy limit of ${policy.files.maxWriteBytes} bytes`);
  }
  if (request.action === 'service.control') {
    const name = params.name.toLowerCase();
    if (hardDeniedServices.includes(name) || name.startsWith('mongodb')) {
      throw deny('This service is never managed through the server policy; use the dedicated tool or a local administrator');
    }
    if (!policy.services.control.some(item => item.toLowerCase() === name)) {
      throw deny('The approved server policy does not allow controlling this service');
    }
  }
  return action;
}

function requireRole(request, user) {
  const action = actions[request.action];
  if (isSuperAdmin(user)) return;
  const siteRead = !action.write && (action.scope === 'site' || (action.scope === 'optional' && request.siteId));
  if (siteRead && canConfigureProject(user)) return;
  throw Object.assign(new Error('Super administrator access required for this server management action'), { status: 403 });
}

async function enqueue(input, user) {
  const request = payload.parse(input);
  requireRole(request, user);
  let site;
  if (request.siteId) {
    site = await Site.findOne(projectFilter(user, request.siteId)).select('_id').lean();
    if (!site) throw new Error('Site not found');
  }
  const op = await Operation.create({
    kind: 'server.admin', payload: request, site: site?._id, requestedBy: user.username, mcpConnection: user.mcpConnection,
  });
  return { _id: op.id, kind: op.kind, action: request.action, status: op.status };
}

async function getResult(operationId, user) {
  const job = await Operation.findOne({ _id: id.parse(operationId), kind: 'server.admin', ...projectScope(user, 'site') })
    .select('kind status result error createdAt finishedAt requestedBy site').lean();
  if (!job || (!isSuperAdmin(user) && (!job.site || !await Site.exists(projectFilter(user, job.site))))) {
    throw new Error('Server management task not found');
  }
  return job;
}

// Queues and waits briefly so most reads and small changes answer in one MCP call.
async function run(input, user, waitMs = 25000) {
  const queued = await enqueue(input, user);
  const until = Date.now() + waitMs;
  while (Date.now() < until) {
    await delay(500);
    const job = await Operation.findById(queued._id).select('status result error').lean();
    if (job?.status === 'success') return { _id: queued._id, action: queued.action, status: 'success', result: job.result };
    if (job?.status === 'failed') throw new Error(job.error || 'Server management task failed');
  }
  return { ...queued, note: 'Still running. Read the result with get_server_task.' };
}

module.exports = {
  actions, grants, payload, policySchema, siteSettings, poolSettings, fastCgiSettings, authorize, requireRole, enqueue, getResult, run, matchesPath, matchesName,
  siteDirectives, globalDirectives, hardDeniedServices, hardDeniedWrite, hardDeniedRead,
};
