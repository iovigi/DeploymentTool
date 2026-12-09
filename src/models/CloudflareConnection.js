const mongoose = require('mongoose');

module.exports = mongoose.model('CloudflareConnection', new mongoose.Schema({
  _id: String,
  mode: { type: String, enum: ['token', 'oauth'], default: 'token' },
  refreshUntil: Date,
  encrypted: { type: String, required: true, select: false },
}, { timestamps: true }));
