const Script = require('../models/Script');
const { enqueue } = require('../services/management.service');

async function list(req, res) {
  const scripts = await Script.find().sort({ name: 1 });
  res.json(scripts);
}

async function getOne(req, res) {
  const script = await Script.findById(req.params.id);
  if (!script) return res.status(404).json({ error: 'Script not found' });
  res.json(script);
}

async function create(req, res) {
  const { name, description, type, content } = req.body;
  if (!name || !content) return res.status(400).json({ error: 'Name and content required' });

  const script = await Script.create({
    name,
    description: description || '',
    type: type || 'powershell',
    content,
    createdBy: req.user._id,
  });
  res.status(201).json(script);
}

async function update(req, res) {
  const script = await Script.findById(req.params.id);
  if (!script) return res.status(404).json({ error: 'Script not found' });

  ['name', 'description', 'type', 'content'].forEach((f) => {
    if (req.body[f] !== undefined) script[f] = req.body[f];
  });
  await script.save();
  res.json(script);
}

async function remove(req, res) {
  await Script.findByIdAndDelete(req.params.id);
  res.json({ message: 'Script deleted' });
}

async function run(req, res) {
  if (req.body.type && req.body.type !== 'powershell') {
    return res.status(400).json({ error: 'Worker execution requires an approved PowerShell script' });
  }
  res.status(202).json(await enqueue('script.run', req.body, req.user));
}

module.exports = { list, getOne, create, update, remove, run };
