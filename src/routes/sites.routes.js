const router = require('express').Router();
const { authenticate, requireAdmin } = require('../middleware/auth');
const ctrl = require('../controllers/sites.controller');

const github = require('../services/github.service');

router.use(authenticate);
router.get('/', ctrl.list);
router.get('/:id', ctrl.getOne);
router.get('/:id/refs', ctrl.getRefs);
router.get('/:id/github', async (req, res) => res.json(await github.activity(req.params.id)));
router.put('/:id/github', requireAdmin, async (req, res) =>
  res.json(await github.configure({ ...req.body, id: req.params.id })));
router.post('/', requireAdmin, ctrl.create);
router.put('/:id/secrets', requireAdmin, ctrl.bindSecret);
router.put('/:id', requireAdmin, ctrl.update);
router.delete('/:id', requireAdmin, ctrl.remove);

module.exports = router;
