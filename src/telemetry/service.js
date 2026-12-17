const { z } = require('zod');
const Site = require('../models/Site');
const { projectScope, isSuperAdmin, requireProjectAdmin } = require('../services/access.service');
const { getStore, fail } = require('./store');
const { RETENTION } = require('./normalize');
const siteId = z.string().regex(/^[a-f0-9]{24}$/i).transform(v=>v.toLowerCase());
const sourceId = z.string().uuid();
const filter = z.object({
  siteId: z.union([siteId,z.literal('unlinked')]).optional(), sourceId: sourceId.optional(),
  kind: z.enum(['logs','traces','metrics']).optional(), q:z.string().max(512).optional(), service:z.string().max(256).optional(),
  name:z.string().max(2048).optional(), traceId:z.string().regex(/^[a-f0-9]{32}$/i).transform(v=>v.toLowerCase()).optional(),
  minSeverity:z.number().int().min(0).max(24).optional(), from:z.number().int().nonnegative().optional(), to:z.number().int().nonnegative().optional(),
  limit:z.number().int().min(1).max(100).optional(), offset:z.number().int().min(0).max(100000).optional()
});
const sourceInput = z.object({name:z.string().trim().min(1).max(128),siteId:siteId.nullable().optional()});
const bindInput = z.object({id:sourceId,siteId:siteId.nullable()});
function assertRead(user) { if (!user || user.role === 'mail_reader') throw fail(403,'Telemetry access required'); }
function admin(user) { if (!isSuperAdmin(user)) throw fail(403,'Super administrator access required'); }
async function visible(user) {
  assertRead(user);
  return (await Site.find(projectScope(user)).select('_id').lean()).map(s=>String(s._id));
}
async function checkSite(id,user) {
  if (id && !(await visible(user)).includes(id)) throw fail(404,'Site not found');
}
async function search(input,user) {
  const f=filter.parse(input);
  if (f.from !== undefined && f.to !== undefined && f.from > f.to) throw fail(400,'Invalid time range');
  return getStore().search(f,await visible(user),isSuperAdmin(user));
}
async function overview(input,user) {
  const f=filter.parse(input), now=Date.now();
  if (f.from !== undefined && f.to !== undefined && f.from > f.to) throw fail(400,'Invalid time range');
  return getStore().overview({...f,from:Math.max(f.from ?? now-3600000, now-RETENTION)},await visible(user),isSuperAdmin(user),now);
}
async function statuses(user) { return getStore().statuses(await visible(user)); }
async function sources(user) {
  const ids=await visible(user);
  return getStore().sources().filter(s=>isSuperAdmin(user) || ids.includes(s.siteId)).map(s=>({...s,siteId:ids.includes(s.siteId)?s.siteId:null}));
}
async function createSource(input,user) {
  admin(user); const v=sourceInput.parse(input);
  await checkSite(v.siteId,user);
  return getStore().createSource(v.name,v.siteId);
}
async function bindSource(input,user) {
  admin(user); const v=bindInput.parse(input); await checkSite(v.siteId,user);
  if (!getStore().bind(v.id,v.siteId)) throw fail(404,'Active source not found');
  return {id:v.id,siteId:v.siteId};
}
function revokeSource(id,user) {
  admin(user);
  if (!getStore().revoke(sourceId.parse(id))) throw fail(404,'Source not found');
  return {id,revoked:true};
}
async function acknowledge(id,user) {
  assertRead(user); requireProjectAdmin(user); id=siteId.parse(id);
  await checkSite(id,user); getStore().acknowledge(id); return {id,acknowledged:true};
}
module.exports={filter,sourceInput,bindInput,siteId,sourceId,search,overview,statuses,sources,createSource,bindSource,revokeSource,acknowledge};
