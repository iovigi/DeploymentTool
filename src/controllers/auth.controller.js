const User = require('../models/User');
const auth = require('../services/auth.service');

async function login(req, res) {
  const user = await auth.credentials(req);
  res.json({ token: auth.signToken(user), user: user.toSafeObject() });
}

async function startSession(req, res) {
  auth.assertBrowserRequest(req);
  const user = await auth.credentials(req);
  await auth.revokeSession(auth.readBrowserToken(req));
  auth.setBrowserCookie(req, res, await auth.createSession(user));
  res.json({ user: user.toSafeObject() });
}

async function endSession(req, res) {
  auth.assertBrowserRequest(req);
  await auth.revokeSession(auth.readBrowserToken(req));
  auth.clearBrowserCookie(req, res);
  res.sendStatus(204);
}

function me(req, res) {
  res.json({ user: req.user.toSafeObject() });
}

async function changePassword(req, res) {
  auth.requireNewPassword(req.body.newPassword);
  const user = await User.findById(req.user.id).select('+password +authVersion');
  if (!user?.active || user.authVersion !== req.user.authVersion) return res.sendStatus(401);
  await auth.confirmPassword(req, user);
  user.password = req.body.newPassword;
  await user.save();
  if (req.authType === 'browser') auth.clearBrowserCookie(req, res);
  res.json({ message: 'Password changed. Sign in again on your devices.' });
}

module.exports = { login, startSession, endSession, me, changePassword };
