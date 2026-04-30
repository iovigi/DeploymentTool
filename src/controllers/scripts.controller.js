const Script = require('../models/Script');
const scriptService = require('../services/script.service');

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
  const { content, type } = req.body;
  if (!content) return res.status(400).json({ error: 'Content required' });

  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders();

  const send = (obj) => res.write(`data: ${JSON.stringify(obj)}\n\n`);

  const proc = scriptService.runScript({
    type: type || 'powershell',
    content,
    onData: (d) => d.split('\n').filter(Boolean).forEach((l) => send({ log: l })),
    onError: (d) => d.split('\n').filter(Boolean).forEach((l) => send({ log: `[stderr] ${l}` })),
    onClose: (code) => {
      send({ done: true, exitCode: code });
      res.end();
    },
  });

  req.on('close', () => {
    try { proc.kill(); } catch {}
  });
}

module.exports = { list, getOne, create, update, remove, run };
