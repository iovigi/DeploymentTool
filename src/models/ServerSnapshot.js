const mongoose = require('mongoose');

module.exports = mongoose.model('ServerSnapshot', new mongoose.Schema({
  _id: String,
  sampledAt: Date,
  iis: mongoose.Schema.Types.Mixed,
  metrics: mongoose.Schema.Types.Mixed,
  events: [mongoose.Schema.Types.Mixed],
  technologies: mongoose.Schema.Types.Mixed,
  sampleErrors: [String],
}));
