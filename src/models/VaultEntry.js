const mongoose = require('mongoose');

module.exports = mongoose.model('VaultEntry', new mongoose.Schema({
  name: { type: String, required: true, unique: true },
  kind: { type: String, enum: ['database', 'smtp', 'service'], required: true },
  encrypted: { type: String, required: true, select: false },
  // Set when the entry holds a token from "Connect GitHub" in the dashboard.
  github: {
    type: new mongoose.Schema({ login: String, scopes: [String], connectedBy: String, expiresAt: Date, refreshExpiresAt: Date }, { _id: false }),
    default: undefined,
  },
}, { timestamps: true }));
