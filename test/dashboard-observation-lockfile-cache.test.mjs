import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { readFile, rename, symlink, writeFile } from 'node:fs/promises';
import { observedWatchPlan } from '../out/host/observedWatchPlan.js';
import { planExactFileWatches } from '../out/host/exactFileWatchPlan.js';
import { panel, lockfile } from './helpers/dashboard-startup.mjs';
import { fakeClock } from './helpers/exact-watch-swap-fixtures.mjs';

for (const spelling of ['symlink target with unrelated name', 'PACKAGE-LOCK.JSON']) {
  test(`accepted ${spelling} evicts shared lockfile caches immediately and before reload`, async t => {
    const s = await panel(t, { early: false, clock: fakeClock(), watchPlan: observedWatchPlan });
    const lexical = path.join(s.root, 'a/package-lock.json');
    const target = path.join(s.root, 'a', spelling === 'PACKAGE-LOCK.JSON' ? spelling : 'shared-lock-content');
    let content = target;
    await rename(lexical, target);
    if (spelling !== 'PACKAGE-LOCK.JSON') await symlink(target, lexical);
    else {
      try {
        assert.equal(await readFile(lexical, 'utf8'), lockfile);
        t.diagnostic('verified native case-insensitive lockfile reads');
      }
      catch (error) {
        if (error.code !== 'ENOENT') throw error;
        // Keep this regression active on sensitive CI hosts by injecting the volume policy.
        await rename(target, lexical); content = lexical;
        s.current.observation.swapper.options.plan = (inputs, scope) =>
          planExactFileWatches(inputs, { ...scope, casePolicy: () => 'insensitive' });
        t.diagnostic('injected case-insensitive volume policy on a sensitive host');
      }
    }
    s.gate.resolve(); await s.ready();
    s.current.requestAutomaticUsageRefresh = () => {};
    const selected = s.current.selectedLockfilePath;
    const cache = s.current.projectCacheStore;
    cache.set('unopened-sibling', { ...cache.get(s.current.controller.options.cacheKey), lockfilePath: selected });
    const evictions = [], kinds = [];
    const evict = cache.deleteByLockfilePath.bind(cache);
    cache.deleteByLockfilePath = file => { evictions.push(file); evict(file); };
    const accept = s.current.observation.options.accepted;
    s.current.observation.options.accepted = (...args) => { kinds.push(args[1]); accept(...args); };
    await writeFile(content, lockfile.replaceAll('1.0.0', '1.0.1'));
    for (const watch of s.watchers.filter(w => !w.disposed && w.request)) watch.listener(target);
    assert.deepEqual(kinds, ['lockfile']);
    assert.deepEqual(evictions, [selected], 'accepted event evicts synchronously');
    assert.equal(cache.get('unopened-sibling'), undefined);
    // Reinsert between the two eviction sites to prove reload uses the same classification.
    cache.set('unopened-sibling', { lockfilePath: selected });
    await s.current.fileChangeCoordinator.flush();
    assert.deepEqual(evictions, [selected, selected]);
    assert.equal(cache.get('unopened-sibling'), undefined);
    assert.equal(s.snapshots().at(-1).data.rows[0].current, '1.0.1');
  });
}

test('an accepted exact event without recorded input provenance conservatively evicts both sites', async t => {
  const s = await panel(t, { early: false, clock: fakeClock(), watchPlan: async (...args) => {
    const { inputIdentities: _inputs, ...plan } = await observedWatchPlan(...args);
    return plan;
  } });
  s.gate.resolve(); await s.ready();
  s.current.requestAutomaticUsageRefresh = () => {};
  const evictions = [], kinds = [], cache = s.current.projectCacheStore;
  const evict = cache.deleteByLockfilePath.bind(cache);
  cache.deleteByLockfilePath = file => { evictions.push(file); evict(file); };
  const accept = s.current.observation.options.accepted;
  s.current.observation.options.accepted = (...args) => { kinds.push(args[1]); accept(...args); };
  const file = path.join(s.root, 'a/.npmrc');
  await writeFile(file, 'registry=https://registry.npmjs.org/\nstrict-peer-deps=true');
  for (const watch of s.watchers.filter(w => !w.disposed && w.request)) watch.listener(file);
  assert.deepEqual(kinds, ['lockfile']);
  assert.deepEqual(evictions, [s.current.selectedLockfilePath]);
  await s.current.fileChangeCoordinator.flush();
  assert.deepEqual(evictions, [s.current.selectedLockfilePath, s.current.selectedLockfilePath]);
  assert.equal(s.current.controller.upgradeSource.peerPolicy.strictPeerDeps, true);
});
