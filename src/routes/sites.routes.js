const router = require('express').Router();
const { authenticate, requireSuperAdmin } = require('../middleware/auth');
const { enqueue } = require('../services/management.service');
const ctrl = require('../controllers/sites.controller');

const github = require('../services/github.service');
const pipelines = require('../services/pipeline.service');

router.use(authenticate);
router.get('/', ctrl.list);
router.get('/:id', ctrl.getOne);
router.get('/:id/refs', ctrl.getRefs);
router.get('/:id/pipeline', async (req, res) => res.json(await pipelines.getPipeline(req.params.id, req.user)));
router.get('/:id/pipeline/refs', async (req, res) =>
  res.json(await pipelines.listRefs({ id: req.params.id, branch: req.query.branch || undefined }, req.user)));
router.get('/:id/github', async (req, res) => res.json(await github.activity(req.params.id, req.user)));
router.put('/:id/github', async (req, res) =>
  res.json(await github.configure({ ...req.body, id: req.params.id }, req.user)));
router.post('/', requireSuperAdmin, ctrl.create);
router.post('/import/preview', requireSuperAdmin, async (req, res) =>
  res.status(202).json(await enqueue('iis.inventory', req.body, req.user)));
router.post('/import', requireSuperAdmin, async (req, res) =>
  res.status(202).json(await enqueue('iis.import', req.body, req.user)));
router.put('/:id/secrets', requireSuperAdmin, ctrl.bindSecret);
router.put('/:id', requireSuperAdmin, ctrl.update);
router.delete('/:id', requireSuperAdmin, ctrl.remove);

module.exports = router;
