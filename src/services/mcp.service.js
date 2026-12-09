const { McpServer } = require('@modelcontextprotocol/sdk/server/mcp.js');
const { StreamableHTTPServerTransport } = require('@modelcontextprotocol/sdk/server/streamableHttp.js');
const { z } = require('zod');
const service = require('./management.service');
const cloudflare = require('./cloudflare.service');
const network = require('./network.validation');
const github = require('./github.service');
const { isSuperAdmin, canConfigureProject, canDeploy } = require('./access.service');
const { enqueueDeployment, findDeployment } = require('../controllers/deployments.controller');

function createMcpServer(user) {
  const server = new McpServer({ name: 'DeploymentTool', version: '1.1.0' });
  function tool(name, description, schema, handler, readOnly = false) {
    server.registerTool(name, {
      description, inputSchema: schema, annotations: { readOnlyHint: readOnly },
    }, async args => ({
      content: [{ type: 'text', text: JSON.stringify(await handler(args)) }],
    }));
  }

  tool('list_sites', 'List registered sites and their latest IIS states', z.object({}), () => service.listSites(user), true);
  if (isSuperAdmin(user)) tool('server_status', 'Read full server status and Windows events',
    z.object({}), () => service.serverSnapshot(true), true);
  if (canDeploy(user)) tool('deploy_site', 'Queue deployment of a Git ref to a configured site',
    z.object({ siteId: z.string(), gitRef: service.gitRef }), args => enqueueDeployment(args, user));

  tool('get_deployment', 'Read the status and available logs of a deployment', service.siteId, async ({ id }) => {
    const record = await findDeployment(id, user).lean();
    if (!record) throw new Error('Deployment not found');
    return record;
  }, true);

  tool('get_github_actions', 'Read a site’s GitHub Actions triggers, workflow runs and linked deployment status',
    service.siteId, ({ id }) => github.activity(id, user), true);

  if (canConfigureProject(user)) {
    tool('set_github_triggers', 'Replace a site’s GitHub Actions triggers. An empty list disables all triggers.',
      github.triggerConfig, args => github.configure(args, user));
  }
  if (isSuperAdmin(user)) {
    function queue(name, description, kind, schema) {
      tool(name, description, schema, args => service.enqueue(kind, args, user));
    }
    queue('add_iis_binding', 'Add a hostname binding to a managed IIS site while preserving existing bindings',
      'site.bind', service.siteBinding);
    queue('read_hmail', 'Read hMailServer domains or list mailboxes and aliases for a specific domain', 'mail.read', network.mailRead);
    queue('configure_hmail_domain', 'Create or enable or disable an hMailServer domain', 'mail.domain', network.mailDomain);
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
    queue('run_powershell', 'Queue exact script content for execution only if locally approved on Windows',
      'script.run', service.scriptInput);
    queue('bind_vault_secret', 'Bind a Vault entry to a site environment variable. Pass null to detach.',
      'site.secret', service.secretBinding);
    tool('list_vault', 'List Vault entry names and service types', z.object({}), service.listVault, true);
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
  const configuredOrigin = process.env.PUBLIC_ORIGIN;
  if (req.headers.origin && (!configuredOrigin || req.headers.origin !== configuredOrigin)) {
    return res.status(403).json({ error: 'Origin forbidden' });
  }
  if (req.method !== 'POST') return res.set('Allow', 'POST').sendStatus(405);
  const server = createMcpServer(req.user);
  const transport = new StreamableHTTPServerTransport({ enableJsonResponse: true });
  res.on('close', () => { server.close().catch(() => {}); });
  await server.connect(transport);
  await transport.handleRequest(req, res, req.body);
}

module.exports = { handleMcp };
