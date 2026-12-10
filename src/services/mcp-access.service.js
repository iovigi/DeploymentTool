const { createHash, randomBytes } = require('node:crypto');
const { z } = require('zod');
const Access = require('../models/McpAccess');
const User = require('../models/User');
const Site = require('../models/Site');
const { isSuperAdmin, projectScope } = require('./access.service');

const roles = ['viewer', 'operator', 'admin', 'superadmin'];
const grantRoles = ['viewer', 'operator', 'admin', 'mail_reader', 'superadmin'];
const id = z.string().regex(/^[a-f0-9]{24}$/i);
const ttl = 30 * 24 * 60 * 60 * 1000;
const digest = value => createHash('sha256').update(value).digest('hex');
const random = () => randomBytes(32).toString('base64url');
const fail = (status, message) => Object.assign(new Error(message), { status });
const grantInput = z.object({
  name: z.string().trim().min(1).max(100),
  role: z.enum(grantRoles),
  allProjects: z.boolean().default(false),
  projectIds: z.array(id).max(250).default([]),
});

function origin() {
  try {
    const url = new URL(process.env.PUBLIC_ORIGIN);
    if (url.protocol === 'https:' && url.origin === process.env.PUBLIC_ORIGIN) return url.origin;
  } catch {}
  return null;
}

function allowedRoles(user) {
  if (isSuperAdmin(user)) return grantRoles;
  return roles.slice(0, roles.indexOf(user.role) + 1);
}

async function makeGrant(input, user) {
  const grant = grantInput.parse(input);
  if (!allowedRoles(user).includes(grant.role)) throw fail(403, 'The role exceeds your account permissions');
  if (grant.role === 'mail_reader') {
    grant.projectIds = [];
    grant.allProjects = false;
  }
  const projectIds = [...new Set(grant.projectIds.map(value => value.toLowerCase()))];
  if (grant.role === 'superadmin' && !grant.allProjects) {
    throw fail(400, 'Super administrator access requires all projects');
  }
  if (projectIds.length && await Site.countDocuments({
    $and: [{ _id: { $in: projectIds } }, projectScope(user)],
  }) !== projectIds.length) throw fail(403, 'One or more projects are unavailable to your account');
  return {
    ...grant, projectIds: grant.allProjects ? [] : projectIds, user: user._id.toString(), authVersion: user.authVersion,
  };
}

async function issue(grant, { clientId, resource } = {}) {
  const token = 'dtm_' + random();
  const refresh = clientId ? 'dtr_' + random() : undefined;
  const now = Date.now();
  const expiresAt = new Date(now + ttl);
  const accessUntil = clientId ? new Date(now + 3600000) : expiresAt;
  const record = await Access.create({
    ...grant, clientId, resource, expiresAt, accessUntil, accessHash: digest(token),
    ...(refresh && { refreshHash: digest(refresh) }),
  });
  return { id: record.id, token, refresh, expiresAt, expiresIn: (accessUntil - now) / 1000 };
}

async function owner(record) {
  if (!record) return null;
  const user = await User.findById(record.user).select('+authVersion');
  return user?.active && user.authVersion === record.authVersion && allowedRoles(user).includes(record.role) ? user : null;
}

async function resolve(token) {
  const now = new Date();
  const record = await Access.findOne({ accessHash: digest(token), expiresAt: { $gt: now }, accessUntil: { $gt: now } }).lean();
  const user = await owner(record);
  if (!user || (record.resource && record.resource !== origin() + '/mcp')) return null;
  const userWide = isSuperAdmin(user) || user.allProjects;
  const allProjects = Boolean(record.allProjects && userWide);
  const existing = (user.projectIds || []).map(String);
  const projectIds = record.allProjects ? existing : record.projectIds.map(String).filter(id => userWide || existing.includes(id));
  return { _id: user._id, id: user.id, username: user.username, role: record.role, allProjects, projectIds, mcpConnection: record._id };
}

async function rotate(refresh, clientId, resource) {
  const query = { refreshHash: digest(refresh), clientId, resource, expiresAt: { $gt: new Date() } };
  const existing = await Access.findOne(query).lean();
  if (!await owner(existing)) return null;
  const token = 'dtm_' + random();
  const replacement = 'dtr_' + random();
  const accessUntil = new Date(Math.min(Date.now() + 3600000, +existing.expiresAt));
  const result = await Access.updateOne({ _id: existing._id, ...query }, {
    $set: { accessHash: digest(token), refreshHash: digest(replacement), accessUntil },
  });
  return result.matchedCount ? { token, refresh: replacement, expiresIn: Math.ceil((+accessUntil - Date.now()) / 1000) } : null;
}

function list(user) {
  return Access.find({ user: user._id, expiresAt: { $gt: new Date() } })
    .select('name role projectIds allProjects expiresAt createdAt clientId authVersion').sort({ createdAt: -1 }).lean();
}

async function revoke(value, user) {
  const result = await Access.deleteOne({ _id: id.parse(value), user: user._id });
  if (!result.deletedCount) throw fail(404, 'MCP connection not found');
}

module.exports = { allowedRoles, origin, makeGrant, issue, owner, resolve, rotate, list, revoke, digest, random, fail, id };
