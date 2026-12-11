import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

// Instrument map allocation in an isolated process: this catches the old hidden
// per-store key map as well as checking the new stamps on the live entries.
// No GC timing, heap thresholds, production diagnostics, or synchronous fs.
test('10,000 deleted/evicted keys retain no ordering metadata beyond live entries', async () => {
  const script = `
    import assert from 'node:assert/strict';
    const { fetchLatest } = await import('./out/core/registry/versions.js');
    const { scanResources } = await import('./out/core/registry/scanResources.js');
    const entries = new Map(), orderingMaps = [];
    const OriginalMap = globalThis.Map;
    globalThis.Map = class extends OriginalMap {
      constructor(...args) { super(...args); orderingMaps.push(this); }
    };
    const shared = {
      get: key => entries.get(key),
      set(key, value) {
        entries.set(key, value);
        if (entries.size > 32) entries.delete(entries.keys().next().value);
      },
      delete: key => entries.delete(key),
    };
    const http = { async get() {
      return { status: 200, headers: { etag: 'fresh' }, body: '{"version":"1.0.2"}', wireBytes: 1 };
    } };
    const check = () => {
      const sideRecords = orderingMaps.reduce((sum, map) => sum + map.size, 0);
      const stamps = [...entries.values()].reduce((sum, value) => sum + Object.getOwnPropertySymbols(value).length, 0);
      assert.equal(sideRecords, 0, 'no per-key ordering side maps survive churn');
      assert.equal(stamps, entries.size, 'exactly one stamp per live entry');
    };
    for (let i = 0; i < 10000; i++) {
      const scoped = scanResources(http, shared);
      await fetchLatest(scoped.httpClient, scoped.etagStore, 'https://registry.example', 'pkg-' + i);
      if (i % 2 === 0) shared.delete('https://registry.example/pkg-' + i + '/latest');
      if (i % 1000 === 999) check();
    }
    for (const key of entries.keys()) shared.delete(key);
    check();
  `;
  const { stderr } = await promisify(execFile)(process.execPath, ['--input-type=module', '-e', script], {
    cwd: new URL('..', import.meta.url), timeout: 60_000,
  });
  assert.equal(stderr, '');
});
