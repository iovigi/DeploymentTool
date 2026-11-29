const { z } = require('zod');
const { requireNewPassword } = require('../services/auth.service');
const User = require('../models/User');
const roleField = z.enum(['admin', 'operator']);
const createUser = z.object({
  username: z.string().trim().min(1).max(128).refine(value => !/[\x00-\x1f\x7f]/.test(value), 'Invalid username'),
  password: z.string(), role: roleField.default('operator'),
});
const updateUser = z.object({ role: roleField.optional(), active: z.boolean().optional(), password: z.string().optional() });

async function list(req, res) {
  const users = await User.find().select('-password').sort({ createdAt: -1 });
  res.json(users);
}

async function create(req, res) {
  const { username, password, role } = createUser.parse(req.body);
  requireNewPassword(password);
  const existing = await User.findOne({ username });
  if (existing) return res.status(409).json({ error: 'Username already taken' });

  const user = await User.create({ username, password, role });
  res.status(201).json(user.toSafeObject());
}

async function update(req, res) {
  const { role, active, password } = updateUser.parse(req.body);
  if (password !== undefined) requireNewPassword(password);
  if (req.params.id.toLowerCase() === req.user.id && (role === 'operator' || active === false)) {
    return res.status(400).json({ error: 'Ask another administrator to change your own role or deactivate your account' });
  }
  const user = await User.findById(req.params.id).select('+authVersion');
  if (!user) return res.status(404).json({ error: 'User not found' });

  if (role !== undefined) user.role = role;
  if (active !== undefined) user.active = active;
  if (password) user.password = password;

  await user.save();
  res.json(user.toSafeObject());
}

async function remove(req, res) {
  if (req.params.id.toLowerCase() === req.user.id) {
    return res.status(400).json({ error: 'Cannot delete your own account' });
  }
  await User.findByIdAndDelete(req.params.id);
  res.json({ message: 'User deleted' });
}

module.exports = { list, create, update, remove };
