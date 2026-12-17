let telemetrySite = '';
const telemetryLevels = { critical:'Critical — acknowledge required', error:'Recent error', healthy:'Receiving telemetry', stale:'Telemetry stale', 'no-data':'No telemetry' };
function telemetryStatus(site) {
  const status=site.telemetry?.status || 'no-data';
  return '<button type="button" class="telemetry-status text-action" data-action="openTelemetrySite" data-id="'+escHtml(site._id)+'" data-telemetry-site="'+escHtml(site._id)+'" data-status="'+escHtml(status)+'">'+escHtml(telemetryLevels[status] || 'Unknown')+'</button>';
}
function openTelemetrySite(id) { telemetrySite=id; navigate('telemetry'); }
let telemetryPoll;
function refreshTelemetryStatuses() {
  clearInterval(telemetryPoll);
  const update=async()=>{
    if (!state.user || !['sites','dashboard'].includes(state.page)) { clearInterval(telemetryPoll); return; }
    try {
      const statuses=await api('GET','/telemetry/site-status');
      document.querySelectorAll('[data-telemetry-site]').forEach(el=>{
        const status=statuses[el.dataset.telemetrySite]?.status || 'no-data';
        el.dataset.status=status; el.textContent=telemetryLevels[status] || 'Unknown';
        el.closest('tr,article')?.setAttribute('data-telemetry-status',status);
      });
    } catch { /* retain last visible state, label freshness on telemetry page */ }
  };
  update(); telemetryPoll=setInterval(update,10000);
}
async function telemetry() {
  const content=document.getElementById('page-content');
  const view=document.createElement('section');
  content.replaceChildren(view); view.textContent='Loading telemetry…';
  let sitesList,sources;
  try { [sitesList,sources]=await Promise.all([api('GET','/sites'),api('GET','/telemetry/sources')]); }
  catch(e) { view.textContent=e.message; return; }
  if(!view.isConnected) return;
  const siteOptions='<option value="">All accessible applications</option>'+sitesList.map(s=>'<option value="'+escHtml(s._id)+'">'+escHtml(s.name)+'</option>').join('')+(superAdmin()?'<option value="unlinked">Unlinked applications</option>':'');
  if(superAdmin()) document.getElementById('page-action').innerHTML='<button class="primary-button" id="telemetry-add-source">Add OTLP source</button>';
  view.innerHTML=`
    <div class="bg-white rounded-2xl border border-slate-200 p-4 mb-4">
      <form id="telemetry-filters" class="telemetry-filters">
        <label>Application / site<select name="siteId">${siteOptions}</select></label>
        <label>Source<select name="sourceId"><option value="">All sources</option>${sources.map(s=>'<option value="'+escHtml(s.id)+'">'+escHtml(s.name)+'</option>').join('')}</select></label>
        <label>Signal<select name="kind"><option value="logs">Logs</option><option value="traces">Traces</option><option value="metrics">Metrics</option><option value="">All signals</option></select></label>
        <label>Severity<select name="minSeverity"><option value="">All levels</option><option value="13">Warning and above</option><option value="17">Error and above</option><option value="21">Critical only</option></select></label>
        <label>Time range<select name="range"><option value="3600000">Last hour</option><option value="86400000">Last day</option><option value="604800000">Last week</option><option value="2592000000">Last 30 days</option></select></label>
        <label>Service name<input name="service" placeholder="Exact service.name"></label>
        <label>Operation / metric name<input name="name" placeholder="Exact instrument or span name"></label>
        <label>Trace ID<input name="traceId" placeholder="32 hexadecimal characters" pattern="[0-9a-fA-F]{32}"></label>
        <label>Full-text search<input name="q" maxlength="512" placeholder="Exception, message, attribute…"></label>
        <div class="flex gap-2"><button type="submit" class="primary-button">Search</button><button type="button" id="telemetry-monitor" class="secondary-button">Monitoring</button><button type="button" id="telemetry-ack" class="secondary-button hidden">Acknowledge alert</button></div>
      </form>
      <p class="text-xs text-slate-500 mt-3">Rolling 30-day retention · Critical alerts remain active until acknowledged · Refresh manually to see new records</p>
    </div>
    <div id="telemetry-results" class="bg-white rounded-2xl border border-slate-200 p-4"></div>
    ${superAdmin()?'<details class="bg-white rounded-2xl border border-slate-200 p-4 mt-4"><summary class="font-semibold">OTLP source configuration</summary><div id="telemetry-sources"></div></details>':''}`;
  const form=view.querySelector('form'), results=view.querySelector('#telemetry-results');
  form.elements.siteId.value=[...form.elements.siteId.options].some(o=>o.value===telemetrySite)?telemetrySite:'';
  let offset=0, generation=0;
  function params(monitor=false) {
    const p=new URLSearchParams(new FormData(form));
    const range=Number(p.get('range')); p.delete('range');
    p.set('from',String(Date.now()-range));
    for (const [k,v] of [...p]) if(!v || (monitor&&['kind','q','traceId','minSeverity','name'].includes(k))) p.delete(k);
    if(!monitor){p.set('limit','25');p.set('offset',String(offset));}
    return p;
  }
  async function search() {
    const gen=++generation; results.textContent='Searching…';
    try {
      const data=await api('GET','/telemetry/search?'+params());
      if(gen!==generation||!view.isConnected)return;
      const rows=data.items.map((r,i)=>`<tr data-level="${r.severity>=21?'critical':r.severity>=17?'error':''}">
        <td data-label="Time">${escHtml(fmtDate(r.ts))}</td><td data-label="Service">${escHtml(r.service)}</td>
        <td data-label="Signal">${escHtml(r.kind)} · ${r.severity||'—'}</td>
        <td data-label="Message" class="telemetry-message">${escHtml(r.kind==='metrics' ? r.name+' = '+(r.value??'—')+' '+(r.unit||'')+(r.count!=null?' (count '+r.count+')':'') : r.message||r.name||'—')}</td>
        <td data-label="Trace">${r.trace_id?'<button class="text-action" data-trace="'+escHtml(r.trace_id)+'">'+escHtml(r.trace_id.slice(0,12))+'…</button>':'—'}</td>
        <td data-label="Details"><button class="text-action" data-record="${i}">Inspect</button></td></tr>`).join('');
      results.innerHTML='<div class="overflow-x-auto"><table class="stack-table w-full"><thead><tr><th>Time</th><th>Service</th><th>Signal / severity</th><th>Message / operation</th><th>Trace</th><th></th></tr></thead><tbody>'+rows+'</tbody></table></div>'+
        (rows?'':'<p class="text-slate-500 p-4">No matching telemetry.</p>')+
        '<div class="flex gap-3 mt-4"><button class="secondary-button" id="telemetry-prev" '+(offset?'':'disabled')+'>Previous</button><span>Page '+(offset/25+1)+'</span><button class="secondary-button" id="telemetry-next" '+(data.hasMore?'':'disabled')+'>Next</button></div>';
      results.querySelectorAll('[data-record]').forEach(b=>b.onclick=()=>{
        const record=data.items[Number(b.dataset.record)];
        openModal('<div class="p-5"><h2 class="font-semibold mb-3">Telemetry detail</h2><pre class="telemetry-detail">'+escHtml(JSON.stringify(record,null,2))+'</pre></div>');
      });
      results.querySelectorAll('[data-trace]').forEach(b=>b.onclick=()=>{
        form.elements.traceId.value=b.dataset.trace;form.elements.kind.value='';form.elements.q.value='';form.elements.name.value='';form.elements.minSeverity.value='';offset=0;search();
      });
      results.querySelector('#telemetry-prev').onclick=()=>{offset=Math.max(0,offset-25);search();};
      results.querySelector('#telemetry-next').onclick=()=>{offset+=25;search();};
    } catch(e){if(gen===generation)results.textContent=e.message;}
  }
  async function monitor(){
    const gen=++generation;results.textContent='Loading monitoring…';
    try{
      const data=await api('GET','/telemetry/overview?'+params(true));
      if(gen!==generation||!view.isConnected)return;
      const max=Math.max(1,...data.buckets.map(b=>b.requests));
      results.innerHTML=`<h2 class="font-semibold mb-2">HTTP server activity</h2>
      <p class="text-xs text-slate-500 mb-3">${escHtml(data.requestMeasurement)}</p>
      <div class="grid grid-cols-2 xl:grid-cols-4 gap-3 mb-4">
        ${[['Requests',data.requests],['Errors',data.errors],['Average latency',data.avgDurationMs==null?'—':data.avgDurationMs.toFixed(1)+' ms'],['Max latency',data.maxDurationMs==null?'—':data.maxDurationMs.toFixed(1)+' ms']].map(([label,v])=>'<article class="overview-stat"><span class="stat-label">'+label+'</span><strong class="stat-value">'+escHtml(v)+'</strong></article>').join('')}
      </div>
      <div class="telemetry-chart">${data.buckets.slice(-60).map(b=>'<div class="telemetry-bar"><span>'+escHtml(new Date(b.time).toLocaleTimeString())+'</span><progress max="'+max+'" value="'+b.requests+'"></progress><span>'+b.requests+' requests · '+b.errors+' errors</span></div>').join('')||'No HTTP server spans in this period.'}</div>
      <h2 class="font-semibold mt-5 mb-2">Request counts from HTTP metrics</h2>
      <p class="text-xs text-slate-500 mb-2">Independent of span sampling. Cumulative series without a known baseline are excluded; overlapping instruments are shown separately.</p>
      <div class="overflow-x-auto"><table class="stack-table w-full"><thead><tr><th>Service</th><th>Instrument</th><th>Requests</th><th>Measured samples</th></tr></thead><tbody>${data.httpMetricCounts.map(m=>'<tr><td data-label="Service">'+escHtml(m.service)+'</td><td data-label="Instrument">'+escHtml(m.name)+'</td><td data-label="Requests">'+escHtml(m.requests??'—')+'</td><td data-label="Measured samples">'+m.measuredSamples+' / '+m.samples+'</td></tr>').join('')}</tbody></table></div>
      ${data.httpMetricCounts.length?'':'<p class="text-slate-500">No HTTP request duration histogram samples.</p>'}
      <h2 class="font-semibold mt-5 mb-2">Latest metric series</h2><p class="text-xs text-slate-500 mb-3">CPU, memory, runtime, request duration and other metrics appear when the application exports them. Values use the instrument’s original units.</p>
      <div class="overflow-x-auto"><table class="stack-table w-full"><thead><tr><th>Service</th><th>Metric</th><th>Value / sum</th><th>Count</th><th>Sample</th></tr></thead><tbody>${data.metrics.map(m=>'<tr><td data-label="Service">'+escHtml(m.service)+'</td><td data-label="Metric">'+'<button class="text-action" data-metric-name="'+escHtml(m.name)+'" data-metric-service="'+escHtml(m.service)+'">'+escHtml(m.name)+'</button><details><summary>Attributes</summary><pre class="telemetry-detail">'+escHtml(JSON.stringify(m.data.attributes,null,2))+'</pre></details></td><td data-label="Value">'+escHtml(m.value??'—')+' '+escHtml(m.unit)+'</td><td data-label="Count">'+escHtml(m.count??'—')+'</td><td data-label="Sample">'+escHtml(fmtDate(m.ts))+'</td></tr>').join('')}</tbody></table></div>`;
      results.querySelectorAll('[data-metric-name]').forEach(b=>b.onclick=()=>{
        form.elements.kind.value='metrics';form.elements.name.value=b.dataset.metricName;form.elements.service.value=b.dataset.metricService;
        form.elements.q.value='';form.elements.traceId.value='';form.elements.minSeverity.value='';offset=0;search();
      });
    }catch(e){if(gen===generation)results.textContent=e.message;}
  }
  const acknow=view.querySelector('#telemetry-ack');
  const syncAck=()=>acknow.classList.toggle('hidden',!['admin','superadmin'].includes(state.user.role)||!sitesList.some(s=>s._id===form.elements.siteId.value));
  form.elements.siteId.onchange=()=>{telemetrySite=form.elements.siteId.value;syncAck();};
  syncAck();
  acknow.onclick=async()=>{try{await api('POST','/telemetry/sites/'+form.elements.siteId.value+'/acknowledge',{});toast('Alert acknowledged');}catch(e){toast(e.message,'error');}};
  form.onsubmit=e=>{e.preventDefault();offset=0;search();};
  view.querySelector('#telemetry-monitor').onclick=monitor;
  if(superAdmin()){
    document.getElementById('telemetry-add-source').onclick=()=>{
      openModal('<div class="p-5"><h2 class="font-semibold mb-3">Register OTLP source</h2><form id="source-form" class="telemetry-filters"><label>Name<input name="name" required maxlength="128"></label><label>Link to site<select name="siteId"><option value="">Unlinked</option>'+sitesList.map(s=>'<option value="'+escHtml(s._id)+'">'+escHtml(s.name)+'</option>').join('')+'</select></label><button class="primary-button">Create credential</button></form></div>');
      const sourceForm=document.getElementById('source-form');
      sourceForm.elements.siteId.value=sitesList.some(s=>s._id===form.elements.siteId.value)?form.elements.siteId.value:'';
      sourceForm.onsubmit=async e=>{
        e.preventDefault();const button=sourceForm.querySelector('button');button.disabled=true;
        try{
          const source=await api('POST','/telemetry/sources',{name:sourceForm.elements.name.value,siteId:sourceForm.elements.siteId.value||null});
          const env='OTEL_EXPORTER_OTLP_ENDPOINT='+location.origin+'/otlp\nOTEL_EXPORTER_OTLP_PROTOCOL=http/protobuf\nOTEL_EXPORTER_OTLP_HEADERS=Authorization=Bearer%20'+source.token;
          openModal('<div class="p-5"><h2 class="font-semibold mb-3">OTLP credentials — shown only once</h2><p class="mb-3">Configure the application SDK and enable its log, trace and metric exporters. Store the key securely.</p><textarea class="w-full telemetry-detail" rows="6" readonly>'+escHtml(env)+'</textarea><button class="primary-button mt-3" id="telemetry-source-done">Done</button></div>');
          document.getElementById('telemetry-source-done').onclick=()=>{closeModal();telemetry();};
        }catch(e){toast(e.message,'error');button.disabled=false;}
      };
    };
    const sourcePanel=view.querySelector('#telemetry-sources');
    sourcePanel.innerHTML=sources.map(s=>'<div class="telemetry-source"><div><strong>'+escHtml(s.name)+'</strong><p class="text-xs text-slate-500">'+(s.revoked?'Revoked':'Last received: '+escHtml(fmtDate(s.lastSeen)))+'</p></div><select aria-label="Linked site" data-source-bind="'+escHtml(s.id)+'" '+(s.revoked?'disabled':'')+'><option value="">Unlinked</option>'+sitesList.map(site=>'<option value="'+escHtml(site._id)+'" '+(site._id===s.siteId?'selected':'')+'>'+escHtml(site.name)+'</option>').join('')+'</select><button class="secondary-button" data-source-revoke="'+escHtml(s.id)+'" '+(s.revoked?'disabled':'')+'>Revoke key</button></div>').join('')||'<p class="mt-3">No sources registered.</p>';
    sourcePanel.querySelectorAll('[data-source-bind]').forEach(el=>el.onchange=async()=>{try{await api('PUT','/telemetry/sources/'+el.dataset.sourceBind,{siteId:el.value||null});toast('Future records will use the new association');}catch(e){toast(e.message,'error');telemetry();}});
    sourcePanel.querySelectorAll('[data-source-revoke]').forEach(el=>el.onclick=async()=>{if(!confirm('Revoke this ingestion key? Historical telemetry remains until retention expires.'))return;try{await api('DELETE','/telemetry/sources/'+el.dataset.sourceRevoke);telemetry();}catch(e){toast(e.message,'error');}});
  }
  search();
}
