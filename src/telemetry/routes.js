const express = require('express');
const Site = require('../models/Site');
const { authenticate } = require('../middleware/auth');
const { getStore } = require('./store');
const protocol = require('./protocol');
const { normalize } = require('./normalize');
const service = require('./service');
const receiver = express.Router();
receiver.use((req,res,next)=>{
  res.set('Cache-Control','no-store');
  const token=req.get('Authorization')?.match(/^Bearer (dtotel_[A-Za-z0-9_-]{43})$/)?.[1];
  const source=getStore().authenticate(token);
  if (!source) return protocol.sendError(req,res,401,16,'Valid telemetry source credential required');
  req.telemetrySource=source; next();
});
for (const signal of Object.keys(protocol.signals)) {
  receiver.post('/v1/'+signal,(req,res,next)=>{
    if (!req.is('application/json','application/x-protobuf')) return protocol.sendError(req,res,415,3,'Use OTLP HTTP JSON or protobuf');
    next();
  },express.raw({type:['application/json','application/x-protobuf'],limit:'4mb',inflate:true}),async(req,res)=>{
    const json=Boolean(req.is('application/json'));
    let result;
    try {
      if (!Buffer.isBuffer(req.body)) throw new Error('Empty payload');
      result=normalize(signal,protocol.decode(signal,req.body,json));
    } catch { return protocol.sendError(req,res,400,3,'Malformed OTLP payload'); }
    const source=req.telemetrySource;
    const configuredSiteId=source.siteId;
    const siteId=configuredSiteId && await Site.exists({_id:configuredSiteId}) ? configuredSiteId : null;
    try { getStore().ingest({...source,siteId,configuredSiteId},result.records); }
    catch (err) {
      if (err.status===401) return protocol.sendError(req,res,401,16,err.message);
      if (/SQLITE_BUSY|SQLITE_FULL/.test(err.code || '') || /locked|database or disk is full/i.test(err.message)) {
        return protocol.sendError(req,res.set('Retry-After','5'),503,14,'Telemetry storage temporarily unavailable');
      }
      throw err;
    }
    res.type(json?'application/json':'application/x-protobuf').status(200).send(protocol.response(signal,result.rejected,json));
  });
}
receiver.use((err,req,res,next)=>{
  if(res.headersSent)return next(err);
  if(err.status>=400&&err.status<500)return protocol.sendError(req,res,err.status,3,'Invalid OTLP request body');
  console.error('OTLP receiver failed:',err.code||err.name);
  return protocol.sendError(req,res,500,13,'Telemetry ingestion failed');
});
const api=express.Router();
api.use(authenticate);
function query(req) {
  const input={...req.query};
  for (const k of ['minSeverity','from','to','limit','offset']) if (input[k]!==undefined) {
    if (typeof input[k]!=='string'||!/^\d+$/.test(input[k])) throw Object.assign(new Error('Invalid '+k),{status:400});
    input[k]=Number(input[k]);
  }
  return input;
}
api.get('/search',async(req,res)=>res.json(await service.search(query(req),req.user)));
api.get('/overview',async(req,res)=>res.json(await service.overview(query(req),req.user)));
api.get('/site-status',async(req,res)=>res.json(await service.statuses(req.user)));
api.get('/sources',async(req,res)=>res.json(await service.sources(req.user)));
api.post('/sources',async(req,res)=>res.status(201).json(await service.createSource(req.body,req.user)));
api.put('/sources/:id',async(req,res)=>res.json(await service.bindSource({...req.body,id:req.params.id},req.user)));
api.delete('/sources/:id',async(req,res)=>res.json(service.revokeSource(req.params.id,req.user)));
api.post('/sites/:id/acknowledge',async(req,res)=>res.json(await service.acknowledge(req.params.id,req.user)));
module.exports={api,receiver};
