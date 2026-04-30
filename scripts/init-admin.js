require('dotenv').config({ path: require('path').join(__dirname, '../.env') });
const mongoose = require('mongoose');
const User = require('../src/models/User');

async function main() {
  const uri = process.env.MONGODB_URI || 'mongodb://localhost:27017/deployment-tool';
  await mongoose.connect(uri);
  console.log('Connected to MongoDB');

  const username = process.env.ADMIN_USERNAME || 'admin';
  const password = process.env.ADMIN_PASSWORD || 'Admin123!';

  const existing = await User.findOne({ username });
  if (existing) {
    console.log(`User '${username}' already exists. Updating password...`);
    existing.password = password;
    await existing.save();
    console.log('Password updated.');
  } else {
    await User.create({ username, password, role: 'admin' });
    console.log(`Admin user '${username}' created.`);
  }

  await mongoose.disconnect();
  process.exit(0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
