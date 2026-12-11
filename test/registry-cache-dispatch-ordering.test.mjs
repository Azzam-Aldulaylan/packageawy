import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import { fetchLatest } from '../out/core/registry/versions.js';
import { limitMetadataRequests } from '../out/core/registry/requestLimiter.js';
import { scanResources } from '../out/core/registry/scanResources.js';

const deferred = () => {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
};
const registry = 'https://registry.npmjs.org', key = `${registry}/pkg/latest`;
const response = version => ({
  status: 200, headers: { etag: version }, body: JSON.stringify({ version }), wireBytes: 2,
});
const notModified = { status: 304, headers: {}, body: '', wireBytes: 1 };
const storeFor = () => {
  const entries = new Map();
  return { get: key => entries.get(key), set: (key, value) => entries.set(key, value), delete: key => entries.delete(key) };
};
const load = (client, store) => fetchLatest(client, store, registry, 'pkg');
const limited = get => limitMetadataRequests({ get, post() { throw new Error('unexpected POST'); } }, 1);

for (const status of [200, 304]) {
  test(`real limiter: queued A(${status}) dispatched after B completes fences X`, { timeout: 5000 }, async () => {
    const store = storeFor(), unblock = deferred(), enteredX = deferred(), finishX = deferred();
    store.set(key, { etag: '1.0.2', body: response('1.0.2').body });
    const calls = [];
    const a = limited(async (url, options) => {
      calls.push({ url, options });
      if (url === 'hold') { await unblock.promise; return response('unused'); }
      return status === 304 ? notModified : response('1.0.3');
    });
    const held = a.get('hold');
    const scoped = scanResources(a, store, new AbortController().signal);
    const queuedA = load(scoped.httpClient, scoped.etagStore);
    assert.deepEqual(calls.map(call => call.url), ['hold'], 'A entered the real limiter queue');
    await load(limited(async () => status === 304 ? notModified : response('1.0.2')), store);
    const x = load(limited(async () => {
      enteredX.resolve(); await finishX.promise; return response('1.0.1');
    }), store);
    await enteredX.promise;
    unblock.resolve();
    await held;
    const expected = status === 304 ? '1.0.2' : '1.0.3';
    assert.equal((await queuedA).version, expected);
    assert.equal(store.get(key).etag, expected);
    finishX.resolve();
    await x;
    assert.equal(store.get(key).etag, expected, 'A is newer than X by transport dispatch');
    assert.deepEqual(calls[1].options.headers, { accept: 'application/json', 'if-none-match': '1.0.2' });
  });
}

test('real limiter: A(304), X(200), B(304) complete A, B, X and retain B validation', { timeout: 5000 }, async () => {
  const store = storeFor();
  store.set(key, { etag: '1.0.2', body: response('1.0.2').body });
  const entry = store.get(key);
  const starts = [deferred(), deferred(), deferred()], finishes = [deferred(), deferred(), deferred()];
  const requests = [];
  for (let i = 0; i < 3; i++) {
    requests.push(load(limited(async () => {
      starts[i].resolve(); await finishes[i].promise;
      return i === 1 ? response('1.0.1') : notModified;
    }), store));
    await starts[i].promise;
  }
  finishes[0].resolve(); await requests[0];
  finishes[2].resolve(); await requests[2];
  assert.equal(store.get(key), entry, '304 retains the cached object');
  finishes[1].resolve();
  assert.equal((await requests[1]).version, '1.0.1', 'X retains its own response');
  assert.equal(store.get(key), entry, 'B advances the stamp even after A refreshed it');
  assert.equal(store.get(key).etag, '1.0.2');
});

test('real limiter: queued unconditional recovery dispatched after B wins', { timeout: 5000 }, async () => {
  const store = storeFor(), initial = deferred(), unblock = deferred(), holdEntered = deferred();
  store.set(key, { etag: 'corrupt', body: '{' });
  const calls = [];
  const a = limited(async (url, options) => {
    calls.push({ url, options });
    if (url === 'hold') { holdEntered.resolve(); await unblock.promise; return response('unused'); }
    if (calls.length === 1) { await initial.promise; return notModified; }
    return response('1.0.3');
  });
  const recovering = load(a, store);
  const held = a.get('hold');
  initial.resolve();
  await holdEntered.promise;
  await setImmediate();
  assert.deepEqual(calls.map(call => call.url), [key, 'hold'], 'recovery waits in the limiter');
  await load(limited(async () => response('1.0.2')), store);
  unblock.resolve();
  await held;
  assert.equal((await recovering).version, '1.0.3');
  assert.equal(store.get(key).etag, '1.0.3');
  assert.deepEqual(calls[2].options.headers, { accept: 'application/json' });
});

test('dispatch hooks survive instrumentation, scan fencing and nested limiter queues', { timeout: 5000 }, async () => {
  const { getAtDispatch } = await import('../out/core/registry/http.js');
  const { instrumentHttpClient } = await import('../out/core/pipelineInstrumentation.js');
  const unblock = deferred(), events = [];
  const transport = limited(async url => {
    events.push(`transport:${url}`);
    if (url === 'hold') await unblock.promise;
    return response('1.0.2');
  });
  const held = transport.get('hold');
  const scoped = scanResources(transport, storeFor(), new AbortController().signal);
  const instrumented = instrumentHttpClient(scoped.httpClient, { enabled: true, increment() {} });
  const outer = limitMetadataRequests(instrumented, 1);
  const pending = getAtDispatch(outer, 'queued', undefined, () => events.push('stamp'));
  assert.deepEqual(events, ['transport:hold']);
  unblock.resolve();
  await Promise.all([held, pending]);
  assert.deepEqual(events, ['transport:hold', 'stamp', 'transport:queued']);
});

test('cancelled queued hooks never run and a throwing hook releases its slot', { timeout: 5000 }, async () => {
  const { getAtDispatch } = await import('../out/core/registry/http.js');
  const unblock = deferred(), events = [], abort = new AbortController();
  const transport = limited(async url => {
    events.push(url);
    if (url === 'hold') await unblock.promise;
    return response('1.0.2');
  });
  const held = transport.get('hold');
  const cancelled = getAtDispatch(transport, 'cancelled', { signal: abort.signal }, () => events.push('cancelled stamp'));
  const rejected = assert.rejects(cancelled, { code: 'CANCELLED' });
  abort.abort();
  await rejected;
  const throwing = getAtDispatch(transport, 'throwing', undefined, () => { throw new Error('hook failed'); });
  const failed = assert.rejects(throwing, /hook failed/);
  const next = transport.get('next');
  unblock.resolve();
  await Promise.all([held, failed, next]);
  assert.deepEqual(events, ['hold', 'next']);
});

test('queued GitHub page receives its stamp after a newer caller completes', { timeout: 5000 }, async () => {
  const { enrichAdvisoriesWithGitHubIdentifiers } = await import('../out/core/advisories/githubIdentifiers.js');
  const store = storeFor(), unblock = deferred(), calls = [];
  const ghsa = 'GHSA-AAAA-BBBB-CCCC', key = `https://api.github.com/advisories/${ghsa}`;
  const input = new Map([['pkg', [{
    id: 1, severity: 'high', title: 'test', url: `https://github.com/advisories/${ghsa}`, vulnerableVersions: '*',
  }]]]);
  const page = cve => ({ ...response('unused'), body: JSON.stringify([{ ghsa_id: ghsa, cve_id: cve }]) });
  const a = limited(async url => {
    calls.push(url);
    if (url === 'hold') { await unblock.promise; return response('unused'); }
    return page('CVE-2026-3333');
  });
  const held = a.get('hold');
  const pending = enrichAdvisoriesWithGitHubIdentifiers(a, store, input);
  assert.deepEqual(calls, ['hold']);
  await enrichAdvisoriesWithGitHubIdentifiers(limited(async () => page('CVE-2026-2222')), store, input);
  unblock.resolve();
  await Promise.all([held, pending]);
  assert.equal(JSON.parse(store.get(key).body).cve_id, 'CVE-2026-3333');
});
