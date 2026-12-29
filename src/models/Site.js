const mongoose = require('mongoose');

const bindingSchema = new mongoose.Schema(
  {
    protocol: { type: String, enum: ['http', 'https'], default: 'http' },
    port: { type: Number, default: 80 },
    hostname: { type: String, default: '' },
    certificateThumbprint: String,
  },
  { _id: false }
);

const githubTriggerSchema = new mongoose.Schema({
  workflowId: { type: Number, required: true },
  branch: { type: String, required: true },
  event: { type: String, enum: ['push', 'workflow_dispatch'], required: true },
  enabled: { type: Boolean, default: true },
  autoDeploy: { type: Boolean, default: false },
}, { _id: false });

const iisImportSchema = new mongoose.Schema({
  server: { type: String, required: true },
  siteId: { type: Number, required: true },
  readOnly: { type: Boolean, required: true },
  reason: String,
  importedAt: { type: Date, required: true },
  nativeRuntime: String,
  nativeBindings: [{
    _id: false, protocol: String, information: String, certificateThumbprint: String,
    certificateStore: String, sslFlags: Number,
  }],
}, { _id: false });

// Tenant hostnames (see SiteHostname). platformDomain subdomains need no ownership proof; any other
// hostname needs the TXT record before it is bound. Disabled unless a super admin enables it.
const hostnamePolicySchema = new mongoose.Schema({
  enabled: { type: Boolean, default: false },
  platformDomain: { type: String, default: '' },
  cloudflareZoneId: { type: String, default: '' },
  originAddress: { type: String, default: '' },
  verificationPrefix: { type: String, default: '_dt-verify' },
  reservedLabels: { type: [String], default: [] },
  allowCustomDomains: { type: Boolean, default: true },
  maxHostnames: { type: Number, default: 200 },
}, { _id: false });

const siteSchema = new mongoose.Schema(
  {
    name: { type: String, required: true, unique: true, trim: true },
    physicalPath: { type: String, required: true },
    appPoolName: { type: String, default: '' },
    bindings: { type: [bindingSchema], default: [{ protocol: 'http', port: 80, hostname: '' }] },
    iisImport: iisImportSchema,
    managed: { type: Boolean, default: false },
    provisioning: { type: Boolean, default: false },
    runtime: { type: String, enum: ['unmanaged', 'net-v4', 'net-v2'], default: 'unmanaged' },
    secretBindings: { type: Map, of: String, default: {} },
    hostnamePolicy: { type: hostnamePolicySchema, default: undefined },
    warmup: mongoose.Schema.Types.Mixed,
    gitRepo: { type: String, default: '' },
    githubRepository: String,
    githubPipeline: String,
    githubTriggers: [githubTriggerSchema],
    gitBranch: { type: String, default: 'main' },
    preDeployScript: { type: String, default: '' },
    postDeployScript: { type: String, default: '' },
    lastDeployedAt: { type: Date },
    lastDeployedRef: { type: String },
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
  },
  { timestamps: true }
);

siteSchema.index({ "warmup.nextAt": 1 }, { partialFilterExpression: { "warmup.enabled": true } });
siteSchema.index({ githubRepository: 1 });
siteSchema.index({ 'iisImport.server': 1, 'iisImport.siteId': 1 }, {
  unique: true, partialFilterExpression: { 'iisImport.server': { $type: 'string' } },
});

module.exports = mongoose.model('Site', siteSchema);
