/** The file-backed cache store and the one-time move out of global state. */

import assert from 'node:assert/strict';
import test from 'node:test';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import io from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createCacheStore, FileKeyValueStore, migrateStoreKeys } from '../out/host/platform/fileKeyValueStore.js';
import { PersistentEtagStore, REGISTRY_CACHE_STORAGE_KEY } from '../out/core/cache/persistentEtagStore.js';

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'packageawy-store-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, 'cache');
}

function memento(initial = {}) {
  const data = new Map(Object.entries(initial));
  return {
    data,
    get: (key) => data.get(key),
    update: async (key, value) => { if (value === undefined) data.delete(key); else data.set(key, value); },
  };
}

const collection = { schemaVersion: 2, entries: [['https://registry.npmjs.org/axios', { etag: 'W/"1"', body: '{"name":"axios"}' }]] };

test('values round-trip through files and survive a new store', async (t) => {
  const dir = tempDir(t);
  const store = await FileKeyValueStore.open(dir, ['k']);
  assert.equal(store.get('k'), undefined);
  await store.update('k', { a: 1 });
  assert.deepEqual(store.get('k'), { a: 1 });
  assert.deepEqual((await FileKeyValueStore.open(dir, ['k', REGISTRY_CACHE_STORAGE_KEY])).get('k'), { a: 1 });
  assert.deepEqual(readdirSync(dir), ['k.json']);
  await store.update('k', undefined);
  assert.equal((await FileKeyValueStore.open(dir, ['k', REGISTRY_CACHE_STORAGE_KEY])).get('k'), undefined);
});

test('a corrupt file reads as missing', async (t) => {
  const dir = tempDir(t);
  await (await FileKeyValueStore.open(dir, ['k', REGISTRY_CACHE_STORAGE_KEY])).update('k', 1);
  writeFileSync(join(dir, 'k.json'), '{not json');
  assert.equal((await FileKeyValueStore.open(dir, ['k', REGISTRY_CACHE_STORAGE_KEY])).get('k'), undefined);
});

test('the old global state cache moves to files and the old key is dropped', async (t) => {
  const dir = tempDir(t);
  const globalState = memento({ [REGISTRY_CACHE_STORAGE_KEY]: collection, 'other.setting': true });
  const files = await FileKeyValueStore.open(dir, [REGISTRY_CACHE_STORAGE_KEY]);
  await migrateStoreKeys(globalState, files, [REGISTRY_CACHE_STORAGE_KEY]);
  assert.equal(globalState.get(REGISTRY_CACHE_STORAGE_KEY), undefined);
  assert.equal(globalState.get('other.setting'), true, 'small state stays');
  assert.deepEqual((await FileKeyValueStore.open(dir, ['k', REGISTRY_CACHE_STORAGE_KEY])).get(REGISTRY_CACHE_STORAGE_KEY), collection);
  // A second run finds nothing to move.
  await migrateStoreKeys(globalState, files, [REGISTRY_CACHE_STORAGE_KEY]);
  assert.deepEqual(files.get(REGISTRY_CACHE_STORAGE_KEY), collection);
});

test('a newer file value wins over a leftover global state value', async (t) => {
  const dir = tempDir(t);
  const files = await FileKeyValueStore.open(dir, [REGISTRY_CACHE_STORAGE_KEY]);
  const newer = { schemaVersion: 2, entries: [] };
  await files.update(REGISTRY_CACHE_STORAGE_KEY, newer);
  const globalState = memento({ [REGISTRY_CACHE_STORAGE_KEY]: collection });
  await migrateStoreKeys(globalState, files, [REGISTRY_CACHE_STORAGE_KEY]);
  assert.deepEqual(files.get(REGISTRY_CACHE_STORAGE_KEY), newer);
  assert.equal(globalState.get(REGISTRY_CACHE_STORAGE_KEY), undefined);
});

test('the registry cache persists into the file store with the same bounds', async (t) => {
  const dir = tempDir(t);
  const files = await FileKeyValueStore.open(dir, [REGISTRY_CACHE_STORAGE_KEY]);
  const store = new PersistentEtagStore(files, undefined, { trailingDelayMs: 0, maxDelayMs: 0 });
  store.set('https://registry.npmjs.org/left-pad', { etag: 'W/"2"', body: '{"name":"left-pad"}' });
  const file = join(dir, `${encodeURIComponent(REGISTRY_CACHE_STORAGE_KEY)}.json`);
  const deadline = Date.now() + 3000;
  while (!existsSync(file)) {
    assert.ok(Date.now() < deadline, 'registry cache file was not written');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  store.dispose();
  const written = JSON.parse(readFileSync(join(dir, `${encodeURIComponent(REGISTRY_CACHE_STORAGE_KEY)}.json`), 'utf8'));
  assert.equal(written.schemaVersion, 2);
  assert.deepEqual(written.entries.map(([key]) => key), ['https://registry.npmjs.org/left-pad']);
});

/** A directory that can never be created: its parent is a regular file. */
function unwritableDir(t) {
  const root = mkdtempSync(join(tmpdir(), 'packageawy-store-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, 'blocker'), '');
  return join(root, 'blocker', 'cache');
}

test('a failed write rejects, and later writes of the key still run', async (t) => {
  const store = await FileKeyValueStore.open(unwritableDir(t), ['k']);
  await assert.rejects(store.update('k', 1));
  await assert.rejects(store.update('k', 2));
});

test('a failed write during migration keeps the global state cache', async (t) => {
  const globalState = memento({ [REGISTRY_CACHE_STORAGE_KEY]: collection });
  await migrateStoreKeys(globalState, (await FileKeyValueStore.open(unwritableDir(t), ['k', REGISTRY_CACHE_STORAGE_KEY])), [REGISTRY_CACHE_STORAGE_KEY]);
  assert.deepEqual(globalState.get(REGISTRY_CACHE_STORAGE_KEY), collection);
});

test('an unwritable storage folder keeps the cache in global state', async (t) => {
  const globalState = memento();
  const cache = await createCacheStore(unwritableDir(t), globalState, [REGISTRY_CACHE_STORAGE_KEY]);
  assert.equal(cache.fileBacked, false);
  assert.equal(cache.store, globalState);
  const writable = await createCacheStore(tempDir(t), globalState, [REGISTRY_CACHE_STORAGE_KEY]);
  assert.equal(writable.fileBacked, true);
  assert.ok(writable.store instanceof FileKeyValueStore);
});

test('opening waits for asynchronous hydration; get never reads and updates invalidate cached hits and misses', async t => {
  const dir = tempDir(t);
  const read = io.readFile;
  let release;
  let reads = 0;
  t.mock.method(io, 'readFile', async () => {
    reads++;
    await new Promise(resolve => { release = resolve; });
    return '{"old":true}';
  });
  let exposed = false;
  const opening = FileKeyValueStore.open(dir, ['k', 'k']).then(store => { exposed = true; return store; });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(exposed, false);
  release();
  const store = await opening;
  assert.deepEqual(store.get('k'), { old: true });
  assert.equal(store.get('missing'), undefined);
  assert.equal(reads, 1, 'deduplicate preload keys and serve reads entirely from memory');
  io.readFile.mock.restore();

  const update = store.update('k', { new: true });
  assert.deepEqual(store.get('k'), { new: true }, 'invalidate before the write resolves');
  await update;
  await store.update('missing', 2);
  assert.equal(store.get('missing'), 2);
  await io.writeFile(join(dir, 'k.json'), '3');
  assert.deepEqual(store.get('k'), { new: true }, 'external edits remain invisible within a session');
  assert.equal((await FileKeyValueStore.open(dir, ['k'])).get('k'), 3, 'a new session reloads disk');
  await store.update('k', undefined);
  assert.equal(store.get('k'), undefined);
  await assert.rejects(read(join(dir, 'k.json')), { code: 'ENOENT' });
});

for (const code of ['ENOENT', 'EACCES', 'EPERM', undefined]) {
  test(`cache read failures still read as missing (${code ?? 'unexpected error'})`, async t => {
    const error = code === undefined ? new TypeError('read failed') : Object.assign(new Error('read failed'), { code });
    t.mock.method(io, 'readFile', async () => { throw error; });
    const store = await FileKeyValueStore.open(tempDir(t), ['k']);
    assert.equal(store.get('k'), undefined);
    await store.update('k', 1);
    assert.equal(store.get('k'), 1);
  });
}

test('the async probe completes mkdir, write and remove before loading keys', async t => {
  const calls = [];
  for (const method of ['mkdir', 'writeFile', 'rm', 'readFile']) {
    t.mock.method(io, method, async () => { calls.push(method); return method === 'readFile' ? '1' : undefined; });
  }
  const cache = await createCacheStore('/cache', memento(), ['k']);
  assert.deepEqual(calls, ['mkdir', 'writeFile', 'rm', 'readFile']);
  assert.equal(cache.store.get('k'), 1);
});

for (const method of ['mkdir', 'writeFile', 'rm']) {
  for (const error of [Object.assign(new Error('denied'), { code: 'EACCES' }), new TypeError('unexpected')]) {
    test(`a failed async ${method} probe preserves the fallback (${error.name})`, async t => {
      for (const operation of ['mkdir', 'writeFile', 'rm']) {
        t.mock.method(io, operation, async () => { if (operation === method) throw error; });
      }
      const fallback = memento({ k: 1 });
      const cache = await createCacheStore('/cache', fallback, ['k']);
      assert.equal(cache.fileBacked, false);
      assert.equal(cache.store, fallback);
    });
  }
}

test('writes including deletion stay ordered after a rejected write', async t => {
  const dir = tempDir(t);
  const store = await FileKeyValueStore.open(dir, ['k']);
  const write = io.writeFile;
  const remove = io.rm;
  const calls = [];
  let started;
  const firstStarted = new Promise(resolve => { started = resolve; });
  let release;
  const held = new Promise(resolve => { release = resolve; });
  t.mock.method(io, 'writeFile', async (file, value, ...args) => {
    calls.push(value);
    if (value === '1') { started(); await held; throw Object.assign(new Error('denied'), { code: 'EACCES' }); }
    return write(file, value, ...args);
  });
  t.mock.method(io, 'rm', async (...args) => { calls.push('delete'); return remove(...args); });
  const first = assert.rejects(store.update('k', 1), { code: 'EACCES' });
  const second = store.update('k', undefined);
  const third = store.update('k', 3);
  await firstStarted;
  assert.deepEqual(calls, ['1']);
  assert.equal(store.get('k'), 3);
  release();
  await Promise.all([first, second, third]);
  assert.deepEqual(calls, ['1', 'delete', '3']);
  assert.equal(JSON.parse(await io.readFile(join(dir, 'k.json'), 'utf8')), 3);
});

test('migration retains the legacy value until the file rename has completed', async t => {
  const dir = tempDir(t);
  const store = await FileKeyValueStore.open(dir, ['k']);
  const legacy = memento({ k: 1 });
  const rename = io.rename;
  let started;
  const renameStarted = new Promise(resolve => { started = resolve; });
  let release;
  const held = new Promise(resolve => { release = resolve; });
  t.mock.method(io, 'rename', async (...args) => { started(); await held; return rename(...args); });
  const migration = migrateStoreKeys(legacy, store, ['k']);
  await renameStarted;
  assert.equal(legacy.get('k'), 1);
  release();
  await migration;
  assert.equal(legacy.get('k'), undefined);
  assert.equal((await FileKeyValueStore.open(dir, ['k'])).get('k'), 1);
});
