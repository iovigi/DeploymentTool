const { z } = require('zod');
const { requireNewPassword } = require('../services/auth.service');
const User = require('../models/User');
const Site = require('../models/Site');
const { isSuperAdmin } = require('../services/access.service');
const roleField = z.enum(['admin', 'operator', 'viewer']);
const accessFields = {
  allProjects: z.boolean().optional(),
  projectIds: z.array(z.string().regex(/^[a-f0-9]{24}$/i))
    .transform(ids => [...new Set(ids.map(id => id.toLowerCase()))]).optional(),
};
const createUser = z.object({
  username: z.string().trim().min(1).max(128).refine(value => !/[\x00-\x1f\x7f]/.test(value), 'Invalid username'),
  password: z.string(), role: roleField.default('viewer'), ...accessFields,
});
const updateUser = z.object({ role: roleField.optional(), active: z.boolean().optional(), password: z.string().optional(), ...accessFields });

async function validateProjects(ids) {
  if (ids?.length && await Site.countDocuments({ _id: { $in: ids } }) !== ids.length) {
    throw Object.assign(new Error('One or more selected projects no longer exist'), { status: 400 });
  }
}

async function list(req, res) {
  const users = await User.find().select('-password').sort({ createdAt: -1 });
  res.json(users);
}

async function create(req, res) {
  const { username, password, role, allProjects, projectIds } = createUser.parse(req.body);
  requireNewPassword(password);
  const existing = await User.findOne({ username });
  if (existing) return res.status(409).json({ error: 'Username already taken' });

  await validateProjects(projectIds);
  const user = await User.create({ username, password, role, allProjects, projectIds });
  res.status(201).json(user.toSafeObject());
}

async function update(req, res) {
  const { role, active, password, allProjects, projectIds } = updateUser.parse(req.body);
  if (password !== undefined) requireNewPassword(password);
  const user = await User.findById(req.params.id).select('+authVersion');
  if (!user) return res.status(404).json({ error: 'User not found' });
  if (isSuperAdmin(user)) {
    return res.status(403).json({ error: 'Super administrator accounts are managed by the local bootstrap command or their own password settings' });
  }
  await validateProjects(projectIds);

  if (role !== undefined) user.role = role;
  if (active !== undefined) user.active = active;
  if (password) user.password = password;
  if (allProjects !== undefined) user.allProjects = allProjects;
  if (projectIds !== undefined) user.projectIds = projectIds;

  await user.save();
  res.json(user.toSafeObject());
}

async function remove(req, res) {
  const removed = await User.findOneAndDelete({ _id: req.params.id, role: { $ne: 'superadmin' } });
  if (!removed) {
    if (await User.exists({ _id: req.params.id })) return res.status(403).json({ error: 'Super administrator accounts cannot be deleted here' });
    return res.status(404).json({ error: 'User not found' });
  }
  res.json({ message: 'User deleted' });
}

module.exports = { list, create, update, remove };
