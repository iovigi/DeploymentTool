require('dotenv').config();
const mongoose = require('mongoose');
const app = require('./src/app');

async function start() {
  if (!process.env.JWT_SECRET || process.env.JWT_SECRET.length < 32 ||
      process.env.JWT_SECRET === 'change-this-to-a-long-random-secret') {
    throw new Error('Configure a random JWT_SECRET of at least 32 characters');
  }
  await mongoose.connect(process.env.MONGODB_URI || 'mongodb://localhost:27017/deployment-tool');
  await Promise.all([
    require('./src/models/Deployment').createIndexes(),
    require('./src/models/GitHubRun').createIndexes(),
    require('./src/models/Site').createIndexes(),
  ]);
  const endpoint = process.env.PORT || '3000';
  app.listen(/^\d+$/.test(endpoint) ? Number(endpoint) : endpoint, () => console.log('DeploymentTool listening'));
}

start().catch(err => {
  console.error('Startup failed:', err.name, err.message);
  process.exit(1);
});
