const router = require('express').Router();
const { authenticate, requireSuperAdmin } = require('../middleware/auth');
const { enqueue, siteId } = require('../services/management.service');
const ctrl = require('../controllers/sites.controller');

const github = require('../services/github.service');
const pipelines = require('../services/pipeline.service');
const hostnames = require('../services/hostname.service');

router.use(authenticate);
const warmup = require('../services/warmup.service');
router.get('/warmup/status', async (req, res) => res.json(await warmup.status(req.user)));
router.get('/:id/warmup', async (req, res) => res.json(await warmup.status(req.user, siteId.parse(req.params).id)));
router.put('/:id/warmup', async (req, res) => res.json(await warmup.configure({ ...req.body, id: req.params.id }, req.user)));
router.get('/', ctrl.list);
router.get('/:id', ctrl.getOne);
router.get('/:id/refs', ctrl.getRefs);
router.get('/:id/pipeline', async (req, res) => res.json(await pipelines.getPipeline(req.params.id, req.user)));
router.get('/:id/pipeline/refs', async (req, res) =>
  res.json(await pipelines.listRefs({ id: req.params.id, branch: req.query.branch || undefined }, req.user)));
router.get('/:id/github', async (req, res) => res.json(await github.activity(req.params.id, req.user)));
router.route('/:id/github').put(saveTriggers).post(saveTriggers);
async function saveTriggers(req, res) {
  res.json(await github.configure({ ...req.body, id: req.params.id }, req.user));
}
// Tenant hostnames (custom restaurant domains and platform subdomains). Writes need project admin rights.
router.get('/:id/hostname-policy', async (req, res) => res.json(await hostnames.getPolicy(req.params.id, req.user)));
router.put('/:id/hostname-policy', requireSuperAdmin, async (req, res) => res.json(await hostnames.setPolicy(req.params.id, req.body, req.user)));
router.get('/:id/hostnames', async (req, res) => res.json(await hostnames.list(req.params.id, req.user)));
router.post('/:id/hostnames', async (req, res) => res.status(201).json(await hostnames.register(req.params.id, req.body, req.user)));
router.get('/:id/hostnames/:hostname', async (req, res) => res.json(await hostnames.get(req.params.id, req.params.hostname, req.user)));
router.post('/:id/hostnames/:hostname/activate', async (req, res) =>
  res.status(202).json(await hostnames.activate(req.params.id, req.params.hostname, req.user)));
router.post('/:id/hostnames/:hostname/check', async (req, res) =>
  res.status(202).json(await hostnames.check(req.params.id, req.params.hostname, req.user)));
router.delete('/:id/hostnames/:hostname', async (req, res) =>
  res.status(202).json(await hostnames.remove(req.params.id, req.params.hostname, req.user)));
router.post('/', requireSuperAdmin, ctrl.create);
router.post('/import/preview', requireSuperAdmin, async (req, res) =>
  res.status(202).json(await enqueue('iis.inventory', req.body, req.user)));
router.post('/import', requireSuperAdmin, async (req, res) =>
  res.status(202).json(await enqueue('iis.import', req.body, req.user)));
router.put('/:id/secrets', requireSuperAdmin, ctrl.bindSecret);
router.put('/:id', requireSuperAdmin, ctrl.update);
router.delete('/:id', requireSuperAdmin, ctrl.remove);

module.exports = router;
