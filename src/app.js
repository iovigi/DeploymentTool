const express = require('express');
const mongoose = require('mongoose');
const path = require('node:path');
const { handleMcp } = require('./services/mcp.service');
const mcpAccess = require('./routes/mcp-access.routes');

const app = express();
app.disable('x-powered-by');
app.use((req, res, next) => {
  res.set({
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'X-Frame-Options': 'DENY',
    'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
  });
  if (process.env.NODE_ENV === 'production') res.set('Strict-Transport-Security', 'max-age=31536000');
  if (req.path.startsWith('/api/') || req.path === '/mcp' || (req.path === '/' && (req.query.cloudflare === 'oauth' || req.query.github === 'oauth'))) {
    res.set('Cache-Control', 'no-store');
  }
  next();
});
app.post('/api/github/webhook', express.raw({ type: 'application/json', limit: '2mb', inflate: false }),
  require('./services/github.service').receive);
const telemetry = require('./telemetry/routes');
app.use('/otlp', telemetry.receiver);
// MCP file writes carry up to 1 MiB of content (base64 adds a third); other routes keep the small limit.
app.use('/mcp', express.json({ limit: '2mb', inflate: false }));
app.use(express.json({ limit: '128kb', inflate: false }));
app.use((req, res, next) => {
  req.body = req.body || {};
  next();
});
app.use(express.static(path.join(__dirname, '../public')));
app.get('/healthz', (req, res) => {
  if (mongoose.connection.readyState !== 1) return res.sendStatus(503);
  res.set('X-DeploymentTool-Health', 'ready').status(200).end();
});
app.use('/api/telemetry', telemetry.api);
app.use('/api/auth', require('./routes/auth.routes'));
app.use('/api/sites', require('./routes/sites.routes'));
app.use('/api/deployments', require('./routes/deployments.routes'));
app.use('/api/scripts', require('./routes/scripts.routes'));
app.use('/api/users', require('./routes/users.routes'));
app.use('/api/network', require('./routes/network.routes'));
app.use('/api/management', require('./routes/management.routes'));
app.use(mcpAccess.publicRoutes);
app.use('/api/mcp-access', mcpAccess.account);
app.all('/mcp', handleMcp);

app.use('/api', (req, res) => res.status(404).json({ error: 'Endpoint not found' }));
app.get(['/', '/mcp-connect.html'], (req, res) => res.sendFile(path.join(__dirname, '../public', 'index.html')));

app.use((err, req, res, next) => {
  if (res.headersSent) return next(err);
  if (err.name === 'ZodError') return res.status(400).json({
    error: err.issues.map(issue => [issue.path.join('.'), issue.message].filter(Boolean).join(' — ')).join('; '),
  });
  if (err.name === 'ValidationError' || err.name === 'CastError') {
    return res.status(400).json({ error: 'Invalid request data' });
  }
  if (err.retryAfter) res.set('Retry-After', String(err.retryAfter));
  if (err.name === 'VersionError') return res.status(409).json({ error: 'Account changed. Reload and try again.' });
  if (err.code === 11000) return res.status(409).json({ error: 'Record already exists' });
  if (err.providerError || (err.expose && err.status >= 500)) return res.status(err.status).json({ error: err.message });
  if (err.status >= 400 && err.status < 500) return res.status(err.status).json({
    error: err.type ? 'Invalid request body' : err.message,
  });
  console.error('Request failed:', err.name, err.code || '');
  res.status(500).json({ error: 'Request could not be completed' });
});

module.exports = app;
