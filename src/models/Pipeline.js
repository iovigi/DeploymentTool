const mongoose = require('mongoose');

// Read-only index of local pipeline files, published by the worker so the dashboard can show which sites
// deploy through a release pipeline. The worker always re-reads the file itself before running it.
const schema = new mongoose.Schema({
  _id: String, // lower-case IIS site name, or "invalid:<file>" for files that failed validation
  site: String,
  file: String,
  valid: Boolean,
  error: String,
  summary: mongoose.Schema.Types.Mixed,
  syncedAt: Date,
}, { minimize: false });

module.exports = mongoose.model('Pipeline', schema);
