const router = require('express').Router();
const { authenticate, requireSuperAdmin } = require('../middleware/auth');
const service = require('../services/management.service');
const github = require('../services/github-oauth.service');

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
// Connect GitHub: the sign-in must start and finish in the dashboard, never through a Bearer or MCP token.
const browserOnly = (req, res, next) => req.authType === 'browser' ? next()
  : res.status(403).json({ error: 'Connect GitHub from the dashboard' });
router.get('/github', requireSuperAdmin, async (req, res) => res.json(await github.status()));
router.post('/github/oauth/start', requireSuperAdmin, browserOnly, async (req, res) => res.json(await github.start(req.user, req.body)));
router.post('/github/oauth/complete', requireSuperAdmin, browserOnly, async (req, res) => res.json(await github.complete(req.body, req.user)));
router.delete('/github/:name', requireSuperAdmin, async (req, res) => res.json(await github.disconnect(req.params.name)));
router.post('/iis/restart', requireSuperAdmin, async (req, res) =>
  res.status(202).json(await service.enqueue('iis.restart', req.body, req.user)));

module.exports = router;
