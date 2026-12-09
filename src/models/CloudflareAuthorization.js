const mongoose = require('mongoose');

module.exports = mongoose.model('CloudflareAuthorization', new mongoose.Schema({
  _id: String,
  user: { type: mongoose.Schema.Types.ObjectId, required: true },
  authVersion: { type: Number, required: true },
  clientId: String,
  redirectUri: String,
  verifier: String,
  expiresAt: { type: Date, index: { expires: 0 } },
}));
