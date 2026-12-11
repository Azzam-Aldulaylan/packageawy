import test from 'node:test';
import assert from 'node:assert/strict';
import { PerformanceSession } from '../out/core/performance/measurement.js';
import { buildPackageRows } from '../out/core/pipeline.js';
import { scanResources } from '../out/core/registry/scanResources.js';
import { ABBREVIATED_ACCEPT, fetchLatest, fetchPackument, fetchDistTags, fetchPackageVersionMetadata } from '../out/core/registry/versions.js';
import { enrichAdvisoriesWithGitHubIdentifiers } from '../out/core/advisories/githubIdentifiers.js';
import { RegistryPackageMetadataProvider } from '../out/core/compatibility/registryMetadataProvider.js';

const deferred = () => {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
};
const registry = 'https://registry.npmjs.org';
const latestKey = `${registry}/clean-pkg/latest`, packumentKey = `${registry}/clean-pkg`;
const notModified = { status: 304, headers: {}, body: '', wireBytes: 1 };
const response = (version, packument = false) => ({
  status: 200, headers: { etag: version }, wireBytes: 2,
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
function sharedStore() {
  const entries = new Map(), mutations = [];
  return {
    entries, mutations,
    get: key => entries.get(key),
    set(key, value) { mutations.push(['set', key, value]); entries.set(key, value); },
    delete(key) { mutations.push(['delete', key]); entries.delete(key); },
  };
}
function client(get) {
  const calls = [];
  return {
    calls,
    async get(url, options) { calls.push({ url, ...options }); return get(url, calls.length); },
    post() { throw new Error('advisories are off'); },
  };
}

for (const withSignal of [true, false]) {
  for (const phase of ['latest', 'packument', 'corrupt 304', 'recovery']) {
    test(`live scan A cannot undo B's cache after late ${phase}, signal=${withSignal}`, { timeout: 60_000 }, async () => {
      const store = sharedStore(), entered = deferred(), release = deferred();
      const recoveryEntered = deferred(), releaseRecovery = deferred();
      const signalA = withSignal ? new AbortController().signal : undefined;
      const signalB = withSignal ? new AbortController().signal : undefined;
      if (phase === 'corrupt 304' || phase === 'recovery') {
        store.entries.set(latestKey, { etag: 'corrupt', body: '{' });
      }
      const clientA = client(async (url, count) => {
        if (phase === 'packument' && url === latestKey) return response('1.0.1');
        if (phase === 'recovery' && count === 1) return notModified;
        if (phase === 'corrupt 304' && count === 2) {
          recoveryEntered.resolve();
          await releaseRecovery.promise;
          return response('1.0.1');
        }
        entered.resolve();
        await release.promise;
        return phase === 'corrupt 304' ? notModified : response('1.0.1', url === packumentKey);
      });
      const scanA = buildPackageRows(options(clientA, store, signalA, phase === 'packument'));
      await entered.promise;
      const clientB = client(async url => response('1.0.2', url === packumentKey));
      const scanB = await buildPackageRows(options(clientB, store, signalB, phase === 'packument'));
      assert.equal(scanB.rows[0].latest, '1.0.2');
      assert.equal(JSON.parse(store.get(latestKey).body).version, '1.0.2');
      if (phase === 'packument') assert.equal(JSON.parse(store.get(packumentKey).body)['dist-tags'].latest, '1.0.2');
      const afterB = [...store.entries], mutationsAfterB = store.mutations.slice();
      release.resolve();
      let duringRecovery;
      if (phase === 'corrupt 304') {
        await recoveryEntered.promise;
        duringRecovery = [...store.entries];
        releaseRecovery.resolve();
      }
      assert.equal((await scanA).rows[0].latest, '1.0.1', 'losing cache writes do not change A results');
      if (duringRecovery) assert.deepEqual(duringRecovery, afterB, 'late corrupt 304 must not delete B');
      if (phase === 'corrupt 304') {
        assert.equal(store.get(latestKey).etag, '1.0.1', 'recovery dispatched after B is now the freshest request');
        assert.equal(store.mutations.length, mutationsAfterB.length + 1, 'only recovery writes; corrupt delete loses');
      } else {
        assert.deepEqual([...store.entries], afterB, 'late A must preserve B entries');
        assert.deepEqual(store.mutations, mutationsAfterB, 'losing writes never reach the shared store');
      }
      assert.equal(signalA?.aborted, withSignal ? false : undefined);
      assert.equal(signalB?.aborted, withSignal ? false : undefined);
      assert.equal(clientA.calls.length, phase === 'latest' ? 1 : 2);
      assert.equal(clientB.calls.length, phase === 'packument' ? 2 : 1);
      const accept = phase === 'packument' ? ABBREVIATED_ACCEPT : 'application/json';
      assert.deepEqual(clientA.calls.at(-1).headers, { accept }, 'recovery remains unconditional');
      if (phase === 'corrupt 304' || phase === 'recovery') {
        assert.deepEqual(clientA.calls[0].headers, { accept, 'if-none-match': 'corrupt' });
      }
      assert.ok(clientA.calls.every(call => call.signal === signalA));
      assert.ok(clientB.calls.every(call => call.signal === signalB));
    });
  }
}

for (const escalate of [false, true]) {
  test(`overlapping scans completing in order keep their results and ETags, packument=${escalate}`, { timeout: 60_000 }, async () => {
    const store = sharedStore(), enteredA = deferred(), enteredB = deferred();
    const releaseA = deferred(), releaseB = deferred();
    // Hold the last request in each scan so both scans are alive before A writes.
    const transport = (version, entered, release) => client(async url => {
      if (!escalate || url === packumentKey) { entered.resolve(); await release.promise; }
      return response(version, url === packumentKey);
    });
    const clientA = transport('1.0.1', enteredA, releaseA);
    const scanA = buildPackageRows(options(clientA, store, undefined, escalate));
    await enteredA.promise;
    const clientB = transport('1.0.2', enteredB, releaseB);
    const scanB = buildPackageRows(options(clientB, store, undefined, escalate));
    await enteredB.promise;
    releaseA.resolve();
    assert.equal((await scanA).rows[0].latest, '1.0.1');
    const key = escalate ? packumentKey : latestKey;
    assert.equal(store.get(key).etag, '1.0.1', 'a newer pending scan does not block A');
    releaseB.resolve();
    assert.equal((await scanB).rows[0].latest, '1.0.2');
    assert.equal(store.get(key).etag, '1.0.2');
    const revalidation = client(async () => notModified);
    const scanC = await buildPackageRows(options(revalidation, store, undefined, escalate));
    assert.equal(scanC.rows[0].latest, '1.0.2');
    assert.ok(revalidation.calls.every(call => call.headers['if-none-match'] === '1.0.2'));
  });
}

test('ordering is per key and shared store, not a global request lock', async () => {
  const shared = sharedStore(), separate = sharedStore(), entered = deferred(), release = deferred();
  const pending = fetchLatest(client(async () => {
    entered.resolve(); await release.promise; return response('1.0.1');
  }), shared, registry, 'clean-pkg');
  await entered.promise;
  await fetchLatest(client(async () => response('1.0.2')), separate, registry, 'clean-pkg');
  await fetchPackument(client(async () => response('1.0.3', true)), shared, registry, 'clean-pkg');
  release.resolve(); await pending;
  assert.equal(shared.get(latestKey).etag, '1.0.1');
  assert.equal(shared.get(packumentKey).etag, '1.0.3');
  assert.equal(separate.get(latestKey).etag, '1.0.2');
});

test('an aborted newer scan cannot mutate the cache or fence an older live writer', () => {
  const shared = sharedStore(), unused = client(() => {}), abort = new AbortController();
  const older = scanResources(unused, shared).etagStore;
  const newer = scanResources(unused, shared, abort.signal).etagStore;
  const value = { etag: 'live', body: '{}' };
  abort.abort();
  assert.throws(() => newer.set(latestKey, value), { code: 'CANCELLED' });
  assert.throws(() => newer.delete(latestKey), { code: 'CANCELLED' });
  older.set(latestKey, value);
  assert.equal(shared.get(latestKey), value);
  assert.equal(shared.mutations.length, 1);
});

// C started first; A captured no cache; B validates C before A returns.
test('a healthy 304 after C writes is a barrier against late A', async () => {
  const store = sharedStore(), enteredC = deferred(), enteredA = deferred();
  const releaseC = deferred(), releaseA = deferred();
  const start = (version, entered, release) => buildPackageRows(options(client(async () => {
    entered.resolve(); await release.promise; return response(version);
  }), store));
  const scanC = start('1.0.2', enteredC, releaseC);
  await enteredC.promise;
  const scanA = start('1.0.1', enteredA, releaseA);
  await enteredA.promise;
  releaseC.resolve(); await scanC;
  const cached = store.get(latestKey), before = store.mutations.slice();
  const validator = client(async () => notModified);
  await buildPackageRows(options(validator, store));
  assert.equal(store.get(latestKey), cached, '304 retains the body object and eviction age');
  assert.deepEqual(store.mutations, before, '304 never rewrites persisted body or TTL');
  assert.equal(validator.calls[0].headers['if-none-match'], '1.0.2');
  releaseA.resolve();
  assert.equal((await scanA).rows[0].latest, '1.0.1');
  assert.equal(store.get(latestKey).etag, '1.0.2');
});

for (const status of [200, 304]) {
  test(`deferred A invocation after B completes: ${status} wins and fences an intermediate request`, async () => {
    const store = sharedStore(), queue = deferred(), entered = deferred(), release = deferred();
    // A's scan scope exists first; invocation is deferred (real queue coverage lives in registry-cache-dispatch-ordering).
    const a = scanResources(client(async () => status === 304 ? notModified : response('1.0.3')), store);
    const queuedA = (async () => {
      await queue.promise;
      return fetchLatest(a.httpClient, a.etagStore, registry, 'clean-pkg');
    })();
    const b = scanResources(client(async () => response('1.0.2')), store);
    await fetchLatest(b.httpClient, b.etagStore, registry, 'clean-pkg');
    const intermediate = scanResources(client(async () => {
      entered.resolve(); await release.promise; return response('1.0.1');
    }), store);
    const late = fetchLatest(intermediate.httpClient, intermediate.etagStore, registry, 'clean-pkg');
    await entered.promise;
    queue.resolve();
    const expected = status === 304 ? '1.0.2' : '1.0.3';
    assert.equal((await queuedA).version, expected);
    assert.equal(store.get(latestKey).etag, expected, 'dispatch order overrides scan creation order');
    release.resolve(); await late;
    assert.equal(store.get(latestKey).etag, expected, 'A establishes a barrier even for a healthy 304');
  });
}

const endpoints = [
  { label: 'latest', key: latestKey, load: (c, s) => fetchLatest(c, s, registry, 'clean-pkg'), doc: v => response(v) },
  { label: 'raw packument (upgrade coordinator)', key: packumentKey,
    load: (c, s) => fetchPackument(c, s, registry, 'clean-pkg'), doc: v => response(v, true) },
  { label: 'dist-tags', key: `${registry}/-/package/clean-pkg/dist-tags`,
    load: (c, s) => fetchDistTags(c, s, registry, 'clean-pkg'),
    doc: v => ({ ...response(v), body: JSON.stringify({ latest: v }) }) },
  { label: 'metadata provider', key: `${registry}/clean-pkg/1.0.0`,
    load: (c, s) => new RegistryPackageMetadataProvider(c, s, { url: registry, scoped: {}, source: 'default' })
      .getPackageVersionMetadata('clean-pkg', '1.0.0'),
    doc: v => ({ ...response(v), body: JSON.stringify({ name: 'clean-pkg', version: '1.0.0', description: v }) }) },
];
for (const endpoint of endpoints) {
  for (const rawFirst of [true, false]) {
    test(`${endpoint.label}: late ${rawFirst ? 'raw' : 'scan'} consumer cannot overwrite the other consumer`, async () => {
      const store = sharedStore(), entered = deferred(), release = deferred();
      const load = (c, raw) => {
        const r = raw ? { httpClient: c, etagStore: store } : scanResources(c, store);
        return endpoint.load(r.httpClient, r.etagStore);
      };
      const late = load(client(async () => {
        entered.resolve(); await release.promise; return endpoint.doc('1.0.1');
      }), rawFirst);
      await entered.promise;
      await load(client(async () => endpoint.doc('1.0.2')), !rawFirst);
      const fresh = store.get(endpoint.key);
      release.resolve(); await late;
      assert.equal(store.get(endpoint.key), fresh);
      assert.equal(fresh.etag, '1.0.2');
    });
  }
}

test('stale 304 validates its own snapshot without stamping a replaced body', async () => {
  const store = sharedStore(), entered = deferred(), release = deferred(), pending = deferred(), finish = deferred();
  await fetchLatest(client(async () => response('1.0.0')), store, registry, 'clean-pkg');
  const stale304 = fetchLatest(client(async () => {
    entered.resolve(); await release.promise; return notModified;
  }), store, registry, 'clean-pkg');
  await entered.promise;
  const middle = fetchLatest(client(async () => {
    pending.resolve(); await finish.promise; return response('1.0.1');
  }), store, registry, 'clean-pkg');
  await pending.promise;
  await fetchLatest(client(async () => response('1.0.2')), store, registry, 'clean-pkg');
  release.resolve(); assert.equal((await stale304).version, '1.0.0');
  finish.resolve(); await middle;
  assert.equal(store.get(latestKey).etag, '1.0.2');
});

test('corrupt recovery and subsequent retry each use their actual dispatch order', async () => {
  const store = sharedStore(), entered = deferred(), release = deferred();
  store.set(latestKey, { etag: 'bad', body: '{' });
  const recovering = client(async (_url, count) => {
    if (count === 1) return notModified;
    entered.resolve(); await release.promise; return response('1.0.1');
  });
  const late = fetchLatest(recovering, store, registry, 'clean-pkg');
  await entered.promise;
  await fetchLatest(client(async () => response('1.0.2')), store, registry, 'clean-pkg');
  release.resolve(); await late;
  assert.equal(store.get(latestKey).etag, '1.0.2', 'earlier recovery cannot overwrite later HTTP');
  const retry = client(async (_url, count) => {
    if (count === 1) throw new Error('transient');
    return response('1.0.3');
  });
  await assert.rejects(fetchLatest(retry, store, registry, 'clean-pkg'), /transient/);
  await fetchLatest(retry, store, registry, 'clean-pkg');
  assert.equal(store.get(latestKey).etag, '1.0.3');
  assert.deepEqual(recovering.calls.map(c => c.headers), [
    { accept: 'application/json', 'if-none-match': 'bad' }, { accept: 'application/json' },
  ]);
});

// Deletion is a compare-and-delete, including stamp changes on the same object.
test('late corrupt 304 cannot delete an entry whose stamp changed on revalidation', async () => {
  const store = sharedStore(), entered = deferred(), release = deferred();
  await fetchLatest(client(async () => response('1.0.2')), store, registry, 'clean-pkg');
  const entry = store.get(latestKey), healthyBody = entry.body;
  const late = fetchLatest(client(async (_url, count) => {
    if (count === 2) throw new Error('recovery fails');
    entered.resolve(); await release.promise; return notModified;
  }), store, registry, 'clean-pkg');
  await entered.promise;
  await fetchLatest(client(async () => notModified), store, registry, 'clean-pkg');
  // Simulate legacy corruption on the same entry; reference identity alone is insufficient.
  entry.body = '{';
  release.resolve(); await assert.rejects(late, /recovery fails/);
  assert.equal(store.get(latestKey), entry, 'newer validation owns this same object');
  entry.body = healthyBody;
});


for (const nextPageAfterB of [true, false]) {
  test(`GitHub batch cache retains each page's dispatch order, later page after B=${nextPageAfterB}`, async () => {
    const ghsa1 = 'GHSA-AAAA-BBBB-CCCC', ghsa2 = 'GHSA-DDDD-EEEE-FFFF';
    const key = ghsa => `https://api.github.com/advisories/${ghsa}`;
    const input = new Map([['clean-pkg', [ghsa1, ghsa2].map(ghsa => ({
      id: 1, severity: 'high', title: 'test', url: `https://github.com/advisories/${ghsa}`, vulnerableVersions: '*',
    }))]]);
    const doc = (ghsa, cve) => ({ ghsa_id: ghsa, cve_id: cve });
    const batch = (records, headers = {}) => ({ status: 200, headers, body: JSON.stringify(records), wireBytes: 1 });
    const store = sharedStore(), entered = deferred(), release = deferred();
    const a = client(async (_url, count) => {
      if (count === (nextPageAfterB ? 1 : 2)) { entered.resolve(); await release.promise; }
      return count === 1
        ? batch([doc(ghsa1, 'CVE-2026-1111')], {
          link: '<https://api.github.com/advisories?after=cursor>; rel="next"',
        })
        : batch([doc(ghsa2, 'CVE-2026-3333')]);
    });
    const pending = enrichAdvisoriesWithGitHubIdentifiers(a, store, input);
    await entered.promise;
    const b = client(async () => batch([doc(ghsa1, 'CVE-2026-2222'), doc(ghsa2, 'CVE-2026-2222')]));
    await enrichAdvisoriesWithGitHubIdentifiers(b, store, input);
    const timestamp = JSON.parse(store.get(key(ghsa1)).body).cached_at;
    release.resolve();
    const result = await pending;
    assert.equal(result.get('clean-pkg')[0].identifiers[0].value, 'CVE-2026-1111', 'A retains its own result');
    assert.equal(JSON.parse(store.get(key(ghsa1)).body).cve_id, 'CVE-2026-2222', 'older page cannot overwrite B');
    assert.equal(JSON.parse(store.get(key(ghsa1)).body).cached_at, timestamp, 'losing page cannot extend TTL');
    assert.equal(JSON.parse(store.get(key(ghsa2)).body).cve_id, nextPageAfterB ? 'CVE-2026-3333' : 'CVE-2026-2222');
    assert.equal(a.calls.length, 2);
    assert.equal(b.calls.length, 1);
  });
}

for (const kind of ['cold 200', 'warm 200', 'healthy 304', 'corrupt 304']) {
  test(`ordering probes do not count as ETag cache hits: ${kind}`, async () => {
    const store = sharedStore();
    if (kind !== 'cold 200') store.set(latestKey, {
      etag: '1.0.2', body: kind === 'corrupt 304' ? '{' : response('1.0.2').body,
    });
    const performance = new PerformanceSession('cache hits', { enabled: true, output() {} });
    const http = client(async (_url, count) =>
      kind.includes('304') && count === 1 ? notModified : response('1.0.3'));
    const result = await buildPackageRows({
      ...options(http, store, new AbortController().signal), performance,
    });
    assert.equal(result.rows[0].latest, kind === 'healthy 304' ? '1.0.2' : '1.0.3');
    const report = performance.finish();
    assert.equal(report.metadata['ETag cache hits'] ?? 0, kind === 'cold 200' ? 0 : 1);
    assert.equal(http.calls.length, kind === 'corrupt 304' ? 2 : 1);
  });
}
