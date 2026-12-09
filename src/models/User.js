const mongoose = require('mongoose');
const bcrypt = require('bcryptjs');

const userSchema = new mongoose.Schema(
  {
    username: { type: String, required: true, unique: true, trim: true },
    password: { type: String, required: true, select: false },
    authVersion: { type: Number, default: 0, select: false },
    role: { type: String, enum: ['superadmin', 'admin', 'operator', 'viewer'], default: 'operator' },
    allProjects: { type: Boolean, default: false },
    projectIds: [{ type: mongoose.Schema.Types.ObjectId, ref: 'Site' }],
    active: { type: Boolean, default: true },
  },
  { timestamps: true, optimisticConcurrency: true }
);

userSchema.pre('save', async function () {
  if (!this.isNew && this.isModified(['password', 'role', 'active', 'allProjects', 'projectIds'])) {
    this.authVersion = (this.authVersion || 0) + 1;
  }
  if (this.isModified('password')) this.password = await bcrypt.hash(this.password, 12);
});

userSchema.methods.comparePassword = function (candidate) {
  return bcrypt.compare(candidate, this.password);
};

userSchema.methods.toSafeObject = function () {
  const obj = this.toObject();
  delete obj.password;
  delete obj.authVersion;
  return obj;
};

module.exports = mongoose.model('User', userSchema);
