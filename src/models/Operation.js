const mongoose = require('mongoose');

const schema = new mongoose.Schema({
  kind: { type: String, required: true },
  payload: { type: mongoose.Schema.Types.Mixed, required: true, select: false },
  requestedBy: { type: String, required: true },
  status: { type: String, enum: ['pending', 'running', 'success', 'failed'], default: 'pending' },
  result: mongoose.Schema.Types.Mixed,
  error: String,
  startedAt: Date,
  finishedAt: Date,
}, { timestamps: true });
schema.index({ status: 1, createdAt: 1 });

module.exports = mongoose.model('Operation', schema);
