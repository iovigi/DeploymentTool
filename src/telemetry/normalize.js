const { createHash } = require('node:crypto');
const { signals } = require('./protocol');
const RETENTION = 30 * 86400000;
const MAX_RECORDS = 5000;
const secret = /(?:password|passwd|secret|authorization|cookie|api[._-]?key|access[._-]?token|refresh[._-]?token|connection[._-]?string)/i;
const list = value => Array.isArray(value) ? value : [];
const str = (v, max = 2048) => typeof v === 'string' ? v.slice(0, max) : '';
function any(v, depth = 0) {
  if (!v || typeof v !== 'object' || depth > 8) return null;
  for (const key of ['stringValue', 'boolValue', 'intValue', 'doubleValue', 'bytesValue']) {
    if (Object.hasOwn(v, key)) return typeof v[key] === 'string' ? v[key].slice(0, 16384) : v[key];
  }
  if (v.arrayValue) return list(v.arrayValue.values).slice(0, 128).map(x => any(x, depth + 1));
  if (v.kvlistValue) return attrs(v.kvlistValue.values, depth + 1);
  return null;
}
function attrs(values, depth = 0) {
  const result = Object.create(null);
  for (const item of list(values).slice(0, 256)) {
    const key = str(item?.key, 256);
    if (key) result[key] = secret.test(key) ? '[REDACTED]' : any(item.value, depth + 1);
  }
  return result;
}
function timestamp(v, fallback = NaN) {
  if (v === undefined || v === null || v === '' || v === '0' || v === 0) return fallback;
  if (!/^\d{1,20}$/.test(String(v))) return NaN;
  return Number(BigInt(v) / 1000000n);
}
function hex(v, size) {
  if (typeof v !== 'string' || !v) return '';
  const out = new RegExp('^[0-9a-fA-F]{' + size * 2 + '}$').test(v) ? v.toLowerCase() : Buffer.from(v, 'base64').toString('hex');
  return out.length === size * 2 && !/^0+$/.test(out) ? out : '';
}
function number(v) { return v !== null && v !== undefined && Number.isFinite(Number(v)) ? Number(v) : null; }
function canonical(v) {
  if (Array.isArray(v)) return v.map(canonical);
  if (v && typeof v === 'object') return Object.fromEntries(Object.keys(v).sort().map(k => [k, canonical(v[k])]));
  return v;
}
function hash(v) { return createHash('sha256').update(JSON.stringify(canonical(v))).digest('hex'); }
function normalize(signal, body, now = Date.now()) {
  const [, , resourceKey, scopeKey, itemKey] = signals[signal];
  if (body[resourceKey] !== undefined && !Array.isArray(body[resourceKey])) throw new Error('Invalid resource list');
  const records = [];
  let rejected = 0, total = 0;
  function add(row, details) {
    total++;
    if (total > MAX_RECORDS || !Number.isFinite(row.ts) || row.ts < now - RETENTION || row.ts > now + 300000) { rejected++; return; }
    const data = JSON.stringify(details);
    if (Buffer.byteLength(data) > 65536) { rejected++; return; }
    records.push({ severity: 0, traceId: '', spanId: '', parentId: '', duration: null, value: null, count: null,
      unit: '', stream: '', temporality: 0, start: null, serverRequest: 0, ...row, data });
  }
  for (const group of list(body[resourceKey])) {
    const resource = attrs(group?.resource?.attributes);
    const service = str(resource['service.name'], 256) || 'unknown_service';
    for (const scoped of list(group?.[scopeKey])) {
      const scope = { name: str(scoped?.scope?.name), version: str(scoped?.scope?.version), attributes: attrs(scoped?.scope?.attributes) };
      for (const item of list(scoped?.[itemKey])) {
        if (!item || typeof item !== 'object') { rejected++; continue; }
        const attributes = attrs(item.attributes);
        const base = { kind: signal, service, name: str(item.name), message: '', traceId: hex(item.traceId,16), spanId: hex(item.spanId,8) };
        if (signal === 'logs') {
          const body = any(item.body);
          const severityText = str(item.severityText, 80);
          const severity = Number(item.severityNumber || 0);
          const fallback = /fatal|critical/i.test(severityText) ? 21 : /error/i.test(severityText) ? 17 : /warn/i.test(severityText) ? 13 : 0;
          add({ ...base, ts: timestamp(item.timeUnixNano, timestamp(item.observedTimeUnixNano, now)),
            severity: Number.isInteger(severity) && severity >= 1 && severity <= 24 ? severity : fallback,
            name: severityText, message: typeof body === 'string' ? body : JSON.stringify(body) }, { resource, scope, attributes, body, severityText });
        } else if (signal === 'traces') {
          const start = timestamp(item.startTimeUnixNano), end = timestamp(item.endTimeUnixNano);
          const httpStatus = Number(attributes['http.response.status_code'] || attributes['http.status_code']);
          const bad = Number(item.status?.code) === 2 || httpStatus >= 500;
          const serverRequest = Number(item.kind) === 2 && Boolean(attributes['http.request.method'] || attributes['http.method']);
          if (!base.traceId || !base.spanId || !Number.isFinite(end) || end < start || end > now + 300000) { rejected++; continue; }
          add({ ...base, ts: start, severity: bad ? 17 : 0, message: str(item.status?.message), parentId: hex(item.parentSpanId,8),
            duration: end - start, serverRequest: Number(serverRequest) }, { resource, scope, attributes, status: item.status,
            spanKind: item.kind, events: list(item.events).slice(0,128).map(e => ({ name: str(e.name), timeUnixNano: e.timeUnixNano, attributes: attrs(e.attributes) })),
            links: list(item.links).slice(0,128).map(l => ({ traceId: hex(l.traceId,16), spanId: hex(l.spanId,8), attributes: attrs(l.attributes) })) });
        } else {
          const key = ['gauge','sum','histogram','exponentialHistogram','summary'].find(k => item[k]);
          if (!key || !base.name) { rejected++; continue; }
          const metric = item[key];
          for (const p of list(metric.dataPoints)) {
            if (!p || typeof p !== 'object') { rejected++; continue; }
            const pointAttrs = attrs(p.attributes);
            const value = number(p.asDouble ?? p.asInt ?? p.sum);
            const count = number(p.count);
            const safePoint = { ...p, attributes: pointAttrs, exemplars: list(p.exemplars).slice(0,32).map(e => ({
              traceId: hex(e.traceId,16), spanId: hex(e.spanId,8), timeUnixNano: e.timeUnixNano, asDouble: e.asDouble, asInt: e.asInt,
              filteredAttributes: attrs(e.filteredAttributes)
            })) };
            add({ ...base, ts: timestamp(p.timeUnixNano), value, count, unit: str(item.unit, 80),
              start: timestamp(p.startTimeUnixNano, null), temporality: Number(metric.aggregationTemporality || 0),
              stream: hash([resource, scope, base.name, item.unit, key, pointAttrs]), message: str(item.description) },
              { resource, scope, attributes: pointAttrs, metricType: key, monotonic: metric.isMonotonic, point: safePoint });
          }
        }
      }
    }
  }
  return { records, rejected };
}
module.exports = { normalize, RETENTION, hex };
