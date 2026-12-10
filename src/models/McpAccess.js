const mongoose = require('mongoose');

const schema = new mongoose.Schema({
  user: { type: mongoose.Schema.Types.ObjectId, required: true, index: true },
  authVersion: { type: Number, required: true },
  name: { type: String, required: true },
  role: { type: String, enum: ['viewer', 'operator', 'admin', 'mail_reader', 'superadmin'], required: true },
  projectIds: [mongoose.Schema.Types.ObjectId],
  allProjects: Boolean,
  resource: String,
  clientId: String,
  accessHash: { type: String, index: { unique: true, sparse: true }, select: false },
  refreshHash: { type: String, index: { unique: true, sparse: true }, select: false },
  accessUntil: Date,
  expiresAt: { type: Date, index: { expires: 0 } },
}, { timestamps: true });

module.exports = mongoose.model('McpAccess', schema);
