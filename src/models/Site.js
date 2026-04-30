const mongoose = require('mongoose');

const bindingSchema = new mongoose.Schema(
  {
    protocol: { type: String, enum: ['http', 'https'], default: 'http' },
    port: { type: Number, default: 80 },
    hostname: { type: String, default: '' },
  },
  { _id: false }
);

const siteSchema = new mongoose.Schema(
  {
    name: { type: String, required: true, unique: true, trim: true },
    physicalPath: { type: String, required: true },
    appPoolName: { type: String, default: '' },
    bindings: { type: [bindingSchema], default: [{ protocol: 'http', port: 80, hostname: '' }] },
    gitRepo: { type: String, default: '' },
    gitBranch: { type: String, default: 'main' },
    preDeployScript: { type: String, default: '' },
    postDeployScript: { type: String, default: '' },
    lastDeployedAt: { type: Date },
    lastDeployedRef: { type: String },
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
  },
  { timestamps: true }
);

module.exports = mongoose.model('Site', siteSchema);
