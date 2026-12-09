const { isSuperAdmin } = require('../services/access.service');
const User = require('../models/User');
const auth = require('../services/auth.service');

async function authenticate(req, res, next) {
  const header = req.get('Authorization');
  const browser = !header && req.baseUrl.startsWith('/api/');
  const identity = browser ? await auth.browserIdentity(auth.readBrowserToken(req)) :
    header?.startsWith('Bearer ') ? auth.bearerIdentity(header.slice(7)) : null;
  if (!identity) return res.set('X-DeploymentTool-Auth', 'required').status(401).json({ error: 'Sign in to continue' });
  const user = await User.findById(identity.id).select('+authVersion');
  if (!user?.active || user.authVersion !== identity.version) {
    return res.set('X-DeploymentTool-Auth', 'required').status(401).json({ error: 'Session expired. Sign in again.' });
  }
  if (browser && auth.mutationMethods.has(req.method)) auth.assertBrowserRequest(req);
  req.authType = browser ? 'browser' : 'bearer';
  req.user = user;
  next();
}

function requireSuperAdmin(req, res, next) {
  if (!isSuperAdmin(req.user)) {
    return res.status(403).json({ error: 'Super administrator access required' });
  }
  next();
}

module.exports = { authenticate, requireSuperAdmin };
