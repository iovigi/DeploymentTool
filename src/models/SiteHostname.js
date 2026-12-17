const mongoose = require('mongoose');

// A restaurant (tenant) hostname routed to a managed IIS site: its own SNI binding and its own
// Let's Encrypt certificate. Only verified, explicitly registered hostnames ever get a binding.
const schema = new mongoose.Schema({
  site: { type: mongoose.Schema.Types.ObjectId, ref: 'Site', required: true, index: true },
  hostname: { type: String, required: true, unique: true },
  kind: { type: String, enum: ['subdomain', 'custom'], required: true },
  status: { type: String, enum: ['pending', 'provisioning', 'active', 'failed', 'removing'], default: 'pending' },
  // Value of the TXT record `<verificationPrefix>.<hostname>` that proves control of a custom domain.
  token: { type: String, required: true },
  verifiedAt: Date,
  activatedAt: Date,
  dns: {
    type: new mongoose.Schema({ zoneId: String, recordId: String, managed: Boolean }, { _id: false }),
    default: undefined,
  },
  certificate: {
    type: new mongoose.Schema({ thumbprint: String, notAfter: Date, renewalId: String }, { _id: false }),
    default: undefined,
  },
  health: {
    type: new mongoose.Schema({
      checkedAt: Date, ok: Boolean, tls: Boolean, httpStatus: Number, certificateNotAfter: Date, error: String,
    }, { _id: false }),
    default: undefined,
  },
  lastOperation: { type: mongoose.Schema.Types.ObjectId },
  error: String,
  requestedBy: String,
}, { timestamps: true });

module.exports = mongoose.model('SiteHostname', schema);
