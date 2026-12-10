const { createHash, createHmac, randomBytes } = require('node:crypto');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const User = require('../models/User');
const Session = require('../models/AuthSession');
const Attempt = require('../models/AuthAttempt');

const audience = 'deploymenttool-api';
const issuer = 'deploymenttool';
const lifetime = 8 * 60 * 60 * 1000;
const windowMs = 15 * 60 * 1000;
const dummyPasswordHash = '$2a$12$rfUwwRPScKgp8tjxjJR8veIHbSENBrsXptD.aX70TjlzD.5ss60Ny';
const validId = /^[a-f0-9]{24}$/i;
const secureCookie = '__Host-dt_session';
const localCookie = 'dt_session';
const localHost = /^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d{1,5})?$/i;
const mutationMethods = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

function requestError(status, message, fields = {}) {
  return Object.assign(new Error(message), { status, ...fields });
}

function isNewPassword(password) {
  return typeof password === 'string' && [...password].length >= 14 &&
    Buffer.byteLength(password) <= 72 && !password.includes('\0') && password.trim().length > 0;
}

function requireNewPassword(password) {
  if (!isNewPassword(password)) throw requestError(400, 'Use a password with at least 14 characters and at most 72 UTF-8 bytes');
}

function validCredential(password) {
  return typeof password === 'string' && password.length > 0 &&
    Buffer.byteLength(password) <= 72 && !password.includes('\0');
}

function usesLoopbackHTTP(req) {
  return process.env.AUTH_ALLOW_INSECURE_LOOPBACK === 'true' &&
    process.env.NODE_ENV !== 'production' && localHost.test(req.get('host') || '') &&
    ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket?.remoteAddress);
}

function assertBrowserRequest(req) {
  const origin = req.get('Origin');
  let expected = process.env.PUBLIC_ORIGIN || 'https://' + req.get('host');
  if (usesLoopbackHTTP(req) && origin === 'http://' + req.get('host')) expected = origin;
  if (req.get('X-DeploymentTool-Request') !== '1' || origin !== expected ||
      req.get('Sec-Fetch-Site') === 'cross-site' ||
      (!expected.startsWith('https://') && !usesLoopbackHTTP(req))) {
    throw requestError(403, 'Browser request must come from the dashboard origin');
  }
}

function cookieOptions(req) {
  const secure = !usesLoopbackHTTP(req);
  return { secure, httpOnly: true, sameSite: 'strict', path: '/' };
}

function setBrowserCookie(req, res, token) {
  const options = cookieOptions(req);
  res.cookie(options.secure ? secureCookie : localCookie, token, { ...options, maxAge: lifetime });
}

function clearBrowserCookie(req, res) {
  const options = cookieOptions(req);
  res.clearCookie(options.secure ? secureCookie : localCookie, options);
}

function readBrowserToken(req) {
  const cookie = cookieOptions(req).secure ? secureCookie : localCookie;
  for (const part of (req.get('Cookie') || '').split(';')) {
    const value = part.trim();
    if (value.startsWith(cookie + '=')) {
      const token = value.slice(cookie.length + 1);
      return /^[A-Za-z0-9_-]{43}$/.test(token) ? token : null;
    }
  }
  return null;
}

const hashToken = token => createHash('sha256').update(token).digest('hex');

async function createSession(user) {
  const token = randomBytes(32).toString('base64url');
  await Session.create({
    _id: hashToken(token),
    userId: user._id,
    authVersion: user.authVersion,
    expiresAt: new Date(Date.now() + lifetime),
  });
  return token;
}

async function revokeSession(token) {
  if (token) await Session.deleteOne({ _id: hashToken(token) });
}

async function browserIdentity(token) {
  if (!token) return null;
  const session = await Session.findOne({ _id: hashToken(token), expiresAt: { $gt: new Date() } }).lean();
  return session && { id: session.userId, version: session.authVersion };
}

function signToken(user) {
  return jwt.sign({ id: user.id, version: user.authVersion }, process.env.JWT_SECRET, {
    algorithm: 'HS256', issuer, audience, expiresIn: process.env.JWT_EXPIRES_IN || '8h',
  });
}

function bearerIdentity(token) {
  try {
    const payload = jwt.verify(token, process.env.JWT_SECRET, { algorithms: ['HS256'], issuer, audience });
    if (typeof payload.id === 'string' && validId.test(payload.id) && Number.isSafeInteger(payload.version) &&
      Number.isSafeInteger(payload.exp)) return payload;
  } catch { }
  return null;
}

async function reserveAttempt(key, limit, interval) {
  const hash = createHmac('sha256', process.env.JWT_SECRET).update(key).digest('hex');
  const id = interval + ':' + hash;
  const expiresAt = new Date((interval + 1) * windowMs);
  try {
    await Attempt.updateOne({ _id: id, count: { $lt: limit } }, {
      $inc: { count: 1 }, $setOnInsert: { expiresAt },
    }, { upsert: true });
  } catch (err) {
    if (err.code !== 11000) throw err;
    // A concurrent first request can win the insert without reaching the limit.
    const retry = await Attempt.updateOne({ _id: id, count: { $lt: limit } }, { $inc: { count: 1 } });
    if (!retry.matchedCount) {
      throw requestError(429, 'Too many attempts. Try again later.', { retryAfter: Math.max(1, Math.ceil((+expiresAt - Date.now()) / 1000)) });
    }
  }
  return id;
}

async function credentials(req) {
  const { password } = req.body;
  const username = typeof req.body.username === 'string' ? req.body.username.trim() : '';
  if (!username || username.length > 128 || !validCredential(password)) {
    throw requestError(400, 'Enter a username and password');
  }
  const ip = req.ip || req.socket?.remoteAddress || 'iis-pipe';
  const interval = Math.floor(Date.now() / windowMs);
  await reserveAttempt('ip:' + ip, 60, interval);
  const name = username.toLowerCase();
  const local = await reserveAttempt('login:' + ip + ':' + name, 5, interval);
  const account = await reserveAttempt('account:' + name, 20, interval);
  const user = await User.findOne({ username, active: true }).select('+password +authVersion');
  const valid = await bcrypt.compare(password, user?.password || dummyPasswordHash);
  if (!valid || !user) throw requestError(401, 'Invalid username or password');
  await Attempt.deleteMany({ _id: { $in: [local, account] } });
  return user;
}

async function confirmPassword(req, user) {
  const { currentPassword } = req.body;
  if (!validCredential(currentPassword)) throw requestError(400, 'Enter your current password');
  const attempt = await reserveAttempt('password:' + user.id, 5, Math.floor(Date.now() / windowMs));
  if (!await user.comparePassword(currentPassword)) throw requestError(403, 'Current password is incorrect');
  await Attempt.deleteOne({ _id: attempt });
}

module.exports = { reserveAttempt,
  assertBrowserRequest, mutationMethods, readBrowserToken, setBrowserCookie, clearBrowserCookie,
  createSession, revokeSession, browserIdentity, signToken, bearerIdentity, credentials, confirmPassword,
  requireNewPassword, isNewPassword,
};
