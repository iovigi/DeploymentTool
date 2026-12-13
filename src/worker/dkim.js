// DKIM keys for hMailServer domains. The worker generates an RSA key per domain and selector, stores the
// private key in a folder only SYSTEM, Administrators and the hMailServer service account can read, and returns
// the DNS TXT record to publish.
const { generateKeyPairSync, createPrivateKey, createPublicKey } = require('node:crypto');
const { execFile } = require('node:child_process');
const fs = require('node:fs/promises');
const path = require('node:path').win32;
const { promisify } = require('node:util');

const execFileAsync = promisify(execFile);
const SELECTOR = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

function keyDirectory() {
  const configured = process.env.DKIM_KEY_DIR;
  return path.resolve(configured || path.join(process.env.ProgramData || 'C:\\ProgramData', 'DeploymentTool', 'dkim'));
}

// A dated default selector lets a later rotation publish a new record before the old one is removed.
function defaultSelector(now = new Date()) {
  return 'dt' + now.toISOString().slice(0, 7).replace('-', '');
}

function checkSelector(selector) {
  if (!SELECTOR.test(selector)) throw new Error('A DKIM selector uses lower-case letters, digits and inner dashes only');
  return selector;
}

function keyPath(domain, selector, directory = keyDirectory()) {
  checkSelector(selector);
  if (!/^[a-z0-9.-]+$/.test(domain) || domain.includes('..')) throw new Error('Invalid mail domain');
  return path.join(directory, `${domain}.${selector}.pem`);
}

// The key belongs in the DKIM folder; never read or advertise a key file configured somewhere else.
function insideDirectory(file, directory = keyDirectory()) {
  const resolved = path.resolve(file || '');
  return resolved.toLowerCase().startsWith(directory.toLowerCase() + '\\');
}

function dnsRecord(domain, selector, privateKeyPem) {
  const der = createPublicKey(createPrivateKey(privateKeyPem)).export({ type: 'spki', format: 'der' });
  return {
    name: `${selector}._domainkey.${domain}`,
    type: 'TXT',
    value: `v=DKIM1; k=rsa; p=${der.toString('base64')}`,
  };
}

async function protect(target, { acl = process.platform === 'win32' } = {}) {
  if (!acl) return;
  const icacls = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'icacls.exe');
  const grants = ['*S-1-5-18:(OI)(CI)F', '*S-1-5-32-544:(OI)(CI)F'];
  // hMailServer must read the key to sign. Grant read to its service account when it is not LocalSystem.
  const reader = await mailServiceAccount();
  if (reader) grants.push(`${reader}:(OI)(CI)R`);
  await execFileAsync(icacls, [target, '/inheritance:r', '/grant:r', ...grants, '/Q'], { windowsHide: true });
}

// The account hMailServer runs as, for example "NT SERVICE\hMailServer". Null for LocalSystem (already granted).
async function mailServiceAccount() {
  if (process.env.DKIM_KEY_READER !== undefined) return validAccount(process.env.DKIM_KEY_READER);
  try {
    const sc = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'sc.exe');
    const { stdout } = await execFileAsync(sc, ['qc', 'hMailServer'], { windowsHide: true });
    return validAccount(/SERVICE_START_NAME\s*:\s*(.+)/.exec(stdout)?.[1]?.trim() || '');
  } catch { return null; }
}

function validAccount(account) {
  if (!account || /^(LocalSystem|NT AUTHORITY\\SYSTEM)$/i.test(account)) return null;
  // Account names are passed to icacls as one argument; refuse anything that is not a plain DOMAIN\name.
  return /^[\w .-]{1,64}\\[\w .$-]{1,64}$/.test(account) ? account : null;
}

// Creates a new key file. Refuses to overwrite: a selector's key must stay stable while its DNS record is published.
async function createKey(domain, selector, options = {}) {
  const directory = options.directory || keyDirectory();
  await fs.mkdir(directory, { recursive: true });
  await protect(directory, options);
  const file = keyPath(domain, selector, directory);
  const { privateKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  });
  // The file inherits the folder's restricted access list. Do not set file permissions with the folder's
  // (OI)(CI) grants: icacls ignores those on a file and would leave it with an empty access list.
  await fs.writeFile(file, privateKey, { flag: 'wx' });
  return { file, record: dnsRecord(domain, selector, privateKey) };
}

async function readRecord(domain, selector, file, directory = keyDirectory()) {
  if (!selector || !file || !insideDirectory(file, directory)) return null;
  try { return dnsRecord(domain, selector, await fs.readFile(file, 'utf8')); }
  catch { return null; }
}

module.exports = { keyDirectory, defaultSelector, checkSelector, keyPath, insideDirectory, dnsRecord, createKey, readRecord, validAccount };
