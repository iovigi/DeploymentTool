const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { gzipSync } = require('node:zlib');
const { Store, getStore } = require('../src/telemetry/store');
const protocol = require('../src/telemetry/protocol');
const { normalize, RETENTION } = require('../src/telemetry/normalize');
const A='aaaaaaaaaaaaaaaaaaaaaaaa', B='bbbbbbbbbbbbbbbbbbbbbbbb';
const TRACE='1234567890abcdef1234567890abcdef', SPAN='1234567890abcdef';
const now=Date.now(), nanos=t=>String(BigInt(t)*1000000n);
const attr=(key,value)=>({key,value:{stringValue:value}});
const logs=(records)=>({resourceLogs:[{resource:{attributes:[attr('service.name','checkout')]},scopeLogs:[{logRecords:records}]}]});
const log=(severity=17,ts=now)=>({timeUnixNano:nanos(ts),severityNumber:severity,body:{stringValue:'Payment timeout in checkout'},traceId:TRACE,spanId:SPAN,attributes:[attr('authorization','private-token'),attr('exception.type','TimeoutException')]});
const traces={resourceSpans:[{resource:{attributes:[attr('service.name','checkout')]},scopeSpans:[{spans:[{traceId:TRACE,spanId:SPAN,name:'GET /checkout',kind:2,startTimeUnixNano:nanos(now-100),endTimeUnixNano:nanos(now),status:{code:2},attributes:[attr('http.request.method','GET')]}]}]}]};
const metrics=(points)=>({resourceMetrics:[{resource:{attributes:[attr('service.name','checkout')]},scopeMetrics:[{metrics:[{name:'http.server.request.duration',unit:'s',histogram:{aggregationTemporality:2,dataPoints:points}}]}]}]});
const source=(store,name,siteId)=>store.authenticate(store.createSource(name,siteId).token);
test('FTS searches structured attributes and text; scopes never expose other projects or unlinked sources',()=>{
  const db=new Store(':memory:'), a=source(db,'a',A), b=source(db,'b',B), u=source(db,'u',null);
  for(const s of [a,b,u])db.ingest(s,normalize('logs',logs([log()]),now).records,now);
  const own=db.search({q:'Payment TimeoutException'},[A],false,now);
  assert.equal(own.items.length,1);assert.equal(own.items[0].site_id,A);
  assert.equal(own.items[0].data.attributes.authorization,'[REDACTED]');
  assert.equal(db.search({traceId:TRACE},[A],false,now).items.length,1);
  assert.equal(db.search({siteId:'unlinked'},[A,B],true,now).items.length,1);
  assert.throws(()=>db.search({siteId:'unlinked'},[A],false,now),{status:403});
  assert.throws(()=>db.search({siteId:B},[A],false,now),{status:404});
  assert.equal(db.search({q:'"timeout"'},[A],false,now).items.length,1);
  assert.equal(db.search({limit:1},[A,B],true,now).hasMore,true);
  assert.equal(db.search({siteId:'unlinked'},[A],true,now).items.length,2); // deleted site becomes unlinked
  db.db.close();
});
test('retention rejects expired payloads and removes all three signals, including FTS entries',()=>{
  const db=new Store(':memory:'), s=source(db,'a',A);
  const old=now-RETENTION-1;
  assert.equal(normalize('logs',logs([log(17,old)]),now).rejected,1);
  const rs=normalize('logs',logs([log(17,old)]),old).records;
  db.ingest(s,rs,old);
  db.ingest(s,normalize('traces',traces,now).records.map(r=>({...r,ts:old})),old);
  db.ingest(s,normalize('metrics',metrics([{timeUnixNano:nanos(now),count:'3',sum:1}]),now).records.map(r=>({...r,ts:old})),old);
  assert.equal(db.search({},[A],false,now).items.length,0);
  assert.equal(db.cleanup(now),3);
  assert.equal(db.db.prepare('SELECT count(*) n FROM events').get().n,0);
  assert.equal(db.db.prepare("SELECT count(*) n FROM events_fts WHERE events_fts MATCH 'timeout'").get().n,0);
  db.db.close();
});
test('error pulses, critical persists across restart and only acknowledgement clears; revoked token cannot write',()=>{
  const dir=mkdtempSync(join(tmpdir(),'dt-otel-'));
  const path=join(dir,'telemetry.db');
  try{
    let db=new Store(path);const cred=db.createSource('site',A),s=db.authenticate(cred.token);
    db.ingest(s,normalize('logs',logs([log()]),now).records,now);
    assert.equal(db.statuses([A],now)[A].status,'error');
    assert.equal(db.statuses([A],now+900001)[A].status,'stale');
    db.ingest(s,normalize('logs',logs([log(21)]),now).records,now);
    db.db.close();db=new Store(path);
    assert.equal(db.statuses([A],now+RETENTION+10)[A].status,'critical');
    db.acknowledge(A,now+1);
    assert.equal(db.statuses([A],now+1)[A].status,'healthy');
    assert.equal(db.sources()[0].token,undefined);
    db.bind(s.id,B);
    assert.throws(()=>db.ingest(s,[],now),{status:401});
    db.revoke(s.id);
    assert.equal(db.authenticate(cred.token),null);
    db.db.close();
  }finally{rmSync(dir,{recursive:true,force:true});}
});
test('traces correlate with logs, duplicate spans and metrics are idempotent, HTTP metrics handle cumulative baseline and reset',()=>{
  const db=new Store(':memory:'),s=source(db,'a',A);
  const rows=normalize('traces',traces,now).records;
  assert.equal(rows[0].serverRequest,1);assert.equal(rows[0].duration,100);assert.equal(rows[0].severity,17);
  db.ingest(s,rows,now);assert.equal(db.ingest(s,rows,now),0);
  db.ingest(s,normalize('logs',logs([log()]),now).records,now);
  const point=(time,start,count)=>({timeUnixNano:nanos(time),startTimeUnixNano:nanos(start),count:String(count),sum:count});
  const m=normalize('metrics',metrics([point(now-9000,now-20000,100),point(now-4000,now-20000,105),point(now-1000,now-2000,3)]),now).records;
  db.ingest(s,m,now);assert.equal(db.ingest(s,m,now),0);
  const overview=db.overview({from:now-5000},[A],false,now);
  assert.equal(overview.requests,1);assert.equal(overview.errors,1);assert.equal(overview.avgDurationMs,100);
  assert.equal(overview.httpMetricCounts[0].requests,8);assert.equal(overview.metrics[0].count,3);
  assert.equal(db.search({traceId:TRACE},[A],false,now).items.length,2);
  db.db.close();
});
test('official protobuf schemas decode all OTLP signals and partial success responses',()=>{
  for(const [signal,payload] of [['logs',logs([log()])],['traces',traces],['metrics',metrics([{timeUnixNano:nanos(now),count:'3'}])]]){
    const type=protocol.type(signal,'Request');
    // Protobuf bytes use binary IDs, JSON OTLP encodes them as hex.
    const wire=JSON.parse(JSON.stringify(payload),(k,v)=>['traceId','spanId'].includes(k)?Buffer.from(v,'hex').toString('base64'):v);
    const bytes=type.encode(type.fromObject(wire)).finish();
    const decoded=protocol.decode(signal,Buffer.from(bytes),false);
    const result=normalize(signal,decoded,now);
    assert.equal(result.records.length,1);assert.equal(result.rejected,0);
    if(signal!=='metrics')assert.equal(result.records[0].traceId,TRACE);
    const partial=protocol.type(signal,'Response').decode(protocol.response(signal,2,false));
    assert.equal(partial.partialSuccess.errorMessage,'Invalid, oversized or out-of-retention records');
  }
});
test('HTTP OTLP receiver authenticates prior to parsing, accepts gzip JSON and binary protobuf, returns partial success',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'dt-otel-http-'));
  process.env.TELEMETRY_DB_PATH=join(dir,'db.sqlite');
  const app=require('express')();
  app.use('/otlp',require('../src/telemetry/routes').receiver);
  const store=getStore(),credential=store.createSource('external');
  const server=app.listen(0,'127.0.0.1');await new Promise(r=>server.once('listening',r));
  const url='http://127.0.0.1:'+server.address().port+'/otlp/v1/logs';
  const send=(body,headers={})=>fetch(url,{method:'POST',headers:{'Content-Type':'application/json',...headers},body});
  try{
    assert.equal((await send('invalid')).status,401);
    const auth={Authorization:'Bearer '+credential.token};
    assert.equal((await send('invalid',auth)).status,400);
    const res=await send(gzipSync(JSON.stringify(logs([log(),log(17,now-RETENTION-10000)]))),{...auth,'Content-Encoding':'gzip'});
    assert.equal(res.status,200);assert.equal((await res.json()).partialSuccess.rejectedLogRecords,'1');
    const type=protocol.type('logs','Request');
    const protobuf=type.encode(type.fromObject(logs([{timeUnixNano:nanos(now),body:{stringValue:'binary record'}}]))).finish();
    const bin=await send(protobuf,{...auth,'Content-Type':'application/x-protobuf'});
    assert.equal(bin.status,200);assert.equal((await bin.arrayBuffer()).byteLength,0);
    assert.equal(store.search({},[],true,now).items.length,2);
    assert.ok(store.search({},[],false,now).items.length===0);
    store.revoke(credential.id);assert.equal((await send('{}',auth)).status,401);
    // MCP registration and real handler logic (no live MongoDB required).
    const Site=require('../src/models/Site');
    const originalFind=Site.find;
    Site.find=scope=>({select:()=>({lean:async()=>scope._id?.$in?.map(_id=>({_id}))||[{_id:A},{_id:B}]})});
    try{
      const {createMcpServer}=require('../src/services/mcp.service');
      class FakeServer {constructor(){this.tools=new Map();}registerTool(name,options,handler){this.tools.set(name,{options,handler});}}
      const viewer=createMcpServer({role:'viewer',projectIds:[A]},FakeServer);
      const admin=createMcpServer({role:'superadmin'},FakeServer);
      const mail=createMcpServer({role:'mail_reader'},FakeServer);
      assert.ok(viewer.tools.has('search_telemetry'));assert.ok(!viewer.tools.has('acknowledge_telemetry_alert'));
      assert.ok(admin.tools.has('acknowledge_telemetry_alert'));assert.ok(!mail.tools.has('search_telemetry'));
      for(const id of [A,B])store.ingest(source(store,id,id),normalize('logs',logs([log()]),now).records,now);
      const tool=viewer.tools.get('search_telemetry');
      const result=await tool.handler(tool.options.inputSchema.parse({q:'timeout'}));
      assert.equal(JSON.parse(result.content[0].text).items.length,1);
      const forbidden=await tool.handler({siteId:B});assert.equal(forbidden.isError,true);
      const traceTool=viewer.tools.get('get_telemetry_trace');
      assert.equal(JSON.parse((await traceTool.handler({traceId:TRACE})).content[0].text).items.length,1);
    }finally{Site.find=originalFind;}

  }finally{await new Promise(r=>server.close(r));store.db.close();rmSync(dir,{recursive:true,force:true});}
});
