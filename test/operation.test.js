const { test } = require('node:test');
const assert = require('node:assert/strict');
const Operation = require('../src/models/Operation');
const { schemas } = require('../src/services/management.service');

test('jobs keep an empty payload so the worker can validate it', () => {
  const operation = new Operation({ kind: 'hosts.read', payload: {}, requestedBy: 'admin' });
  assert.equal(operation.validateSync(), undefined);
  // toObject applies the same minimize rule Mongoose uses when it saves the document.
  const stored = operation.toObject();
  assert.deepEqual(stored.payload, {});
  assert.deepEqual(schemas['hosts.read'].parse(stored.payload), {});
});
