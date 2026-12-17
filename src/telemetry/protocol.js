const protobuf = require('protobufjs');
const path = require('node:path');
const root = new protobuf.Root();
root.resolvePath = (_, target) => path.join(__dirname, 'proto', target);
const signals = { logs: ['logs', 'Logs', 'resourceLogs', 'scopeLogs', 'logRecords'],
  traces: ['trace', 'Trace', 'resourceSpans', 'scopeSpans', 'spans'],
  metrics: ['metrics', 'Metrics', 'resourceMetrics', 'scopeMetrics', 'metrics'] };
root.loadSync(Object.values(signals).map(([dir]) => 'opentelemetry/proto/collector/' + dir + '/v1/' + dir + '_service.proto'));
root.resolveAll();
function type(signal, suffix) {
  const [dir, name] = signals[signal];
  return root.lookupType('opentelemetry.proto.collector.' + dir + '.v1.Export' + name + 'Service' + suffix);
}
function decode(signal, bytes, json) {
  if (json) {
    const payload = JSON.parse(bytes.toString('utf8'));
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw new Error('Invalid OTLP request');
    return payload;
  }
  return type(signal, 'Request').toObject(type(signal, 'Request').decode(bytes), { longs: String, bytes: String });
}
function response(signal, rejected, json) {
  const field = { logs: 'rejectedLogRecords', traces: 'rejectedSpans', metrics: 'rejectedDataPoints' }[signal];
  const body = rejected ? { partialSuccess: { [field]: String(rejected), errorMessage: 'Invalid, oversized or out-of-retention records' } } : {};
  return json ? body : Buffer.from(type(signal, 'Response').encode(type(signal, 'Response').fromObject(body)).finish());
}
// google.rpc.Status fields used by OTLP HTTP error responses (details omitted).
const errorType = new protobuf.Type('Status').add(new protobuf.Field('code',1,'int32')).add(new protobuf.Field('message',2,'string'));
function sendError(req,res,httpStatus,code,message) {
  const value={code,message};
  if(req.is('application/x-protobuf')) return res.status(httpStatus).type('application/x-protobuf').send(Buffer.from(errorType.encode(value).finish()));
  return res.status(httpStatus).json(value);
}
module.exports = { signals, type, decode, response, sendError };
