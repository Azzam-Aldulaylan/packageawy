import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  KEV_MANUAL_RETRY_MS, KEV_MAX_RESPONSE_BYTES, KEV_MAX_STORED_BYTES, KEV_MAX_WIRE_BYTES, KEV_REFRESH_MS, KEV_RETRY_MS,
  KEV_STORAGE_KEY, KEV_TIMEOUT_MS, KEV_URL, KevCatalog,
} from '../out/core/advisories/kevCatalog.js';
import { parseKevIndex } from '../out/core/advisories/kevIndex.js';
import { FileKeyValueStore } from '../out/host/platform/fileKeyValueStore.js';
import { RpcPlatform } from '../out/host/platform/rpc/rpcPlatform.js';
import { parseInitialize } from '../out/host/platform/rpc/validation.js';
import { fakeClient, init } from './helpers/rpc-client.mjs';

const fixture = JSON.parse(await readFile(new URL('./fixtures/kev/catalog.json', import.meta.url), 'utf8'));
const checkedAt = Date.parse('2026-12-26');
const on = () => true;
const offline = () => { throw new Error('offline'); };

function memoryStore() {
  const entries = new Map();
  return {
    get: key => entries.get(key),
    update: async (key, value) => entries.set(key, value),
  };
}

function reply(data = fixture, etag = '"list"') {
  return { status: 200, body: JSON.stringify(data), headers: { etag }, wireBytes: 200 };
}

const unchanged = { status: 304, body: '', headers: {}, wireBytes: 0 };

function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

async function sharedStores(t) {
  const directory = await mkdtemp(path.join(tmpdir(), 'packageawy-kev-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return [new FileKeyValueStore(directory), new FileKeyValueStore(directory)];
}

test('the saved catalog contains only dates, advisory mappings and freshness metadata', async () => {
  const store = memoryStore();
  const client = { get(url, options) {
    assert.equal(url, KEV_URL);
    assert.equal(options.followRedirects, false);
    assert.equal(options.maxWireBytes, KEV_MAX_WIRE_BYTES);
    assert.equal(options.maxResponseBytes, KEV_MAX_RESPONSE_BYTES);
    return reply();
  } };
  const catalog = new KevCatalog(client, store, () => checkedAt);
  await catalog.refresh(on);

  assert.deepEqual(catalog.current.index.dates, {
    'CVE-2025-55182': '2025-12-05',
    'CVE-2020-11023': '2025-01-23',
    'CVE-2025-29927': '2026-12-16',
  });
  assert.equal(catalog.current.index.aliases['GHSA-JPCQ-CGW6-V4J6'], 'CVE-2020-11023');
  const stored = JSON.stringify(store.get(KEV_STORAGE_KEY));
  assert.ok(stored.length < KEV_MAX_STORED_BYTES);
  assert.doesNotMatch(stored, /requiredAction|notes|vendorProject|github\.com/);
});

test('a 304 renews a matching saved catalog and waits a day from the request', async t => {
  const [first, second] = await sharedStores(t);
  const initial = new KevCatalog({ get: () => reply() }, first, () => checkedAt);
  await initial.refresh(on);
  let now = checkedAt + KEV_REFRESH_MS;
  const get = t.mock.fn((_url, options) => {
    assert.equal(options.headers['if-none-match'], '"list"');
    return unchanged;
  });
  const restarted = new KevCatalog({ get }, second, () => now);
  await restarted.refresh(on);
  assert.equal(restarted.current.checkedAt, now);
  assert.deepEqual(restarted.current.index, initial.current.index);
  now += KEV_REFRESH_MS - 1;
  await restarted.refresh(on);
  assert.equal(get.mock.callCount(), 1);
});

test('a 304 without a saved catalog backs off across restarts', async t => {
  const [first, second] = await sharedStores(t);
  const get = t.mock.fn(() => unchanged);
  const initial = new KevCatalog({ get }, first, () => checkedAt);
  await initial.refresh(on);
  assert.equal(initial.current, undefined);
  assert.equal((await second.readLatest(KEV_STORAGE_KEY)).retryAt, checkedAt + KEV_RETRY_MS);
  let now = checkedAt + KEV_RETRY_MS - 1;
  const restarted = new KevCatalog({ get }, second, () => now);
  await restarted.refresh(on);
  assert.equal(restarted.current, undefined);
  assert.equal(get.mock.callCount(), 1);
  now += 1;
  await restarted.refresh(on);
  assert.equal(get.mock.callCount(), 2, 'a failed check is tried again after an hour');
});

function manualRefresh(catalog, enabled = on) {
  catalog.requestRetry();
  return catalog.refresh(enabled);
}

test('manual retry can download the missing catalog after 30 seconds', async t => {
  const store = memoryStore();
  let now = checkedAt;
  const get = t.mock.fn(() => {
    if (now === checkedAt) return offline();
    return reply();
  });
  const catalog = new KevCatalog({ get }, store, () => now);
  await catalog.refresh(on);
  now += KEV_MANUAL_RETRY_MS - 1;
  await manualRefresh(catalog);
  assert.equal(get.mock.callCount(), 1);
  now += 1;
  await catalog.refresh(on);
  await manualRefresh(catalog, () => false);
  assert.equal(get.mock.callCount(), 1);
  await manualRefresh(catalog);
  assert.equal(get.mock.callCount(), 2);
  assert.equal(catalog.current.checkedAt, now);
});

test('manual retry respects the backoff when a catalog is already saved', async t => {
  const store = memoryStore();
  await new KevCatalog({ get: () => reply() }, store, () => checkedAt).refresh(on);
  const saved = store.get(KEV_STORAGE_KEY);
  await store.update(KEV_STORAGE_KEY, { ...saved, retryAt: checkedAt + KEV_RETRY_MS });
  const get = t.mock.fn(offline);
  const catalog = new KevCatalog({ get }, store, () => checkedAt + KEV_MANUAL_RETRY_MS);
  await manualRefresh(catalog);
  assert.equal(get.mock.callCount(), 0);
  assert.deepEqual(catalog.current, saved.catalog);
});

test('a failed manual retry restarts the delay for a fresh catalog', async t => {
  const [first, second] = await sharedStores(t);
  let now = checkedAt;
  const get = t.mock.fn(offline);
  const catalog = new KevCatalog({ get }, first, () => now);
  await catalog.refresh(on);
  now += KEV_MANUAL_RETRY_MS;
  await manualRefresh(catalog);
  assert.equal(get.mock.callCount(), 2);
  assert.equal((await second.readLatest(KEV_STORAGE_KEY)).retryAt, now + KEV_RETRY_MS);

  now += KEV_MANUAL_RETRY_MS - 1;
  const restarted = new KevCatalog({ get }, second, () => now);
  await manualRefresh(restarted);
  assert.equal(get.mock.callCount(), 2);
  now += 1;
  await manualRefresh(restarted);
  assert.equal(get.mock.callCount(), 3);
});

test('a failed manual retry keeps a list saved during the request', async t => {
  const [first, second] = await sharedStores(t);
  const entered = deferred();
  const holding = deferred();
  let now = checkedAt;
  const catalog = new KevCatalog({ async get() {
    if (now === checkedAt) return offline();
    entered.resolve();
    await holding.promise;
    return offline();
  } }, first, () => now);
  await catalog.refresh(on);
  now += KEV_MANUAL_RETRY_MS;
  const pending = manualRefresh(catalog);
  await entered.promise;
  const other = new KevCatalog({ get: () => reply() }, second, () => now);
  await manualRefresh(other);
  const saved = await second.readLatest(KEV_STORAGE_KEY);
  assert.equal(saved.retryAt, now + KEV_REFRESH_MS);
  holding.resolve();
  await pending;
  assert.deepEqual(await first.readLatest(KEV_STORAGE_KEY), saved);
  assert.deepEqual(catalog.current, saved.catalog);
});

test('manual retry can join a check reading the store and is used only once', async t => {
  const reading = deferred();
  const store = { ...memoryStore(), readLatest: () => reading.promise };
  const get = t.mock.fn(offline);
  let now = checkedAt + KEV_MANUAL_RETRY_MS;
  const catalog = new KevCatalog({ get }, store, () => now);
  const automatic = catalog.refresh(on);
  await Promise.resolve();
  assert.equal(manualRefresh(catalog), automatic);
  reading.resolve({ retryAt: checkedAt + KEV_RETRY_MS });
  await automatic;
  assert.equal(get.mock.callCount(), 1);
  now += KEV_MANUAL_RETRY_MS;
  await catalog.refresh(on);
  assert.equal(get.mock.callCount(), 1);
});

test('a 304 cannot renew a catalog removed during the request', async () => {
  const store = memoryStore();
  await new KevCatalog({ get: () => reply() }, store, () => checkedAt).refresh(on);
  const catalog = new KevCatalog({ async get() {
    await store.update(KEV_STORAGE_KEY, undefined);
    return unchanged;
  } }, store, () => checkedAt + KEV_REFRESH_MS);
  await catalog.refresh(on);
  assert.equal(catalog.current, undefined);
});

for (const [name, response] of [
  ['bad JSON', { ...reply(), body: '{' }],
  ['wrong count', reply({ ...fixture, count: 1861 })],
  ['too many decompressed bytes', { ...reply(), body: ' '.repeat(KEV_MAX_RESPONSE_BYTES + 1) }],
  ['too many compressed bytes', { ...reply(), wireBytes: KEV_MAX_WIRE_BYTES + 1 }],
  ['a redirect', { ...reply(), status: 302, headers: { location: 'https://other.invalid' } }],
]) {
  test(`${name} leaves the last checked date and catalog intact`, async t => {
    const store = memoryStore();
    await new KevCatalog({ get: () => reply() }, store, () => checkedAt).refresh(on);
    const get = t.mock.fn(() => response);
    const catalog = new KevCatalog({ get }, store, () => checkedAt + KEV_REFRESH_MS);
    await catalog.refresh(on);
    assert.equal(catalog.current.checkedAt, checkedAt);
    assert.equal(get.mock.callCount(), 1);
    assert.equal(store.get(KEV_STORAGE_KEY).retryAt, checkedAt + KEV_REFRESH_MS + KEV_RETRY_MS);
  });
}

test('invalid calendar dates, release times and CVE identifiers fail validation', () => {
  assert.throws(() => parseKevIndex(JSON.stringify({ ...fixture, dateReleased: '2026-02-30T00:00:00Z' })));
  assert.throws(() => parseKevIndex(JSON.stringify({ ...fixture, dateReleased: '2026-12-18' })));
  for (const invalid of [{ dateAdded: '2025-02-29' }, { cveID: 'CVE-2020-123' }]) {
    const entries = [{ ...fixture.vulnerabilities[0], ...invalid }];
    assert.throws(() => parseKevIndex(JSON.stringify({ ...fixture, count: 1, vulnerabilities: entries })));
  }
});

test('a catalog that fits the download limit can still exceed the storage limit', async () => {
  const vulnerabilities = Array.from({ length: 12_000 }, (_, index) => ({
    cveID: `CVE-2026-${10_000 + index}`, dateAdded: '2026-12-16',
  }));
  const response = reply({ ...fixture, count: vulnerabilities.length, vulnerabilities });
  assert.ok(response.body.length < KEV_MAX_RESPONSE_BYTES);
  const store = memoryStore();
  const catalog = new KevCatalog({ get: () => response }, store, () => checkedAt);
  await catalog.refresh(on);
  assert.equal(catalog.current, undefined);
  assert.equal(store.get(KEV_STORAGE_KEY).retryAt, checkedAt + KEV_RETRY_MS);
});

test('the catalog has a total deadline and one request per host', async t => {
  const deadline = new AbortController();
  const timeout = t.mock.method(AbortSignal, 'timeout', ms => {
    assert.equal(ms, KEV_TIMEOUT_MS);
    return deadline.signal;
  });
  const entered = deferred();
  const get = t.mock.fn((_url, { signal }) => new Promise((_resolve, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    entered.resolve();
  }));
  const store = memoryStore();
  const catalog = new KevCatalog({ get }, store, () => checkedAt);
  const first = catalog.refresh(on);
  assert.equal(catalog.refresh(on), first);
  await entered.promise;
  deadline.abort(new Error('timed out'));
  await first;
  assert.equal(catalog.current, undefined);
  assert.equal(get.mock.callCount(), 1);
  assert.equal(timeout.mock.callCount(), 1);
  assert.equal(store.get(KEV_STORAGE_KEY).retryAt, checkedAt + KEV_RETRY_MS);
});

test('two windows retain the newer release and its removed entry stays removed', async t => {
  const [first, second] = await sharedStores(t);
  const entered = deferred();
  const holding = deferred();
  const older = new KevCatalog({ async get() {
    entered.resolve();
    await holding.promise;
    return reply();
  } }, first, () => checkedAt);

  const vulnerabilities = fixture.vulnerabilities.slice(1);
  const removal = { ...fixture, dateReleased: '2026-12-18T19:46:51.5618Z', count: vulnerabilities.length, vulnerabilities };
  const newer = new KevCatalog({ get: () => reply(removal, '"new"') }, second, () => checkedAt);
  const pending = older.refresh(on);
  await entered.promise;
  await newer.refresh(on);
  holding.resolve();
  await pending;

  assert.equal(older.current.index.releasedAt, removal.dateReleased);
  assert.equal((await first.readLatest(KEV_STORAGE_KEY)).catalog.etag, '"new"');
  assert.equal(older.current.index.dates['CVE-2025-55182'], undefined);
});

test('two windows can finish writing simultaneously', async t => {
  const [first, second] = await sharedStores(t);
  const a = deferred();
  const b = deferred();
  const respond = deferred();
  const replyWhenReleased = (entered, fixture) => async () => {
    entered.resolve();
    await respond.promise;
    return reply(fixture);
  };
  const newest = { ...fixture, dateReleased: '2026-12-19T19:46:51.5617Z' };
  const older = new KevCatalog({ get: replyWhenReleased(a, fixture) }, first, () => checkedAt);
  const newer = new KevCatalog({ get: replyWhenReleased(b, newest) }, second, () => checkedAt);
  const all = Promise.all([older.refresh(on), newer.refresh(on)]);
  await Promise.all([a.promise, b.promise]);
  respond.resolve();
  await all;
  assert.equal((await first.readLatest(KEV_STORAGE_KEY)).catalog.index.releasedAt, newest.dateReleased);
});

test('offline checks work with a saved copy, and back off without one', async t => {
  const [first, second] = await sharedStores(t);
  const get = t.mock.fn(offline);
  const empty = new KevCatalog({ get }, second, () => checkedAt);
  await empty.refresh(on);
  assert.equal(empty.current, undefined);

  await new KevCatalog({ get: () => reply() }, first, () => checkedAt + KEV_RETRY_MS).refresh(on);
  const recent = new KevCatalog({ get }, second, () => checkedAt + KEV_RETRY_MS + 1);
  await recent.refresh(on);
  assert.equal(get.mock.callCount(), 1, 'the second window reads the recent save before requesting');

  const stale = new KevCatalog({ get }, second, () => checkedAt + KEV_RETRY_MS + KEV_REFRESH_MS);
  await stale.refresh(on);
  assert.equal(stale.current.checkedAt, checkedAt + KEV_RETRY_MS);
  assert.equal(get.mock.callCount(), 2);
});

test('sidecars in different projects read the same catalog without writing to global state', async t => {
  const cacheDirectory = await mkdtemp(path.join(tmpdir(), 'packageawy-kev-rpc-'));
  t.after(() => rm(cacheDirectory, { recursive: true, force: true }));
  const client = fakeClient();
  const first = new RpcPlatform(client, parseInitialize(init({ cacheDirectory })));
  const second = new RpcPlatform(client, parseInitialize(init({ cacheDirectory })));
  await new KevCatalog({ get: () => reply() }, first.kevStore, () => checkedAt).refresh(on);
  const get = t.mock.fn(offline);
  const replay = new KevCatalog({ get }, second.kevStore, () => checkedAt + 1);
  await replay.refresh(on);
  assert.equal(replay.current.checkedAt, checkedAt);
  assert.equal(get.mock.callCount(), 0);
  assert.deepEqual(client.requests, []);
});
