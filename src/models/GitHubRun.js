const mongoose = require('mongoose');

const schema = new mongoose.Schema({
  _id: String,
  site: { type: mongoose.Schema.Types.ObjectId, required: true },
  repository: String,
  runId: Number,
  workflowId: Number,
  workflowName: String,
  branch: String,
  event: String,
  attempt: Number,
  commit: String,
  status: String,
  conclusion: String,
  statusRank: Number,
  runUpdatedAt: Date,
});

schema.index({ site: 1, runUpdatedAt: -1 });
module.exports = mongoose.model('GitHubRun', schema);
