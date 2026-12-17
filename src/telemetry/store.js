const { DatabaseSync } = require('node:sqlite');
const { randomBytes, randomUUID, createHash } = require('node:crypto');
const { mkdirSync } = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { RETENTION } = require('./normalize');
const digest = token => createHash('sha256').update(token).digest('hex');
const fail = (status, message) => Object.assign(new Error(message), { status });
const tokenPattern = /^dtotel_[A-Za-z0-9_-]{43}$/;
class Store {
  constructor(file) {
    if (file !== ':memory:') mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(file);
    this.db.exec(`PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA secure_delete=ON;
      PRAGMA foreign_keys=ON;
      CREATE TABLE IF NOT EXISTS sources (id TEXT PRIMARY KEY, name TEXT NOT NULL, site_id TEXT, token_hash TEXT UNIQUE NOT NULL, created INTEGER NOT NULL, revoked INTEGER NOT NULL DEFAULT 0, last_seen INTEGER);
      CREATE INDEX IF NOT EXISTS sources_site_id ON sources(site_id,revoked,last_seen);
      CREATE TABLE IF NOT EXISTS events (
        id INTEGER PRIMARY KEY, source_id TEXT NOT NULL REFERENCES sources(id), site_id TEXT,
        kind TEXT NOT NULL, ts INTEGER NOT NULL, received INTEGER NOT NULL, service TEXT NOT NULL, name TEXT NOT NULL,
        message TEXT NOT NULL, severity INTEGER NOT NULL, trace_id TEXT NOT NULL, span_id TEXT NOT NULL, parent_id TEXT NOT NULL,
        duration REAL, value REAL, count REAL, unit TEXT, stream TEXT, temporality INTEGER, start INTEGER, server_request INTEGER NOT NULL,
        data TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS events_ts ON events(ts);
      CREATE INDEX IF NOT EXISTS events_site_ts ON events(site_id, ts DESC);
      CREATE INDEX IF NOT EXISTS events_source_ts ON events(source_id, ts DESC);
      CREATE INDEX IF NOT EXISTS events_kind_ts ON events(kind,ts DESC);
      CREATE INDEX IF NOT EXISTS events_site_severity ON events(site_id,severity,ts DESC);
      CREATE INDEX IF NOT EXISTS events_trace ON events(trace_id,ts);
      CREATE INDEX IF NOT EXISTS events_metrics ON events(site_id,kind,source_id,stream,ts DESC);
      CREATE UNIQUE INDEX IF NOT EXISTS unique_span ON events(source_id,trace_id,span_id) WHERE kind='traces';
      CREATE UNIQUE INDEX IF NOT EXISTS unique_metric ON events(source_id,stream,ts) WHERE kind='metrics';
      CREATE VIRTUAL TABLE IF NOT EXISTS events_fts USING fts5(service,name,message,data,content='events',content_rowid='id',tokenize='unicode61');
      CREATE TRIGGER IF NOT EXISTS events_ai AFTER INSERT ON events BEGIN
        INSERT INTO events_fts(rowid,service,name,message,data) VALUES(new.id,new.service,new.name,new.message,new.data); END;
      CREATE TRIGGER IF NOT EXISTS events_ad AFTER DELETE ON events BEGIN
        INSERT INTO events_fts(events_fts,rowid,service,name,message,data) VALUES('delete',old.id,old.service,old.name,old.message,old.data); END;
      CREATE TABLE IF NOT EXISTS alerts (site_id TEXT PRIMARY KEY, critical_pending INTEGER NOT NULL DEFAULT 0, last_critical INTEGER, last_error INTEGER, acknowledged INTEGER);
    `);
  }
  createSource(name, siteId = null, now = Date.now()) {
    const id = randomUUID(), token = 'dtotel_' + randomBytes(32).toString('base64url');
    this.db.prepare('INSERT INTO sources(id,name,site_id,token_hash,created) VALUES(?,?,?,?,?)').run(id,name,siteId,digest(token),now);
    return { id,name,siteId,token };
  }
  sources() { return this.db.prepare('SELECT id,name,site_id AS siteId,created,revoked,last_seen AS lastSeen FROM sources ORDER BY created DESC').all(); }
  authenticate(token) {
    if (!tokenPattern.test(token || '')) return null;
    return this.db.prepare('SELECT id,site_id AS siteId FROM sources WHERE token_hash=? AND revoked=0').get(digest(token)) || null;
  }
  revoke(id) { return this.db.prepare('UPDATE sources SET revoked=1 WHERE id=?').run(id).changes; }
  bind(id, siteId) { return this.db.prepare('UPDATE sources SET site_id=?,last_seen=CASE WHEN site_id IS ? THEN last_seen ELSE NULL END WHERE id=? AND revoked=0').run(siteId,siteId,id).changes; }
  ingest(source, records, now = Date.now()) {
    const insert = this.db.prepare(`INSERT OR IGNORE INTO events(source_id,site_id,kind,ts,received,service,name,message,severity,trace_id,span_id,parent_id,duration,value,count,unit,stream,temporality,start,server_request,data)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
    const alert = this.db.prepare(`INSERT INTO alerts(site_id,critical_pending,last_critical,last_error) VALUES(?,?,?,?)
      ON CONFLICT(site_id) DO UPDATE SET critical_pending=max(critical_pending,excluded.critical_pending),
      last_critical=coalesce(max(last_critical,excluded.last_critical),last_critical,excluded.last_critical),
      last_error=coalesce(max(last_error,excluded.last_error),last_error,excluded.last_error)`);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      // A revoked or reassigned token cannot race a write from another IIS process.
      const current = this.db.prepare('SELECT site_id,revoked FROM sources WHERE id=?').get(source.id);
      if (!current || current.revoked || current.site_id !== (source.configuredSiteId ?? source.siteId ?? null)) throw fail(401,'Telemetry source changed; retry with current credentials');
      let accepted = 0;
      for (const r of records) {
        const result = insert.run(source.id,source.siteId,r.kind,r.ts,now,r.service,r.name,r.message,r.severity,r.traceId,r.spanId,r.parentId,
          r.duration,r.value,r.count,r.unit,r.stream,r.temporality,r.start,r.serverRequest,r.data);
        if (!result.changes) continue;
        accepted++;
        if (source.siteId && r.severity >= 17) alert.run(source.siteId,Number(r.severity >= 21),r.severity >= 21 ? now : null,now);
      }
      if (accepted) this.db.prepare('UPDATE sources SET last_seen=? WHERE id=?').run(now,source.id);
      this.db.exec('COMMIT');
      return accepted;
    } catch (e) { this.db.exec('ROLLBACK'); throw e; }
  }
  cleanup(now = Date.now(), limit = 10000) {
    return this.db.prepare('DELETE FROM events WHERE id IN (SELECT id FROM events WHERE ts < ? ORDER BY ts LIMIT ?)').run(now-RETENTION, limit).changes;
  }
  // Restrict every query including correlated trace lookups to current visible sites.
  where(filters, visibleSites, superAdmin, now = Date.now()) {
    const clauses = ['e.ts >= ?', 'e.ts <= ?'], args = [Math.max(now-RETENTION, filters.from ?? now-RETENTION), filters.to ?? now+300000];
    if (!superAdmin) {
      clauses.push('e.site_id IN (SELECT value FROM json_each(?))'); args.push(JSON.stringify(visibleSites));
    }
    if (filters.siteId === 'unlinked') {
      if (!superAdmin) throw fail(403,'Unlinked telemetry requires super administrator access');
      clauses.push('(e.site_id IS NULL OR e.site_id NOT IN (SELECT value FROM json_each(?)))'); args.push(JSON.stringify(visibleSites));
    } else if (filters.siteId) {
      if (!visibleSites.includes(filters.siteId)) throw fail(404,'Site not found');
      clauses.push('e.site_id=?'); args.push(filters.siteId);
    }
    for (const [field,col] of [['kind','kind'],['sourceId','source_id'],['service','service'],['traceId','trace_id'],['name','name']]) {
      if (filters[field]) { clauses.push('e.'+col+'=?'); args.push(filters[field]); }
    }
    if (filters.minSeverity !== undefined) { clauses.push('e.severity>=?'); args.push(filters.minSeverity); }
    if (filters.q?.trim()) {
      // Literal token search avoids user-provided FTS operators and malformed queries.
      const words = filters.q.trim().split(/\s+/).slice(0,20);
      clauses.push('e.id IN (SELECT rowid FROM events_fts WHERE events_fts MATCH ?)');
      args.push(words.map(w => '"' + w.replace(/"/g,'""') + '"').join(' AND '));
    }
    return { sql: clauses.join(' AND '), args };
  }
  search(filters, ids, admin, now = Date.now()) {
    const { sql,args } = this.where(filters,ids,admin,now);
    const limit = filters.limit || 50;
    const rows = this.db.prepare(`SELECT e.* FROM events e WHERE ${sql} ORDER BY e.ts DESC,e.id DESC LIMIT ? OFFSET ?`).all(...args,limit+1,filters.offset||0);
    return { items: rows.slice(0,limit).map(r => ({ ...r, site_id: ids.includes(r.site_id) ? r.site_id : null, data: JSON.parse(r.data) })), hasMore: rows.length>limit };
  }
  statuses(ids,now = Date.now()) {
    const query = this.db.prepare(`SELECT a.*, (SELECT max(last_seen) FROM sources WHERE site_id=? AND revoked=0) AS last_seen
      FROM (SELECT ? AS site) s LEFT JOIN alerts a ON a.site_id=s.site`);
    return Object.fromEntries(ids.map(id => {
      const row = query.get(id,id);
      const status = row.critical_pending ? 'critical' : row.last_error >= now-900000 && row.last_error > (row.acknowledged || 0) ? 'error' :
        !row.last_seen ? 'no-data' : row.last_seen < now-300000 ? 'stale' : 'healthy';
      return [id, { status, lastSeen: row.last_seen, lastError: row.last_error, lastCritical: row.last_critical, acknowledgedAt: row.acknowledged }];
    }));
  }
  acknowledge(siteId, now = Date.now()) {
    this.db.prepare('UPDATE alerts SET critical_pending=0,acknowledged=? WHERE site_id=?').run(now,siteId);
  }
  overview(filters, ids, admin, now = Date.now()) {
    const { sql,args } = this.where({ ...filters, kind: 'traces', from: filters.from ?? now-3600000 },ids,admin,now);
    const requests = this.db.prepare(`SELECT count(*) AS requests, sum(CASE WHEN severity>=17 THEN 1 ELSE 0 END) AS errors, avg(duration) AS avgDurationMs, max(duration) AS maxDurationMs FROM events e WHERE ${sql} AND server_request=1`).get(...args);
    const buckets = this.db.prepare(`SELECT CAST(ts/60000 AS INTEGER)*60000 AS time,count(*) AS requests,sum(CASE WHEN severity>=17 THEN 1 ELSE 0 END) AS errors FROM events e WHERE ${sql} AND server_request=1 GROUP BY time ORDER BY time DESC LIMIT 1440`).all(...args).reverse();
    const metricFilter = this.where({ ...filters,kind:'metrics',from:filters.from ?? now-3600000 },ids,admin,now);
    const metrics = this.db.prepare(`SELECT * FROM (SELECT e.source_id,e.service,e.name,e.unit,e.ts,e.value,e.count,e.temporality,e.data,
      row_number() OVER(PARTITION BY e.source_id,e.stream ORDER BY e.ts DESC) AS rn FROM events e WHERE ${metricFilter.sql}) WHERE rn=1 ORDER BY ts DESC LIMIT 100`).all(...metricFilter.args)
      .map(r=>({...r, data:JSON.parse(r.data)}));
    // HTTP duration histograms count requests independently of trace sampling. Group by instrument
    // and source (never add old/new semantic-convention names together). Cumulative snapshots
    // subtract the previous sample on the same stream and reset on changed start timestamps.
    const from = filters.from ?? now-3600000;
    const history = this.where({ ...filters, kind:'metrics',from:now-RETENTION },ids,admin,now);
    const httpMetricCounts = this.db.prepare(`WITH samples AS (
      SELECT e.source_id,e.service,e.name,e.stream,e.ts,e.start,e.count,e.temporality,
        lag(e.count) OVER w AS prior_count, lag(e.start) OVER w AS prior_start
      FROM events e WHERE ${history.sql} AND e.name IN ('http.server.request.duration','http.server.duration')
        AND e.count IS NOT NULL AND e.temporality IN (1,2)
      WINDOW w AS (PARTITION BY e.source_id,e.stream ORDER BY e.ts,e.id)
    ), deltas AS (
      SELECT *, CASE WHEN temporality=1 THEN count
        WHEN prior_count IS NOT NULL AND start IS prior_start AND count>=prior_count THEN count-prior_count
        WHEN start>=? THEN count ELSE NULL END AS requests FROM samples WHERE ts>=?
    ) SELECT source_id,service,name,sum(requests) AS requests,count(requests) AS measuredSamples,
      count(*) AS samples FROM deltas GROUP BY source_id,service,name ORDER BY name,service LIMIT 100`)
      .all(...history.args,from,from);
    return { ...requests, errors: requests.errors || 0, buckets, metrics, httpMetricCounts,
      requestMeasurement:'Observed HTTP server spans (sampling may undercount)' };
  }
}
let instance;
function getStore() {
  if (!instance) {
    const base = process.platform === 'win32' ? (process.env.ProgramData || 'C:\\ProgramData') : os.homedir();
    const file = process.env.TELEMETRY_DB_PATH || path.join(base,process.platform === 'win32' ? 'DeploymentTool' : '.deploymenttool','telemetry','telemetry.sqlite');
    if (!path.isAbsolute(file)) throw new Error('TELEMETRY_DB_PATH must be absolute');
    instance = new Store(file);
  }
  return instance;
}
function startRetention(store = getStore()) {
  let timer, stopped=false;
  const clean = () => {
    let delay=60000;
    try {
      // Bound each transaction; drain in subsequent ticks to avoid long API pauses.
      if (store.cleanup() >= 10000) delay=1000;
      else store.db.exec('PRAGMA wal_checkpoint(PASSIVE)');
    } catch (err) { console.error('Telemetry cleanup failed:',err.code || err.name); }
    if(!stopped){timer=setTimeout(clean,delay);timer.unref();}
  };
  clean();
  return () => { stopped=true;clearTimeout(timer); };
}
module.exports = { Store, getStore, startRetention, fail };
