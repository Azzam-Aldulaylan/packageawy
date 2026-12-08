import test from 'node:test';
import assert from 'node:assert/strict';
import { PersistentProjectCacheStore, PROJECT_CACHE_STORAGE_KEY } from '../out/core/cache/projectCacheStore.js';
import { isImmutableJson, parseImmutableJson, immutableJsonSubgraph } from '../out/core/immutableJson.js';
import { isValidOutbound } from '../out/host/outboundValidation.js';
import { isPackageRows } from '../out/core/validation.js';
import { constructHydratedSnapshot, hydrateSnapshot, snapshotCacheText } from './helpers/outbound-snapshot.mjs';

test('the actual persisted collection hydrates once into frozen rows reused by outbound construction', async () => {
  const text = snapshotCacheText(2);
  const original = JSON.parse(text);
  const values = new Map();
  const kv = { get: key => values.get(key), update: async (key, value) => { values.set(key, value); } };
  const writer = new PersistentProjectCacheStore(kv);
  writer.set(...original.entries[0]);
  await new Promise(resolve => setImmediate(resolve));
  const persisted = values.get(PROJECT_CACHE_STORAGE_KEY);
  assert.equal(typeof persisted, 'string');
  assert.deepEqual(JSON.parse(persisted), original);
  const reader = new PersistentProjectCacheStore(kv);
  const snapshot = reader.get('project');
  const message = constructHydratedSnapshot(snapshot);
  assert.equal(message.data.rows, snapshot.rows);
  assert.ok(isImmutableJson(snapshot.rows));
  const visit = value => {
    if (typeof value !== 'object' || value === null) return;
    assert.ok(Object.isFrozen(value));
    assert.throws(() => Object.defineProperty(value, 'toJSON', { value() {} }), TypeError);
    for (const child of Object.values(value)) visit(child);
  };
  visit(snapshot);
  assert.ok(isValidOutbound(message));
  assert.deepEqual(JSON.parse(JSON.stringify(message)), constructHydratedSnapshot(original.entries[0][1]));
  original.entries[0][1].rows[0].name = 'mutated';
  assert.equal(snapshot.rows[0].name, 'package-0');
  assert.equal(reader.get('project'), snapshot);
});

test('legacy object caches remain readable and isolated by the defensive copy', () => {
  const source = JSON.parse(snapshotCacheText(1));
  const reader = new PersistentProjectCacheStore({ get: () => source, update: async () => {} });
  const snapshot = reader.get('project');
  assert.equal(isImmutableJson(snapshot.rows), false);
  const message = constructHydratedSnapshot(snapshot);
  assert.notEqual(message.data.rows, snapshot.rows);
  source.entries[0][1].rows[0].name = 'changed';
  assert.equal(message.data.rows[0].name, 'package-0');
  assert.ok(isValidOutbound(message));
});

for (const text of ['{', 'null', '{}', '{"schemaVersion":999,"entries":[]}',
  snapshotCacheText(1).replace('"id":0', '"id":1e999'),
  snapshotCacheText(1).replace('"id":0', '"toJSON":null,"id":0'),
  snapshotCacheText(1).replace('"severity":"high"', '"severity":"invalid"')]) {
  test('invalid JSON, unsafe values and invalid cache schema produce an empty store', () => {
    const store = new PersistentProjectCacheStore({ get: () => text, update: async () => {} });
    assert.equal(store.get('project'), undefined);
  });
}

test('only owned own-data subtrees can acquire immutable provenance', () => {
  assert.throws(() => parseImmutableJson({ toString() { assert.fail('must not coerce'); } }));
  assert.throws(() => immutableJsonSubgraph(Object.freeze({}), 'rows'));
  const root = parseImmutableJson('{"__proto__":{"value":1},"constructor":{"value":2},"rows":[{"n":1}]}');
  assert.equal(Object.getPrototypeOf(root), Object.prototype);
  assert.deepEqual(immutableJsonSubgraph(root, '__proto__'), { value: 1 });
  assert.deepEqual(immutableJsonSubgraph(root, 'constructor'), { value: 2 });
  assert.throws(() => immutableJsonSubgraph(root, 'toString'));
  assert.ok(isImmutableJson(immutableJsonSubgraph(root, 'rows')));
});

test('hydrated provenance never exempts replacement graphs or later prototype hooks', () => {
  const message = constructHydratedSnapshot(hydrateSnapshot(snapshotCacheText(1)));
  for (const prototype of [Object.prototype, Array.prototype]) {
    let reads = 0;
    try {
      Object.defineProperty(prototype, 'toJSON', { configurable: true, get() { reads++; throw new Error('must not read'); } });
      assert.equal(isValidOutbound(message), false);
      assert.equal(reads, 0);
    } finally { delete prototype.toJSON; }
    assert.ok(isValidOutbound(message));
  }
  const replacement = structuredClone(message.data.rows);
  let reads = 0;
  Object.defineProperty(replacement[0], 'name', { enumerable: true, get() { reads++; return 'bad'; } });
  message.data.rows = replacement;
  assert.equal(isValidOutbound(message), false);
  assert.equal(reads, 0);
});

test('row shape reuse excludes mutable, caller-frozen and invalid parser-owned arrays', () => {
  for (const freeze of [value => value, Object.freeze]) {
    const rows = JSON.parse(snapshotCacheText(1)).entries[0][1].rows;
    freeze(rows);
    assert.ok(isPackageRows(rows));
    rows[0].name = 42;
    assert.equal(isPackageRows(rows), false);
  }
  const root = parseImmutableJson(snapshotCacheText(1).replace('"name":"package-0"', '"name":42'));
  const invalid = immutableJsonSubgraph(root, 'entries', 0, 1, 'rows');
  assert.equal(isPackageRows(invalid), false);
  assert.equal(isPackageRows(invalid), false);
  const message = constructHydratedSnapshot(hydrateSnapshot(snapshotCacheText(1)));
  try {
    Object.defineProperty(Object.prototype, 'description', { configurable: true, value: 42 });
    assert.equal(isValidOutbound(message), false, 'inherited schema fields force a fresh shape check');
  } finally { delete Object.prototype.description; }
  assert.ok(isValidOutbound(message));
  message.data.availability = { updates: 'invalid', advisories: 'complete', unavailableUpdatePackages: [] };
  assert.equal(isValidOutbound(message), false, 'metadata still validates when rows already passed the shape check');
});
