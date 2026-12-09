const { test } = require('node:test');
const assert = require('node:assert/strict');
const { sitePath } = require('../src/worker/site-paths');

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
