const mongoose = require('mongoose');

const schema = new mongoose.Schema({
  kind: { type: String, required: true },
  payload: { type: mongoose.Schema.Types.Mixed, required: true, select: false },
  requestedBy: { type: String, required: true },
  site: { type: mongoose.Schema.Types.ObjectId },
  mcpConnection: { type: mongoose.Schema.Types.ObjectId },
  status: { type: String, enum: ['pending', 'running', 'success', 'failed'], default: 'pending' },
  result: mongoose.Schema.Types.Mixed,
  error: String,
  startedAt: Date,
  finishedAt: Date,
  // minimize: false keeps an empty `{}` payload. Mongoose otherwise drops it on save, and the worker
  // then rejects jobs such as hosts.read with "Job contains invalid configuration".
}, { timestamps: true, minimize: false });
schema.index({ status: 1, createdAt: 1 });

module.exports = mongoose.model('Operation', schema);
