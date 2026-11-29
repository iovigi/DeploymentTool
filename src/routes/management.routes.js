const router = require('express').Router();
const { authenticate, requireAdmin } = require('../middleware/auth');
const service = require('../services/management.service');

router.use(authenticate);
router.get('/server', async (req, res) => res.json(await service.serverSnapshot(req.user.role === 'admin')));
router.get('/operations', requireAdmin, async (req, res) => res.json(await service.listOperations()));
router.get('/operations/:id', requireAdmin, async (req, res) => {
  const operation = await service.getOperation(req.params.id);
  if (!operation) return res.status(404).json({ error: 'Operation not found' });
  res.json(operation);
});
router.get('/vault', requireAdmin, async (req, res) => res.json(await service.listVault()));
router.post('/vault', requireAdmin, async (req, res) =>
  res.status(202).json(await service.enqueue('vault.set', req.body, req.user)));
router.post('/iis/restart', requireAdmin, async (req, res) =>
  res.status(202).json(await service.enqueue('iis.restart', req.body, req.user)));

module.exports = router;
