const router = require('express').Router();
const { authenticate, requireAdmin } = require('../middleware/auth');
const ctrl = require('../controllers/sites.controller');

router.use(authenticate);
router.get('/', ctrl.list);
router.get('/:id', ctrl.getOne);
router.get('/:id/refs', ctrl.getRefs);
router.post('/', requireAdmin, ctrl.create);
router.put('/:id/secrets', requireAdmin, ctrl.bindSecret);
router.put('/:id', requireAdmin, ctrl.update);
router.delete('/:id', requireAdmin, ctrl.remove);

module.exports = router;
