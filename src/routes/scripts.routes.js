const router = require('express').Router();
const { authenticate, requireSuperAdmin } = require('../middleware/auth');
const ctrl = require('../controllers/scripts.controller');

router.use(authenticate, requireSuperAdmin);
router.get('/', ctrl.list);
router.get('/:id', ctrl.getOne);
router.post('/', ctrl.create);
router.put('/:id', ctrl.update);
router.delete('/:id', ctrl.remove);
router.post('/run', ctrl.run);

module.exports = router;
