const { test } = require('node:test');
const assert = require('node:assert/strict');
const { importRoots, sitePath } = require('../src/worker/site-paths');

function withEnv(values, fn) {
  const saved = Object.fromEntries(Object.keys(values).map(key => [key, process.env[key]]));
  Object.assign(process.env, values);
  try { return fn(); } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
}

const importEnv = {
  IIS_SITES_ROOT: 'C:\\ManagedSites', IIS_IMPORT_ROOTS: 'C:\\Projects',
  SystemRoot: 'C:\\Windows', ProgramFiles: 'C:\\Program Files',
  'ProgramFiles(x86)': 'C:\\Program Files (x86)', ProgramData: 'C:\\ProgramData',
};

const roots = ['C:\\Projects', 'C:\\ManagedSites'];

test('site paths accept domain-named folders directly under an allowed root', () => {
  for (const name of ['blog.example.com', 'iovigi.com', 'smooth-lingua.com', 'AgroSputnik', 'a', 'v1.2_rc-3']) {
    assert.deepEqual(sitePath('C:\\Projects\\' + name, roots), {
      physicalPath: 'C:\\Projects\\' + name, siteRoot: 'C:\\Projects',
    });
  }
  assert.equal(sitePath('C:\\Projects\\iovigi.com\\', roots).physicalPath, 'C:\\Projects\\iovigi.com');
});

test('site paths refuse dot names, reserved device names and nested or foreign folders', () => {
  for (const value of [
    'C:\\Projects\\.git', 'C:\\Projects\\site.', 'C:\\Projects\\-.', 'C:\\Projects\\..',
    'C:\\Projects\\con', 'C:\\Projects\\CON.example.com', 'C:\\Projects\\lpt1.txt', 'C:\\Projects\\nul.',
    'C:\\Projects\\a b', 'C:\\Projects\\' + 'a'.repeat(65),
    'C:\\Projects\\SamsaraForge\\api', 'C:\\Projects\\x\\..\\..\\Windows', 'C:\\Other\\site.example.com',
    'relative\\site.example.com',
  ]) {
    assert.throws(() => sitePath(value, roots), Error, value);
  }
});

test('imports stay limited to the configured roots unless IIS_IMPORT_ANY_PATH is true', () => {
  const nested = 'C:\\Projects\\SamsaraForge\\api';
  withEnv({ ...importEnv, IIS_IMPORT_ANY_PATH: 'false' }, () => {
    assert.deepEqual(importRoots(nested), ['C:\\ManagedSites', 'C:\\Projects']);
    assert.throws(() => sitePath(nested, importRoots(nested)));
  });
  withEnv({ ...importEnv, IIS_IMPORT_ANY_PATH: 'true' }, () => {
    for (const existing of [
      nested, 'C:\\Wordpress Projects\\TestShop', 'C:\\Projects\\App\\bin\\Release\\net8.0\\publish',
      'D:\\Web\\blog.example.com\\',
    ]) {
      const { physicalPath } = sitePath(existing, importRoots(existing));
      assert.equal(physicalPath, existing.replace(/\\$/, ''));
    }
    // Only the given site's own parent is added: a sibling elsewhere still needs its own entry.
    assert.throws(() => sitePath('C:\\Other\\site', importRoots(nested)));
    assert.deepEqual(importRoots(), ['C:\\ManagedSites', 'C:\\Projects']);
  });
});

test('IIS_IMPORT_ANY_PATH never makes system folders or drive roots a site root', () => {
  withEnv({ ...importEnv, IIS_IMPORT_ANY_PATH: 'true' }, () => {
    for (const existing of [
      'C:\\Windows\\site', 'C:\\Windows\\System32\\inetsrv\\site', 'c:\\program files\\App\\site',
      'C:\\Program Files (x86)\\App\\www', 'C:\\ProgramData\\App\\site', 'C:\\site', 'D:\\site',
      'C:\\Windows', 'relative\\site',
    ]) {
      assert.throws(() => sitePath(existing, importRoots(existing)), Error, existing);
    }
    // A folder that merely starts with the same letters as a system folder is not one.
    assert.equal(sitePath('C:\\Windows2\\site', importRoots('C:\\Windows2\\site')).siteRoot, 'C:\\Windows2');
  });
});
