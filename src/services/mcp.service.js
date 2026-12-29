const { McpServer } = require('@modelcontextprotocol/sdk/server/mcp.js');
const { StreamableHTTPServerTransport } = require('@modelcontextprotocol/sdk/server/streamableHttp.js');
const modern = require('@modelcontextprotocol/server');
const { pipeline } = require('node:stream/promises');
const { Readable } = require('node:stream');
const { authenticate } = require('../middleware/auth');
const access = require('./mcp-access.service');
const { z } = require('zod');
const service = require('./management.service');
const cloudflare = require('./cloudflare.service');
const network = require('./network.validation');
const github = require('./github.service');
const pipelines = require('./pipeline.service');
const hostnames = require('./hostname.service');
const serverAdmin = require('./server-admin.service');
const { isSuperAdmin, canConfigureProject, canDeploy } = require('./access.service');
const { enqueueDeployment, findDeployment } = require('../controllers/deployments.controller');

function createMcpServer(user, Server = McpServer) {
  const server = new Server({ name: 'DeploymentTool', version: '1.2.0' }, {
    instructions: 'Use only the projects and tools granted to this connection. Follow queued jobs to their final status.',
    capabilities: { tools: { listChanged: false } },
  });
  function tool(name, description, schema, handler, readOnly = false) {
    server.registerTool(name, {
      description, inputSchema: schema, annotations: { readOnlyHint: readOnly, destructiveHint: !readOnly, openWorldHint: true },
    }, async args => {
      try {
        return { content: [{ type: 'text', text: JSON.stringify(await handler(args)) }] };
      } catch (error) {
        if (error.name === 'ZodError' || error.name?.startsWith('Mongo')) throw new Error('The operation failed validation or storage');
        return { isError: true, content: [{ type: 'text', text: error.message }] };
      }
    });
  }

  if (isSuperAdmin(user) || user.role === 'mail_reader') {
    tool('read_hmail', 'Check hMailServer listeners and domains, or list mailbox and forwarding configuration for a domain. Read the job using get_operation.',
      network.mailRead, args => service.enqueue('mail.read', args, user), true);
  }
  if (user.role === 'mail_reader') {
    tool('get_operation', 'Read a mail inspection queued by this connection', service.siteId, async ({ id }) => {
      const result = await service.getMailInspection(id, user);
      if (!result) throw new Error('Mail inspection not found');
      return result;
    }, true);
    return server;
  }

  const telemetry = require('../telemetry/service');
  tool('search_telemetry', 'Search OTLP logs, traces and metrics using full-text terms, site, service, source, severity, trace ID and UTC epoch-millisecond time range. Returns paginated results.',
    telemetry.filter, args => telemetry.search(args,user), true);
  tool('get_telemetry_trace', 'Get correlated spans and logs by trace ID within authorized projects; page using offset and limit.',
    telemetry.filter.extend({traceId:z.string().regex(/^[a-f0-9]{32}$/i)}), args => telemetry.search(args,user), true);
  tool('get_telemetry_overview', 'Read observed HTTP request counts, errors, latency, minute buckets and latest OTLP metric series for a site or source.',
    telemetry.filter, args => telemetry.overview(args,user), true);
  tool('get_telemetry_site_status', 'Read scoped live telemetry status for registered sites; critical stays latched until acknowledged.',
    z.object({}), () => telemetry.statuses(user), true);
  tool('list_telemetry_sources', 'List telemetry sources visible to this connection, without ingestion credentials.',
    z.object({}), () => telemetry.sources(user), true);
  if (canConfigureProject(user)) tool('acknowledge_telemetry_alert', 'Acknowledge the current telemetry alert for an authorized site.',
    service.siteId, ({id}) => telemetry.acknowledge(id,user));
  const warmup = require('./warmup.service');
  tool('get_warmup_status', 'Worker heartbeat, RSS bytes and latest checks for enabled sites or one project by id',
    service.siteId.partial(), ({ id }) => warmup.status(user, id), true);
  if (canConfigureProject(user)) tool('configure_site_warmup', 'Enable or disable periodic GET /. Set healthPath to /health or empty for root only. Interval 30–86400 seconds.',
    warmup.config, args => warmup.configure(args, user));
  tool('list_sites', 'List registered sites and their latest IIS states', z.object({}), () => service.listSites(user), true);
  tool('get_site_health', 'Read a site’s last sampled IIS state, sample freshness and deployment time',
    service.siteId, ({ id }) => service.siteHealth(id, user), true);
  tool('check_site_http', 'Queue a read-only loopback HTTP HEAD probe for a managed IIS site’s configured hostname binding',
    service.siteId, ({ id }) => service.queueSiteProbe(id, user), true);
  tool('get_site_http_check', 'Read the status and result of a site HTTP health check by job ID',
    service.siteId, ({ id }) => service.siteProbeResult(id, user), true);
  if (isSuperAdmin(user)) tool('server_status', 'Read full server status and Windows events',
    z.object({}), () => service.serverSnapshot(true), true);
  tool('get_site_pipeline', 'Read a site’s release pipeline: repository, allowed branches, build and verification step names, health check',
    service.siteId, ({ id }) => pipelines.getPipeline(id, user), true);
  tool('list_site_commits', 'List the branches a site’s release pipeline allows and the recent commits of one branch (default branch when omitted)',
    service.siteId.extend({ branch: service.gitRef.optional() }), args => pipelines.listRefs(args, user), true);
  if (canDeploy(user)) tool('deploy_site',
    'Queue a deployment. For a site with a release pipeline pass branch and optionally commit (defaults to the branch tip); ' +
    'the worker builds a new release, switches IIS, checks health and rolls back on failure. For other sites pass gitRef. ' +
    'Follow progress with get_deployment until status is success or failed.',
    z.object({
      siteId: z.string(), gitRef: service.gitRef.optional(), branch: service.gitRef.optional(),
      commit: pipelines.commit.optional(),
    }), args => enqueueDeployment(args, user));

  tool('get_deployment', 'Read the status, pipeline stage and the last log lines of a deployment (tail defaults to 80)',
    service.siteId.extend({ tail: z.number().int().min(1).max(2000).optional() }), async ({ id, tail = 80 }) => {
      const record = await findDeployment(id, user).lean();
      if (!record) throw new Error('Deployment not found');
      return { ...record, logCount: record.logs.length, logs: record.logs.slice(-tail) };
    }, true);

  tool('get_github_actions', 'Read a site’s GitHub Actions triggers, workflow runs and linked deployment status',
    service.siteId, ({ id }) => github.activity(id, user), true);
  const siteHostname = service.siteId.extend({ hostname: z.string().max(253) });
  tool('list_site_hostnames', 'List a site’s tenant hostnames (restaurant domains and platform subdomains) with status, certificate, health and the DNS records to publish',
    service.siteId, ({ id }) => hostnames.list(id, user), true);
  tool('get_site_hostname_policy', 'Read whether tenant hostnames are enabled for a site, its platform domain and verification prefix',
    service.siteId, ({ id }) => hostnames.getPolicy(id, user), true);

  if (canConfigureProject(user)) {
    tool('set_github_triggers', 'Replace a site’s GitHub Actions triggers. Defaults to push on main, tracking only. Set autoDeploy true to deploy the tested tip after workflow success. Check get_github_actions for allowed branches. An empty list disables all triggers.',
      github.triggerConfig, args => github.configure(args, user));
    tool('register_site_hostname', 'Register a tenant hostname for a site. Returns the TXT ownership record (custom domains) and routing records to publish. Idempotent.',
      siteHostname, ({ id, hostname }) => hostnames.register(id, { hostname }, user));
    tool('activate_site_hostname', 'Queue activation: verify ownership, check DNS, add the exact IIS bindings, issue the Let’s Encrypt certificate and check HTTPS. Poll list_site_hostnames.',
      siteHostname, ({ id, hostname }) => hostnames.activate(id, hostname, user));
    tool('check_site_hostname', 'Queue an HTTPS, binding and certificate check for an active tenant hostname',
      siteHostname, ({ id, hostname }) => hostnames.check(id, hostname, user));
    tool('remove_site_hostname', 'Queue removal of a tenant hostname: its IIS bindings, certificate, renewal and any DNS record DeploymentTool created',
      siteHostname, ({ id, hostname }) => hostnames.remove(id, hostname, user));
  }
  if (canConfigureProject(user)) {
    // Policy-scoped server management (locally approved policy; see README "Server management policy").
    // Each call waits up to 25 s for the worker; a longer job returns its ID for get_server_task.
    const manage = (name, description, action, params, readOnly, { site = true, optionalSite = false } = {}) => {
      const schema = optionalSite ? z.object({ siteId: z.string().optional(), ...params })
        : site ? z.object({ siteId: z.string(), ...params }) : z.object(params);
      tool(name, description, schema, ({ siteId, ...rest }) =>
        serverAdmin.run({ action, ...(siteId && { siteId }), params: rest }, user), readOnly);
    };
    const settings = shape => ({ settings: shape });
    manage('get_iis_site_config', 'Read a site’s IIS configuration: state, bindings, applications, default documents, compression, client and output cache, upload limit, handlers, rewrite rule names (effective, including web.config).',
      'iis.site.get', {}, true);
    manage('get_app_pool_config', 'Read a site’s application pool settings (runtime, pipeline, recycling, process model, CPU, rapid-fail) and environment variable names.',
      'iis.pool.get', {}, true);
    manage('get_php_config', 'Read PHP for a site: handler, version, startup problems, php.ini directives and extensions, the site’s .user.ini and the FastCGI settings.',
      'php.get', {}, true);
    manage('list_site_files', 'List files and folders inside a site’s registered directory (relative path, depth 1-3, up to 500 entries).',
      'file.list', { path: z.string().max(400).optional(), depth: z.number().int().min(1).max(3).optional() }, true);
    manage('read_site_file', 'Read a file inside a site’s directory. Returns UTF-8 text (or base64), size and SHA-256; pass the SHA-256 to write_site_file to avoid overwriting newer changes.',
      'file.read', { path: z.string().max(400), offset: z.number().int().min(0).optional(), length: z.number().int().min(1).max(1048576).optional() }, true);
    manage('read_iis_log', 'Read the latest lines of a site’s IIS request log.',
      'diag.iislog', { lines: z.number().int().min(1).max(500).optional() }, true);
    manage('list_worker_processes', 'List IIS worker processes with CPU, memory and PHP FastCGI child processes; pass siteId to limit to one site.',
      'diag.processes', {}, true, { optionalSite: true });
    tool('get_server_task', 'Read a server management task queued by get_*/set_* server tools', service.siteId,
      ({ id }) => serverAdmin.getResult(id, user), true);

    if (isSuperAdmin(user)) {
      manage('get_server_policy', 'Read the locally approved server management policy: grants, site scope, file limits, services, and the protections that always apply.',
        'policy.get', {}, true, { site: false });
      manage('read_server_events', 'Read recent IIS, PHP, .NET, service and application error/warning events from the Windows event logs.',
        'diag.events', { minutes: z.number().int().min(1).max(10080).optional(), level: z.enum(['error', 'warning']).optional(),
          max: z.number().int().min(1).max(200).optional() }, true, { site: false });
      manage('list_services', 'List the Windows services the server policy exposes, with status and whether they may be controlled.',
        'service.list', {}, true, { site: false });
      manage('set_iis_site_config', 'Change a site’s IIS settings: defaultDocuments, urlCompression {doStatic, doDynamic}, clientCache {mode NoControl|DisableCache|UseMaxAge, maxAgeSeconds}, outputCaching {enabled, enableKernelCache, profiles[]}, maxAllowedContentLength, preloadEnabled. Returns before and effective after values.',
        'iis.site.set', settings(serverAdmin.siteSettings), false);
      manage('set_app_pool_config', 'Change a site’s application pool settings (runtime, pipeline mode, 32-bit, start mode, idle timeout, max processes, recycling time/schedule/memory, CPU limit, rapid-fail). Identity cannot be changed.',
        'iis.pool.set', settings(serverAdmin.poolSettings), false);
      manage('control_site', 'Start, stop or restart a site, or start, stop, restart or recycle its application pool. stop and restart need confirm=true.',
        'iis.control', { target: z.enum(['site', 'pool']), operation: z.enum(['start', 'stop', 'restart', 'recycle']), confirm: z.literal(true).optional() }, false);
      manage('set_php_site_config', 'Set PHP directives for one site in its .user.ini (memory_limit, upload_max_filesize, post_max_size, max_execution_time, error settings, sessions, date.timezone...). null removes a directive.',
        'php.site.set', { directives: z.record(z.string(), z.string().nullable()) }, false);
      manage('set_php_global_config', 'Change server-wide php.ini directives (including OPcache and realpath cache) or enable/disable installed extensions. Affects every PHP site; php.ini is backed up and restored automatically if PHP reports new startup errors. Requires confirm=true.',
        'php.global.set', { directives: z.record(z.string(), z.string().nullable()).optional(),
          extensions: z.object({ enable: z.array(z.string()).optional(), disable: z.array(z.string()).optional() }).optional(),
          recyclePhpPools: z.boolean().optional(), confirm: z.literal(true) }, false, { site: false });
      manage('set_fastcgi_config', 'Change the PHP FastCGI application settings (maxInstances, instanceMaxRequests, activityTimeout, requestTimeout, idleTimeout, queueLength, rapidFailsPerMinute, monitorIniChanges, phpFcgiMaxRequests). Requires confirm=true.',
        'fastcgi.set', { settings: serverAdmin.fastCgiSettings,
          confirm: z.literal(true) }, false, { site: false });
      manage('write_site_file', 'Create or replace a file inside a site’s directory (UTF-8 text or base64, policy size limit). Pass expectedSha256 from read_site_file, or "absent" to create only. The previous version is backed up. Executables and scripts such as .exe, .dll, .ps1 and .bat, and .git, are refused.',
        'file.write', { path: z.string().max(400), content: z.string().max(1500000), encoding: z.enum(['utf8', 'base64']).optional(),
          expectedSha256: z.string().max(64).optional(), createDirectories: z.boolean().optional() }, false);
      manage('control_service', 'Start, stop or restart a Windows service that the server policy allows. stop and restart need confirm=true.',
        'service.control', { name: z.string().max(80), operation: z.enum(['start', 'stop', 'restart']), confirm: z.literal(true).optional() }, false, { site: false });
    }
  }
  if (isSuperAdmin(user)) {
    function queue(name, description, kind, schema, readOnly = false) {
      tool(name, description, schema, args => service.enqueue(kind, args, user), readOnly);
    }
    queue('add_iis_binding', 'Add a hostname binding to a managed IIS site while preserving existing bindings',
      'site.bind', service.siteBinding);
    queue('configure_hmail_domain', 'Create or enable or disable an hMailServer domain', 'mail.domain', network.mailDomain);
    queue('configure_hmail_dkim', 'Enable, disable or rotate DKIM signing for an hMailServer domain. The job result contains the DNS TXT record to publish.',
      'mail.dkim', network.mailDkim);
    queue('configure_mailbox_forwarding', 'Update an existing mailbox and its forwarding. Use null to remove forwarding.',
      'mail.account', network.mailCreate);
    queue('configure_mail_alias', 'Create or update an hMailServer alias without a mailbox', 'mail.alias', network.mailAlias);
    queue('read_windows_hosts', 'Read server-local Windows hosts entries', 'hosts.read', z.object({}));
    queue('update_windows_hosts', 'Replace DeploymentTool-managed Windows hosts entries using the current revision',
      'hosts.save', network.hostsSave);
    tool('list_cloudflare_zones', 'List zones available to the configured Cloudflare token',
      cloudflare.pagination, cloudflare.zones, true);
    tool('list_cloudflare_dns_records', 'List DNS records in a Cloudflare zone',
      cloudflare.zone.extend(cloudflare.pagination.shape), args => cloudflare.records(args, args), true);
    tool('create_cloudflare_dns_record', 'Create a DNS record in a connected Cloudflare zone',
      cloudflare.zone.extend({ record: cloudflare.recordFields }), args => cloudflare.create(args, args.record));
    tool('update_cloudflare_dns_record', 'Update the specified fields of a Cloudflare DNS record',
      cloudflare.recordId.extend({ record: cloudflare.recordPatch }), args => cloudflare.update(args, args.record));
    tool('delete_cloudflare_dns_record', 'Delete a Cloudflare DNS record',
      cloudflare.recordId.extend({ confirm: z.literal(true) }), cloudflare.remove);
    tool('preview_dns_records', 'Preview DNS records and setup instructions for IIS or SMTP',
      cloudflare.presetFields, cloudflare.preview, true);
    queue('preview_iis_import', 'List existing sites on the IIS server attached to the worker. The job returns a paginated preview.',
      'iis.inventory', service.iisInventory);
    queue('import_iis_sites', 'Register selected existing IIS sites with ID and revision from a preview',
      'iis.import', service.iisImport);
    queue('create_site', 'Queue IIS site creation with a dedicated app pool', 'site.create', service.siteCreate);
    queue('update_site', 'Queue changes to IIS site settings', 'site.update', service.siteUpdate);
    queue('delete_site', 'Remove an imported registration, or queue removal of a tool-created IIS site and its pool. Keeps physical files.', 'site.delete', service.siteId);
    queue('restart_iis', 'Schedule a full IIS restart. This interrupts sites hosted in IIS. Requires confirm=true.',
      'iis.restart', service.restartInput);
    queue('run_powershell', 'Queue exact script content for execution only if its SHA-256 is locally approved on Windows. ' +
      'Prefer the policy-scoped server tools (get_/set_ IIS, PHP, FastCGI, files, services), which need no per-script approval.',
      'script.run', service.scriptInput);
    queue('bind_vault_secret', 'Bind a Vault entry to a site environment variable. Pass null to detach.',
      'site.secret', service.secretBinding);
    queue('set_vault_entry', 'Create a Vault entry or change its value. The value is sealed before the job is queued and is never returned. ' +
      'A change is reapplied to every site environment variable bound to the entry, and those application pools recycle.',
      'vault.set', service.secretInput);
    tool('set_site_hostname_policy', 'Enable or change tenant hostnames for a managed site (platform domain, Cloudflare zone, origin IPv4, verification prefix, reserved labels, limit)',
      service.siteId.extend({ policy: hostnames.policyInput }), ({ id, policy }) => hostnames.setPolicy(id, policy, user));
    tool('list_vault', 'List Vault entry names and service types', z.object({}), service.listVault, true);
    tool('get_site_secrets', 'List a site’s environment variables and the Vault entries bound to them (names only, never values)',
      service.siteId, ({ id }) => service.siteSecrets(id), true);
    tool('list_operations', 'List recent worker jobs and results', z.object({}), service.listOperations, true);
    tool('get_operation', 'Read a worker job and its result', service.siteId, async ({ id }) => {
      const value = await service.getOperation(id);
      if (!value) throw new Error('Operation not found');
      return value;
    }, true);
  }
  return server;
}

async function handleMcp(req, res) {
  const configuredOrigin = access.origin();
  if (req.headers.origin && req.headers.origin !== configuredOrigin) {
    return res.status(403).json({ error: 'Origin forbidden' });
  }
  if (configuredOrigin) res.set('WWW-Authenticate',
    'Bearer resource_metadata="' + configuredOrigin + '/.well-known/oauth-protected-resource/mcp", scope="mcp:access"');
  const bearer = req.get('Authorization')?.match(/^Bearer (dtm_[A-Za-z0-9_-]{43})$/)?.[1];
  if (bearer) {
    req.user = await access.resolve(bearer);
    if (!req.user) return res.status(401).json({ error: 'Invalid or expired MCP connection' });
    res.removeHeader('WWW-Authenticate');
    return serveMcp(req, res);
  }
  return authenticate(req, res, () => {
    res.removeHeader('WWW-Authenticate');
    return serveMcp(req, res);
  });
}

async function serveMcp(req, res) {
  if (req.method !== 'POST') return res.set('Allow', 'POST').sendStatus(405);
  const request = new Request((access.origin() || 'http://localhost') + '/mcp', {
    method: 'POST', headers: new Headers(req.headers), body: JSON.stringify(req.body),
  });
  if (!await modern.isLegacyRequest(request, req.body)) {
    const handler = modern.createMcpHandler(() => createMcpServer(req.user, modern.McpServer));
    try {
      const response = await handler.fetch(request);
      res.status(response.status);
      for (const [name, value] of response.headers) res.set(name, value);
      if (response.body) await pipeline(Readable.fromWeb(response.body), res);
      else res.end();
    } finally { await handler.close(); }
    return;
  }
  const server = createMcpServer(req.user);
  const transport = new StreamableHTTPServerTransport({ enableJsonResponse: true });
  res.on('close', () => { server.close().catch(() => {}); });
  await server.connect(transport);
  await transport.handleRequest(req, res, req.body);
}

module.exports = { handleMcp, createMcpServer };
