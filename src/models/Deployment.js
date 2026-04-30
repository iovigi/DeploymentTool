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
    startedAt: { type: Date },
    finishedAt: { type: Date },
  },
  { timestamps: true }
);

module.exports = mongoose.model('Deployment', deploymentSchema);
