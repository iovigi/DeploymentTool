const mongoose = require('mongoose');

module.exports = mongoose.model('VaultEntry', new mongoose.Schema({
  name: { type: String, required: true, unique: true },
  kind: { type: String, enum: ['database', 'smtp', 'service'], required: true },
  encrypted: { type: String, required: true, select: false },
}, { timestamps: true }));
