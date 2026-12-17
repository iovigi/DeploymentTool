require('dotenv').config();
const mongoose = require('mongoose');
const app = require('./src/app');

async function start() {
  if (!process.env.JWT_SECRET || process.env.JWT_SECRET.length < 32 ||
      process.env.JWT_SECRET === 'change-this-to-a-long-random-secret') {
    throw new Error('Configure a random JWT_SECRET of at least 32 characters');
  }
  if (process.env.AUTH_TRUST_PROXY) app.set('trust proxy', process.env.AUTH_TRUST_PROXY);
  await mongoose.connect(process.env.MONGODB_URI || 'mongodb://localhost:27017/deployment-tool');
  await Promise.all([
    require('./src/models/Deployment').createIndexes(),
    require('./src/models/GitHubRun').createIndexes(),
    require('./src/models/Site').createIndexes(),
    require('./src/models/AuthSession').createIndexes(),
    require('./src/models/AuthAttempt').createIndexes(),
  ]);
  require('./src/telemetry/store').startRetention();
  const endpoint = process.env.PORT || '3000';
  const listening = () => console.log('DeploymentTool listening');
  if (/^\d+$/.test(endpoint)) {
    const local = process.env.AUTH_ALLOW_INSECURE_LOOPBACK === 'true' && process.env.NODE_ENV !== 'production';
    app.listen(Number(endpoint), local ? '127.0.0.1' : undefined, listening);
  } else {
    app.listen(endpoint, listening);
  }
}

start().catch(err => {
  console.error('Startup failed:', err.name, err.message);
  process.exit(1);
});
