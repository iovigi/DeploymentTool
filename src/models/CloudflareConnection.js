const mongoose = require('mongoose');

module.exports = mongoose.model('CloudflareConnection', new mongoose.Schema({
  _id: String,
  encrypted: { type: String, required: true, select: false },
}, { timestamps: true }));
