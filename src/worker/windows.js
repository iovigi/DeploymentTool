const { execFile } = require('node:child_process');
const path = require('node:path');
const http = require('node:http');
const https = require('node:https');

const windows = process.env.SystemRoot || 'C:\\Windows';
const scripts = path.resolve(__dirname, '../../scripts/windows');

function localEnvironment() {
  // PATHEXT is required: without it PowerShell does not treat .exe files as programs and opens them
  // through the shell instead, so native tools such as icacls return no output and no exit code.
  const names = ['SystemRoot', 'SystemDrive', 'windir', 'Path', 'PATHEXT', 'ComSpec', 'TEMP', 'TMP', 'ProgramData',
    'USERPROFILE', 'LOCALAPPDATA', 'APPDATA', 'ProgramFiles', 'ProgramFiles(x86)'];
  return Object.fromEntries(names.filter(name => process.env[name]).map(name => [name, process.env[name]]));
}

function invoke(script, values = {}, { timeout = 45000, genericError = false, use32Bit = false } = {}) {
  const powershell = path.join(windows, use32Bit ? 'SysWOW64' : 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  return new Promise((resolve, reject) => {
    const child = execFile(powershell, [
      '-NoLogo', '-NoProfile', '-NonInteractive', '-File', path.join(scripts, script),
    ], {
      windowsHide: true, timeout, maxBuffer: 2 * 1024 * 1024, env: localEnvironment(),
    }, (error, stdout, stderr) => {
      if (error) {
        const known = stderr.match(/DT_ERROR:([^\r\n]+)/)?.[1]?.trim();
        return reject(new Error(known || (genericError ? 'Windows operation failed; check the local configuration and permissions' :
          `Windows operation failed (${script}${error.killed ? ', timed out' : ''})`)));
      }
      try { resolve(JSON.parse(stdout.replace(/^\uFEFF/, ''))); }
      catch { reject(new Error(`Invalid output from ${script}`)); }
    });
    child.stdin.on('error', () => {});
    child.stdin.end(JSON.stringify(values).replace(/[^\x00-\x7F]/g, char => '\\u' + char.charCodeAt(0).toString(16).padStart(4, '0')));
  });
}

function configuredProbe() {
  const host = process.env.IIS_HEALTH_HOST || '';
  if (host && !/^[a-z0-9.-]+(?::[0-9]{1,5})?$/i.test(host)) throw new Error('IIS_HEALTH_HOST must be an IIS hostname');
  const url = new URL(process.env.IIS_HEALTH_URL);
  if (!['http:', 'https:'].includes(url.protocol) ||
      !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) || url.username || url.password ||
      url.search || url.hash || url.pathname !== '/healthz') {
    throw new Error('IIS_HEALTH_URL must be a loopback HTTP(S) URL with path /healthz');
  }
  return url;
}

async function checkHttp() {
  const url = configuredProbe();
  const client = url.protocol === 'https:' ? https : http;
  return new Promise(resolve => {
    const host = process.env.IIS_HEALTH_HOST;
    const req = client.get(url, {
      ...(host && { headers: { Host: host }, servername: host.split(':')[0] }),
      signal: AbortSignal.timeout(3500),
    }, res => {
      res.resume();
      resolve({ ok: res.statusCode === 200 && res.headers['x-deploymenttool-health'] === 'ready', statusCode: res.statusCode });
    });
    req.on('error', error => resolve({ ok: false, error: error.code || error.name }));
  });
}

function checkSiteHttp({ protocol, hostname, port }) {
  const client = protocol === 'https' ? https : http;
  return new Promise(resolve => {
    const request = client.request({
      hostname: '127.0.0.1', port, path: '/', method: 'HEAD', agent: false,
      headers: { Host: hostname + (port === (protocol === 'https' ? 443 : 80) ? '' : ':' + port) },
      ...(protocol === 'https' && { servername: hostname }),
      signal: AbortSignal.timeout(3500),
    }, response => {
      response.resume();
      resolve({ reachable: true, httpStatus: response.statusCode, ok: response.statusCode >= 200 && response.statusCode < 400 });
    });
    request.on('error', error => resolve({ reachable: false, ok: false, error: error.code || error.name }));
    request.end();
  });
}

module.exports = { invoke, configuredProbe, checkHttp, checkSiteHttp, localEnvironment };
