const path = require('node:path').win32;
const fs = require('node:fs/promises');
const { createHash } = require('node:crypto');
const Site = require('../models/Site');
const { invoke } = require('./windows');
const { isProtected } = require('./site-paths');
const admin = require('../services/server-admin.service');

const programData = () => process.env.ProgramData || 'C:\\ProgramData';
const policyFile = () => process.env.SERVER_POLICY_FILE || path.join(programData(), 'DeploymentTool', 'policy', 'server-admin.json');
const auditFile = () => process.env.SERVER_ADMIN_AUDIT_FILE || path.join(programData(), 'DeploymentTool', 'Logs', 'server-admin-audit.jsonl');
const backupRoot = () => path.join(programData(), 'DeploymentTool', 'backups', 'server-admin');

// The policy file is read through PowerShell, which refuses it unless only SYSTEM and Administrators can change it
// and its SHA-256 matches the approval record written by approve-server-policy.ps1.
async function loadPolicy() {
  const loaded = await invoke('server-policy.ps1', { file: policyFile() });
  const parsed = admin.policySchema.safeParse(JSON.parse(loaded.policyText));
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new Error(`The approved server policy is invalid at ${issue.path.join('.') || 'root'}: ${issue.message}`);
  }
  return { policy: parsed.data, sha256: loaded.sha256, approvedAt: loaded.approvedAt };
}

function summarize(params = {}) {
  if (typeof params.content !== 'string') return params;
  const bytes = params.encoding === 'base64' ? Buffer.from(params.content, 'base64') : Buffer.from(params.content);
  const { content, ...rest } = params;
  return { ...rest, contentBytes: bytes.length, contentSha256: createHash('sha256').update(bytes).digest('hex') };
}

async function audit(entry) {
  await fs.mkdir(path.dirname(auditFile()), { recursive: true });
  await fs.appendFile(auditFile(), JSON.stringify({ at: new Date().toISOString(), ...entry }) + '\n', 'utf8');
}

async function runServerAdmin(request, operation = {}) {
  const base = {
    operation: operation._id ? String(operation._id) : undefined, requestedBy: operation.requestedBy,
    mcpConnection: operation.mcpConnection ? String(operation.mcpConnection) : undefined,
    action: request.action, siteId: request.siteId, params: summarize(request.params),
  };
  let policy;
  let site = null;
  try {
    policy = await loadPolicy();
    if (request.siteId) {
      site = await Site.findById(request.siteId).select('name appPoolName physicalPath provisioning managed iisImport').lean();
      if (!site) throw new Error('Site not found');
    }
    const action = admin.authorize(policy.policy, request, site, { isProtected });
    if (request.action === 'policy.get') {
      const result = { file: policyFile(), sha256: policy.sha256, approvedAt: policy.approvedAt, policy: policy.policy,
        enforced: { deniedServices: admin.hardDeniedServices, deniedWrite: admin.hardDeniedWrite, deniedRead: admin.hardDeniedRead } };
      await audit({ ...base, policySha256: policy.sha256, outcome: 'success' });
      return result;
    }
    // Changes are logged before they run: if the audit log cannot be written, nothing changes.
    if (action.write) await audit({ ...base, site: site?.name, policySha256: policy.sha256, outcome: 'started' });
    const result = await invoke('server-admin.ps1', {
      action: request.action, params: request.params,
      site: site && { name: site.name, appPoolName: site.appPoolName, physicalPath: path.normalize(site.physicalPath).replace(/\\+$/, '') },
      files: {
        maxReadBytes: policy.policy.files.maxReadBytes, maxWriteBytes: policy.policy.files.maxWriteBytes,
        denyRead: [...admin.hardDeniedRead, ...policy.policy.files.denyRead],
      },
      services: policy.policy.services, php: policy.policy.php,
      backupRoot: backupRoot(), operation: base.operation || 'manual',
    }, { timeout: 110000 });
    await audit({ ...base, site: site?.name, policySha256: policy.sha256, outcome: 'success',
      ...(action.write && { changes: result.changes }) });
    return { ...result, policySha256: policy.sha256 };
  } catch (error) {
    await audit({ ...base, site: site?.name, policySha256: policy?.sha256, outcome: error.policyDenied ? 'denied' : 'failed',
      error: String(error.message).slice(0, 600) }).catch(() => {});
    throw error;
  }
}

module.exports = { runServerAdmin, loadPolicy, policyFile, auditFile };
