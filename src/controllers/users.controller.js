const User = require('../models/User');

async function list(req, res) {
  const users = await User.find().select('-password').sort({ createdAt: -1 });
  res.json(users);
}

async function create(req, res) {
  const { username, password, role } = req.body;
  if (!username || !password) {
    return res.status(400).json({ error: 'Username and password required' });
  }

  const existing = await User.findOne({ username });
  if (existing) return res.status(409).json({ error: 'Username already taken' });

  const user = await User.create({ username, password, role: role || 'operator' });
  res.status(201).json(user.toSafeObject());
}

async function update(req, res) {
  const { role, active, password } = req.body;
  const user = await User.findById(req.params.id);
  if (!user) return res.status(404).json({ error: 'User not found' });

  if (role !== undefined) user.role = role;
  if (active !== undefined) user.active = active;
  if (password) user.password = password;

  await user.save();
  res.json(user.toSafeObject());
}

async function remove(req, res) {
  if (req.params.id === req.user._id.toString()) {
    return res.status(400).json({ error: 'Cannot delete your own account' });
  }
  await User.findByIdAndDelete(req.params.id);
  res.json({ message: 'User deleted' });
}

module.exports = { list, create, update, remove };
