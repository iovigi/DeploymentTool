const mongoose = require('mongoose');

// A pending "Connect GitHub" sign-in. The state value is stored only as a hash and expires after ten minutes.
module.exports = mongoose.model('GitHubAuthorization', new mongoose.Schema({
  _id: String,
  user: { type: mongoose.Schema.Types.ObjectId, required: true },
  authVersion: { type: Number, required: true },
  vaultName: String,
  redirectUri: String,
  verifier: String,
  expiresAt: { type: Date, index: { expires: 0 } },
}));
