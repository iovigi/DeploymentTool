const router = require('express').Router();
const { authenticate, requireSuperAdmin } = require('../middleware/auth');
const ctrl = require('../controllers/users.controller');

router.use(authenticate, requireSuperAdmin);
router.get('/', ctrl.list);
router.post('/', ctrl.create);
router.put('/:id', ctrl.update);
router.delete('/:id', ctrl.remove);

module.exports = router;
