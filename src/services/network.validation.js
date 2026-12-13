const { z } = require('zod');
const { isIP } = require('node:net');
const { domainToASCII } = require('node:url');

const hostname = z.string().trim().max(253).refine(value => !/[\s\/:@#?%\\]/.test(value), 'Enter a hostname only')
  .transform(value => domainToASCII(value).toLowerCase())
  .refine(value => value.length > 0 && value.length <= 253 && value.split('.')
    .every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)),
  'Enter a valid hostname without a trailing dot');
const domain = hostname.refine(value => value.includes('.'), 'Enter a fully qualified domain');
const address = z.email().max(254).transform(value => value.toLowerCase());
const ip = z.string().trim().refine(value => Boolean(isIP(value)) && !value.includes('%'), 'Enter an IPv4 or IPv6 address');

const page = z.number().int().min(0).max(1000000).default(0);
const mailRead = z.object({ domain: domain.optional(), offset: page });
const mailDomain = z.object({ domain, active: z.boolean().default(true) });
// DKIM signing. The worker keeps a domain's existing managed key unless rotate is set; a rotation needs a new selector.
const mailDkim = z.object({
  domain, enabled: z.boolean().default(true), rotate: z.boolean().default(false),
  selector: z.string().regex(/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/, 'Use lower-case letters, digits and inner dashes').optional(),
});
const mailCreate = z.object({
  domain, address, active: z.boolean().optional(),
  forwardTo: address.nullable().optional(),
  keepOriginal: z.boolean().default(true),
});
const mailPassword = z.string().min(12).max(256).refine(value => !/[\r\n\0]/.test(value), 'Invalid mailbox password');
const mailAccount = mailCreate.extend({ password: mailPassword.optional() });
const mailAlias = z.object({ domain, address, target: address, active: z.boolean().default(true) });
const hostsSave = z.object({
  revision: z.string().regex(/^[a-f0-9]{64}$/),
  entries: z.array(z.object({ hostname, ip })).max(500).refine(value =>
    new Set(value.map(entry => entry.hostname)).size === value.length, 'Each hostname must appear only once'),
});

function checkMailDomain(input) {
  if (input.address.slice(input.address.lastIndexOf('@') + 1) !== input.domain) {
    throw Object.assign(new Error('The mailbox or alias must belong to the selected hMailServer domain'), { status: 400 });
  }
  if (input.address === input.forwardTo || input.address === input.target) {
    throw Object.assign(new Error('Mail cannot be forwarded to itself'), { status: 400 });
  }
}

module.exports = { hostname, domain, ip, mailRead, mailDomain, mailDkim, mailCreate, mailAccount, mailAlias, hostsSave, checkMailDomain };
