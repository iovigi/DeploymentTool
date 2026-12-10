const mongoose = require('mongoose');

const client = new mongoose.Schema({
  _id: String,
  name: String,
  redirectUris: [String],
  method: String,
  secretHash: { type: String, select: false },
  expiresAt: { type: Date, index: { expires: 0 } },
});
const exchange = new mongoose.Schema({
  _id: String,
  type: { type: String, enum: ['consent', 'code'] },
  clientId: String,
  redirectUri: String,
  state: String,
  challenge: String,
  resource: String,
  access: mongoose.Schema.Types.Mixed,
  expiresAt: { type: Date, index: { expires: 0 } },
});

module.exports = {
  Client: mongoose.model('McpOAuthClient', client),
  Exchange: mongoose.model('McpOAuthExchange', exchange),
};
