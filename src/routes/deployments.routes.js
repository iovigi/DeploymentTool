const router = require('express').Router();
const { authenticate } = require('../middleware/auth');
const ctrl = require('../controllers/deployments.controller');

router.use(authenticate);
router.get('/', ctrl.list);
router.get('/:id', ctrl.getOne);
router.get('/:id/stream', ctrl.stream);
router.post('/', ctrl.create);

module.exports = router;
