const router = require('express').Router();
const { authenticate, requireSuperAdmin } = require('../middleware/auth');
const { enqueue } = require('../services/management.service');
const cloudflare = require('../services/cloudflare.service');

router.use(authenticate, requireSuperAdmin);
function queue(kind, payload = req => req.body) {
  return async (req, res) => res.status(202).json(await enqueue(kind, payload(req), req.user));
}

router.post('/mail/read', queue('mail.read'));
router.put('/mail/domains', queue('mail.domain'));
router.put('/mail/accounts', queue('mail.account'));
router.put('/mail/aliases', queue('mail.alias'));
router.post('/hosts/read', queue('hosts.read', () => ({})));
router.put('/hosts', queue('hosts.save'));
router.post('/iis/bind', queue('site.bind'));

router.get('/cloudflare', async (req, res) => res.json(await cloudflare.status()));
router.put('/cloudflare', async (req, res) => res.json(await cloudflare.connect(req.body)));
router.delete('/cloudflare', async (req, res) => res.json(await cloudflare.disconnect()));
router.get('/cloudflare/zones', async (req, res) => res.json(await cloudflare.zones(req.query)));
router.get('/cloudflare/zones/:zoneId/records', async (req, res) => res.json(await cloudflare.records(req.params, req.query)));
router.post('/cloudflare/zones/:zoneId/records', async (req, res) => res.status(201).json(await cloudflare.create(req.params, req.body)));
router.patch('/cloudflare/zones/:zoneId/records/:recordId', async (req, res) => res.json(await cloudflare.update(req.params, req.body)));
router.delete('/cloudflare/zones/:zoneId/records/:recordId', async (req, res) => res.json(await cloudflare.remove(req.params)));
router.post('/dns/preview', (req, res) => res.json(cloudflare.preview(req.body)));

module.exports = router;
