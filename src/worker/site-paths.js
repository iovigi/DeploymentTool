const path = require('node:path').win32;

const csv = name => (process.env[name] || '').split(',').map(item => item.trim().toLowerCase()).filter(Boolean);
const root = () => path.resolve(process.env.IIS_SITES_ROOT);
const escapeRegex = value => value.replace(/[-/\\^$*+?.()|[\]{}]/g, '\\$&');

function isProtected(name, pool) {
  return csv('IIS_PROTECTED_SITES').includes(name.toLowerCase()) ||
    csv('IIS_PROTECTED_POOLS').includes(pool.toLowerCase());
}

const importAnyPath = () => process.env.IIS_IMPORT_ANY_PATH === 'true';

// Operating system and program folders never become a site root, even with IIS_IMPORT_ANY_PATH.
function systemFolders() {
  const env = process.env;
  return [
    env.SystemRoot || 'C:\\Windows', env.ProgramFiles || 'C:\\Program Files',
    env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', env.ProgramData || 'C:\\ProgramData',
  ].map(value => path.resolve(value).toLowerCase());
}

function isSystemFolder(value) {
  const folder = path.resolve(value).toLowerCase();
  return systemFolders().some(system => folder === system || folder.startsWith(system + '\\'));
}

// With IIS_IMPORT_ANY_PATH=true, an existing IIS site may stay wherever IIS already serves it from:
// its own parent folder counts as an import root. The path comes from IIS and is fixed after import,
// so dashboard users still cannot choose a folder. New sites are always created under IIS_SITES_ROOT.
function importRoots(existingPath) {
  const paths = (process.env.IIS_IMPORT_ROOTS || '').split(';').map(value => value.trim()).filter(Boolean);
  const roots = [root(), ...paths.filter(value => /^[a-z]:\\/i.test(value)).map(value => path.resolve(value))];
  if (importAnyPath() && typeof existingPath === 'string' && /^[a-z]:\\/i.test(existingPath)) {
    const parent = path.dirname(path.normalize(existingPath).replace(/\\+$/, ''));
    if (!isSystemFolder(parent)) roots.push(parent);
  }
  return roots.filter(value => path.parse(value).root !== value);
}

function sitePath(value, roots = [root()]) {
  if (!/^[a-z]:\\/i.test(value)) throw new Error('Physical path must use an absolute local drive path');
  const result = path.normalize(value).replace(/\\+$/, '');
  const parent = path.dirname(result);
  const directoryName = path.basename(result);
  // Dots are allowed so domain-named folders such as "blog.example.com" qualify. The name must
  // start and end with a letter, digit, "_" or "-": no ".", "..", or trailing dot, which Windows drops.
  // A reserved device name stays reserved with an extension ("con.txt"), so those are refused too.
  if (!roots.some(candidate => candidate.toLowerCase() === parent.toLowerCase()) ||
    !/^[a-z0-9](?:[a-z0-9._-]{0,62}[a-z0-9_-])?$/i.test(directoryName) ||
    /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i.test(directoryName)) {
    throw new Error('Physical path must be a direct child of an allowed IIS site root with a simple directory name');
  }
  return { physicalPath: result, siteRoot: parent };
}

module.exports = { csv, root, escapeRegex, isProtected, importAnyPath, importRoots, sitePath };
