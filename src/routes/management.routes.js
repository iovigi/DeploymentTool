const router = require('express').Router();
const { authenticate, requireSuperAdmin } = require('../middleware/auth');
const service = require('../services/management.service');

router.use(authenticate);
router.get('/server', requireSuperAdmin, async (req, res) => res.json(await service.serverSnapshot(true)));
router.get('/operations', requireSuperAdmin, async (req, res) => res.json(await service.listOperations()));
router.get('/operations/:id', requireSuperAdmin, async (req, res) => {
  const operation = await service.getOperation(req.params.id);
  if (!operation) return res.status(404).json({ error: 'Operation not found' });
  res.json(operation);
});
router.get('/vault', requireSuperAdmin, async (req, res) => res.json(await service.listVault()));
router.post('/vault', requireSuperAdmin, async (req, res) =>
  res.status(202).json(await service.enqueue('vault.set', req.body, req.user)));
router.post('/iis/restart', requireSuperAdmin, async (req, res) =>
  res.status(202).json(await service.enqueue('iis.restart', req.body, req.user)));

module.exports = router;
