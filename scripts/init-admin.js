require('dotenv').config();
const mongoose = require('mongoose');
const { isNewPassword } = require('../src/services/auth.service');
const User = require('../src/models/User');

async function main() {
  const username = process.env.ADMIN_USERNAME || 'admin';
  const password = process.env.ADMIN_PASSWORD;
  if (!isNewPassword(password)) {
    throw new Error('Set ADMIN_PASSWORD to a unique password between 14 characters and 72 UTF-8 bytes');
  }
  const uri = process.env.MONGODB_URI || 'mongodb://localhost:27017/deployment-tool';
  await mongoose.connect(uri);

  const existing = await User.findOne({ username }).select('+authVersion');
  if (existing) {
    if (!['admin', 'superadmin'].includes(existing.role)) throw new Error('That username belongs to a non-admin account');
    console.log(`User '${username}' already exists. Updating password...`);
    existing.password = password;
    existing.role = 'superadmin';
    existing.active = true;
    await existing.save();
    console.log('Super administrator access configured.');
  } else {
    await User.create({ username, password, role: 'superadmin' });
    console.log(`Super administrator '${username}' created.`);
  }

  await mongoose.disconnect();
  process.exit(0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
