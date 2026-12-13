const mongoose = require('mongoose');

const deploymentSchema = new mongoose.Schema(
  {
    site: { type: mongoose.Schema.Types.ObjectId, ref: 'Site', required: true },
    siteName: { type: String, required: true },
    gitRef: { type: String, required: true },
    resolvedCommit: { type: String, default: '' },
    status: {
      type: String,
      enum: ['pending', 'running', 'success', 'failed'],
      default: 'pending',
    },
    logs: { type: [String], default: [] },
    deployedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
    deployedByUsername: { type: String },
    workerQueued: { type: Boolean, default: false },
    // Release pipeline deployments (see src/worker/pipeline.js).
    pipeline: { type: String },
    branch: { type: String },
    commit: { type: String },
    stage: { type: String },
    releasePath: { type: String },
    previousPath: { type: String },
    rolledBack: { type: Boolean },
    github: {
      key: String,
      repository: String,
      runId: Number,
      attempt: Number,
      branch: String,
      event: String,
      workflowId: Number,
    },
    startedAt: { type: Date },
    finishedAt: { type: Date },
  },
  { timestamps: true }
);

deploymentSchema.index({ workerQueued: 1, status: 1, createdAt: 1 });

deploymentSchema.index({ 'github.key': 1 }, {
  unique: true,
  partialFilterExpression: { 'github.key': { $type: 'string' } },
});

module.exports = mongoose.model('Deployment', deploymentSchema);
