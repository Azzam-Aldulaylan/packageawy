import test from 'node:test';
import assert from 'node:assert/strict';
import { buildPackageRows } from '../out/core/pipeline.js';
import { scanResources } from '../out/core/registry/scanResources.js';

const deferred = () => {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
};
const registry = 'https://registry.npmjs.org';
const latestKey = `${registry}/clean-pkg/latest`, packumentKey = `${registry}/clean-pkg`;
const response = (version, packument = false) => ({
  status: 200, headers: { etag: version }, wireBytes: 0,
  body: JSON.stringify(packument
    ? { versions: { [version]: {} }, 'dist-tags': { latest: version } }
    : { name: 'clean-pkg', version }),
});
const options = (httpClient, etagStore, signal, escalate = false) => ({
  root: '/scan-cache', registry, httpClient, etagStore, signal, publicAdvisoryCheck: false,
  manifestText: JSON.stringify({ name: 'app', dependencies: { 'clean-pkg': escalate ? '<1.0.0' : '^1.0.0' } }),
  lockfileText: JSON.stringify({ lockfileVersion: 3, packages: {
    '': { dependencies: { 'clean-pkg': '^1.0.0' } },
    'node_modules/clean-pkg': { version: '1.0.0' },
  } }),
});

for (const phase of ['latest', 'packument', 'corrupt 304', 'recovery']) {
  test(`cancelled scan cannot overwrite or delete newer shared cache after late ${phase}`, { timeout: 60_000 }, async () => {
    const entries = new Map(), mutations = [], entered = deferred(), release = deferred();
    const store = {
      get: key => entries.get(key),
      set(key, value) { mutations.push(['set', key, value]); entries.set(key, value); },
      delete(key) { mutations.push(['delete', key]); entries.delete(key); },
    };
    if (phase === 'corrupt 304' || phase === 'recovery') {
      entries.set(latestKey, { etag: 'corrupt', body: '{' });
    }
    const abort = new AbortController();
    let requestsA = 0, lateConsumption = 0;
    const clientA = {
      async get(url) {
        requestsA++;
        if (phase === 'packument' && url === latestKey) return response('1.0.1');
        if (phase === 'recovery' && requestsA === 1) return { status: 304, headers: {}, body: '', wireBytes: 0 };
        entered.resolve();
        await release.promise; // Deliberately ignore abort, like the reported transport.
        const late = phase === 'corrupt 304'
          ? { status: 304, headers: {}, body: '', wireBytes: 0 }
          : response('1.0.1', url === packumentKey);
        return new Proxy(late, { get(target, key) {
          if (key !== 'then') lateConsumption++; // Promise resolution probes thenables itself.
          return Reflect.get(target, key);
        } });
      },
      post() { throw new Error('advisories are off'); },
    };
    // Keep the underlying pipeline promise so the final assertion waits for
    // all abandoned continuations, even when the dashboard stops waiting early.
    const scanA = buildPackageRows(options(clientA, store, abort.signal, phase === 'packument'))
      .then(value => ({ value }), error => ({ error }));
    await entered.promise;
    abort.abort();
    const clientB = {
      async get(url) { return response('1.0.2', url === packumentKey); },
      post() { throw new Error('advisories are off'); },
    };
    const scanB = await buildPackageRows(options(clientB, store, new AbortController().signal, phase === 'packument'));
    assert.equal(scanB.rows[0].latest, '1.0.2');
    assert.equal(JSON.parse(store.get(latestKey).body).version, '1.0.2');
    if (phase === 'packument') assert.equal(JSON.parse(store.get(packumentKey).body)['dist-tags'].latest, '1.0.2');
    const afterB = [...entries], mutationsAfterB = mutations.slice();
    release.resolve();
    assert.equal((await scanA).error?.code, 'CANCELLED');
    assert.deepEqual([...entries], afterB, 'late A must preserve every shared cache entry from B');
    assert.deepEqual(mutations, mutationsAfterB, 'no late A cache write or delete is visible');
    assert.equal(lateConsumption, 0, 'aborted HTTP completions are rejected before consumers inspect them');
    assert.equal(requestsA, phase === 'packument' || phase === 'recovery' ? 2 : 1, 'late A starts no recovery or escalation');
  });
}

test('scan cache ownership fences every key and mutation even after HTTP has settled', async () => {
  const entries = new Map(), mutations = [], abort = new AbortController();
  const shared = {
    get: key => entries.get(key),
    set(key, value) { mutations.push(['set', key]); entries.set(key, value); },
    delete(key) { mutations.push(['delete', key]); entries.delete(key); },
  };
  const client = { async get() { return response('1.0.2'); }, post() { throw new Error('unused'); } };
  const resources = scanResources(client, shared, abort.signal), owned = resources.etagStore;
  await resources.httpClient.get(latestKey);
  const keys = [latestKey, packumentKey, `${registry}/-/package/clean-pkg/dist-tags`,
    `${registry}/clean-pkg/1.0.2`, 'https://api.github.com/advisories/GHSA-abcd-abcd-abcd'];
  const value = { etag: '1.0.2', body: '{}' };
  for (const key of keys) { owned.set(key, value); assert.equal(owned.get(key), value); }
  owned.delete(keys[0]); owned.set(keys[0], value);
  const before = mutations.slice();
  abort.abort();
  for (const key of keys) {
    assert.throws(() => owned.set(key, { etag: 'late', body: '{}' }), { code: 'CANCELLED' });
    assert.throws(() => owned.delete(key), { code: 'CANCELLED' });
    assert.throws(() => owned.get(key), { code: 'CANCELLED' });
    assert.equal(shared.get(key), value);
  }
  assert.deepEqual(mutations, before);
});

for (const method of ['get', 'post']) {
  for (const rejects of [false, true]) {
    test(`scan HTTP ${method} rejects late ${rejects ? 'failure' : 'success'} using its own signal`, { timeout: 60_000 }, async () => {
      const release = deferred(), abort = new AbortController(), unrelated = new AbortController();
      let calls = 0;
      const transport = async () => { calls++; await release.promise; if (rejects) throw new Error('late network failure'); return response('1.0.1'); };
      const { httpClient } = scanResources({ get: transport, post: transport }, {}, abort.signal);
      // Request options cannot replace the owning scan's cancellation signal.
      const request = () => method === 'get'
        ? httpClient.get(latestKey, { signal: unrelated.signal })
        : httpClient.post(registry, '{}');
      const pending = assert.rejects(request(), { code: 'CANCELLED' });
      abort.abort(); release.resolve(); await pending;
      assert.equal(unrelated.signal.aborted, false);
      await assert.rejects(request(), { code: 'CANCELLED' });
      assert.equal(calls, 1, 'aborted scans cannot dispatch more HTTP');
    });
  }
}
