import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { readFile, writeFile } from 'node:fs/promises';
import { panel, deferred, json } from './helpers/dashboard-startup.mjs';
import { fakeClock } from './helpers/exact-watch-swap-fixtures.mjs';
import { appHarness } from './helpers/app-harness.mjs';
import { DashboardPanel } from '../out/host/dashboardPanel.js';

async function fixture(t, options) {
  const s = await panel(t, { early: false, clock: fakeClock(), ...options });
  s.gate.resolve(); await s.ready();
  s.current.requestAutomaticUsageRefresh = () => {};
  const c = s.current.controller, scan = c.refreshInBackground.bind(c), outcomes = [];
  let scans = 0;
  c.refreshInBackground = async (...args) => {
    scans++;
    const outcome = await scan(...args); outcomes.push(outcome); return outcome;
  };
  const file = path.join(s.root, 'a/.npmrc');
  const emit = (target = file) => s.watchers.find(w => !w.disposed && w.request?.files.includes(target)).listener(target);
  return Object.assign(s, { c, file, emit, outcomes, getScans: () => scans,
    drain: () => s.current.fileChangeCoordinator.flushAll() });
}

for (const state of ['superseded', 'failed']) {
  test(`registry change followed by another save cannot promote rows from a ${state} scan`, async t => {
    const s = await fixture(t);
    const previous = s.snapshots().at(-1).data.generatedAt;
    await writeFile(s.file, 'registry=https://changed.example/');
    let release;
    if (state === 'superseded') {
      const entered = deferred(), gate = deferred(), get = s.current.httpClient.get;
      release = () => gate.resolve(); t.after(release);
      s.current.httpClient.get = async (...args) => { entered.resolve(); await gate.promise; return get(...args); };
      s.emit(); const running = s.drain(); await entered.promise;
      assert.equal(s.c.isEligible(), false);
      s.emit(); release(); await running;
      assert.equal(s.outcomes[0].status, 'superseded');
    } else {
      const post = s.current.sink.postMessage;
      let fail = true;
      s.current.sink.postMessage = message => {
        if (fail && message.status === 'scan-progress') { fail = false; throw new SyntaxError('scan failed'); }
        post(message);
      };
      s.emit(); await s.drain();
      assert.equal(s.outcomes[0].status, 'failed');
      assert.equal(s.c.isEligible(), false);
      assert.equal(s.snapshots().at(-1).data.generatedAt, previous);
      s.emit(); await s.drain();
    }
    assert.equal(s.getScans(), 2, 'another save must scan until this registry has a completed result');
    assert.equal(s.outcomes.at(-1).status, 'succeeded');
    assert.equal(s.c.upgradeSource.registry, 'https://changed.example/');
    assert.equal(s.c.isEligible(), true);
  });
}

test('byte-identical saves invalidate warnings and repopulate them after re-enrichment', async t => {
  const view = appHarness(t);
  const s = await fixture(t, { onMessage: message => view.event(message) });
  const visibleWarnings = () => view.elements().find(e => Array.isArray(e.props?.value) &&
    e.props.value.some(result => result.highestSeverity === 'high'))?.props.value;
  let requests = 0;
  const post = s.current.httpClient.post;
  s.current.httpClient.post = async (url, body, ...args) => {
    if (JSON.parse(body)['clean-pkg']?.includes('1.0.1')) {
      requests++;
      return json({ 'clean-pkg': [{ id: 123, severity: 'high', title: 'Known vulnerability',
        url: 'https://example.com/advisory', vulnerable_versions: '1.0.1' }] });
    }
    return post(url, body, ...args);
  };
  const pairs = [{ name: 'clean-pkg', version: '1.0.1' }];
  // The real enrichment queue publishes the same badge used by the dashboard and version picker.
  s.c.updateAdvisories.clear();
  await s.c.enrichUpdateVersions(pairs, s.current.sink);
  const warning = s.posted.findLast(m => m.status === 'update-advisories');
  assert.equal(warning.results[0].highestSeverity, 'high');
  assert.equal(visibleWarnings()?.[0].highestSeverity, 'high');
  const context = s.c.updateContext, generation = s.c.readGeneration();
  assert.equal(requests, 1); assert.equal(s.c.isEligible(), true);
  s.emit();
  assert.equal(s.c.isEligible(), false);
  assert.equal(s.c.updateContext, undefined);
  assert.deepEqual(s.c.updateAdvisories.results(), []);
  assert.equal(visibleWarnings(), undefined);
  await s.drain();
  assert.equal(s.getScans(), 1);
  assert.ok(s.c.readGeneration() > generation);
  assert.notDeepEqual(s.c.updateContext, context);
  assert.equal(s.c.isEligible(), true);
  await s.c.enrichUpdateVersions(pairs, s.current.sink);
  assert.equal(requests, 2);
  assert.deepEqual(s.c.updateAdvisories.results(), warning.results);
  assert.equal(visibleWarnings()?.[0].highestSeverity, 'high');
});

test('a byte-identical save after a completed scan invalidates and publishes a fresh reload', async t => {
  const s = await fixture(t);
  await writeFile(s.file, await readFile(s.file));
  const messages = s.posted.length, generation = s.c.readGeneration();
  s.emit();
  assert.equal(s.c.isEligible(), false);
  assert.ok(s.c.readGeneration() > generation);
  await s.drain();
  assert.equal(s.getScans(), 1);
  assert.ok(s.posted.length > messages);
  assert.ok(s.c.readGeneration() > generation);
  assert.equal(s.c.isEligible(), true);
});

test('integration state records deferred config events when identical stale presentations are suppressed', async t => {
  const s = await fixture(t);
  let held = true;
  s.current.upgradeCoordinator.isMutationBusy = () => held;
  const before = DashboardPanel.integrationTestSnapshot();
  assert.equal(before.hasCurrentResult, true);
  s.emit(); await s.drain();
  const stale = s.snapshots().length;
  const first = DashboardPanel.integrationTestSnapshot();
  assert.ok(first.sourceEventGeneration > before.sourceEventGeneration);
  assert.equal(first.hasCurrentResult, false);
  await writeFile(s.file, 'registry=https://changed.example/');
  s.emit(); await s.drain();
  const second = DashboardPanel.integrationTestSnapshot();
  assert.ok(second.sourceEventGeneration > first.sourceEventGeneration);
  assert.equal(second.hasCurrentResult, false);
  assert.equal(s.snapshots().length, stale);
  assert.equal(s.current.fileChangeCoordinator.hasDeferred, true);
  assert.equal(s.getScans(), 0);
  held = false;
  await s.drain();
  assert.equal(s.getScans(), 1);
  assert.equal(DashboardPanel.integrationTestSnapshot().hasCurrentResult, true);
  assert.equal(s.c.upgradeSource.registry, 'https://changed.example/');
});

test('identical bytes during an in-flight scan take the normal reload path', async t => {
  const s = await fixture(t);
  const entered = deferred(), gate = deferred(), get = s.current.httpClient.get;
  t.after(() => gate.resolve());
  s.current.httpClient.get = async (...args) => { entered.resolve(); await gate.promise; return get(...args); };
  const scanning = s.c.refreshInBackground(s.current.sink, 'time');
  await entered.promise;
  const generation = s.c.readGeneration();
  s.emit();
  assert.ok(s.c.readGeneration() > generation, 'the unknown result is invalidated immediately');
  assert.equal(s.c.isEligible(), false);
  const reload = s.drain(); gate.resolve(); await scanning; await reload;
  assert.equal(s.getScans(), 2);
  assert.equal(s.outcomes.at(-1).status, 'succeeded');
  assert.equal(s.c.isEligible(), true);
});

for (const setting of ['registry.useProjectNpmrc', 'security.publicAdvisoryCheck']) {
  test(`an unchanged file with changed ${setting} context takes the normal path`, async t => {
    const s = await fixture(t);
    const get = s.platform.getSetting;
    s.platform.getSetting = (key, fallback, ...args) => key === setting ? false : get(key, fallback, ...args);
    s.emit();
    assert.equal(s.c.isEligible(), false);
    await s.drain();
    assert.equal(s.getScans(), 1);
    assert.equal(s.outcomes[0].status, 'succeeded');
    assert.equal(s.c.isEligible(), true);
  });
}

test('a save rereads inputs whose edits had no delivered event', async t => {
  const s = await fixture(t);
  const manifest = path.join(s.root, 'a/package.json');
  await writeFile(manifest, (await readFile(manifest, 'utf8')).replace('^1.0.0', '^1.0.1'));
  s.emit();
  assert.equal(s.c.isEligible(), false);
  await s.drain();
  assert.equal(s.getScans(), 1);
  assert.ok(s.c.upgradeSource.manifestText.includes('^1.0.1'));
});

test('a save after a fresh persisted replay reloads current data', async t => {
  const s = await fixture(t, { saved: {} });
  s.emit(); await s.drain();
  assert.equal(s.getScans(), 1);
  assert.equal(s.outcomes[0].status, 'succeeded');
});

test('a burst of byte-identical saves invalidates usage and coalesces into one drained reload', async t => {
  const clock = fakeClock(), s = await fixture(t, { clock });
  const messages = s.posted.length, generation = s.current.smartCleanupSourceGeneration;
  for (let i = 0; i < 1_025; i++) s.emit();
  assert.equal(s.c.isEligible(), false);
  assert.equal(s.current.fileChangeCoordinator.hasPending, true);
  await s.drain();
  clock.advance(300); await s.current.fileChangeCoordinator.reloadChain;
  assert.equal(s.current.invalidationTimer, undefined);
  assert.ok(s.current.smartCleanupSourceGeneration > generation);
  assert.equal(s.getScans(), 1);
  assert.equal(s.current.fileChangeCoordinator.hasPending, false);
  assert.ok(s.posted.length > messages);
  assert.equal(s.c.isEligible(), true);
});

test('byte-identical saves cancel pending enrichment and repopulate it after reload', async t => {
  const s = await fixture(t), entered = deferred(), gate = deferred();
  t.after(() => gate.resolve());
  let requests = 0, signal;
  const post = s.current.httpClient.post;
  s.current.httpClient.post = async (url, body, options) => {
    if (!JSON.parse(body)['clean-pkg']?.includes('1.0.2')) return post(url, body, options);
    requests++;
    if (requests === 1) { signal = options.signal; entered.resolve(); await gate.promise; }
    return json({});
  };
  const pairs = [{ name: 'clean-pkg', version: '1.0.2' }];
  const pending = s.c.enrichUpdateVersions(pairs, s.current.sink);
  await entered.promise;
  const context = s.c.updateContext;
  s.emit();
  assert.equal(s.c.isEligible(), false);
  assert.equal(signal.aborted, true);
  assert.equal(s.c.updateContext, undefined);
  await s.drain();
  assert.equal(s.getScans(), 1);
  assert.notDeepEqual(s.c.updateContext, context);
  gate.resolve(); await pending;
  await s.c.enrichUpdateVersions(pairs, s.current.sink);
  assert.equal(requests, 2);
  assert.equal(s.c.updateAdvisories.results().find(r => r.version === '1.0.2').status, 'checked');
});

test('a byte-identical manifest save through dependency and source watches invalidates usage and reloads once', async t => {
  const s = await fixture(t);
  const usage = s.current.usageCoordinator, id = s.current.selectedProject.id;
  await usage.handleWhereUsed({ package: 'clean-pkg', sessionId: 'dialog', attemptId: 'before-save' });
  const file = path.join(s.root, 'a/package.json');
  const messages = s.posted.length, generation = usage.analysisState.generation(id);
  const sourceGeneration = s.current.smartCleanupSourceGeneration;
  await writeFile(file, await readFile(file));
  for (const watch of s.watchers.filter(w => !w.disposed && (w.request?.files.includes(file) || w.glob === '**/*'))) {
    watch.listener(file);
  }
  assert.equal(s.c.isEligible(), false);
  await s.drain();
  assert.ok(usage.analysisState.generation(id) > generation);
  assert.ok(s.current.smartCleanupSourceGeneration > sourceGeneration);
  assert.equal(s.getScans(), 1);
  assert.ok(s.posted.length > messages);
  assert.equal(s.c.isEligible(), true);
});

for (const publication of ['stale', 'ready']) test(`a save after failed ${publication} publication reloads and publishes current rows`, async t => {
  const s = await fixture(t), post = s.current.sink.postMessage;
  let fail = true;
  s.current.sink.postMessage = message => {
    if (fail && message.status === publication && message.data.updateAdvisoryContext !== undefined) {
      fail = false; throw new SyntaxError('publication failed');
    }
    post(message);
  };
  await writeFile(s.file, 'registry=https://changed.example/');
  s.emit(); await s.drain();
  assert.equal(fail, false, 'the selected publication boundary must be exercised');
  // The early scan can succeed before final ready publication fails in the shared finalizer.
  assert.equal(s.outcomes[0].status, publication === 'stale' ? 'failed' : 'succeeded');
  if (publication === 'ready') {
    assert.equal(s.c.isEligible(), false);
    assert.equal(s.c.lastResultEvidence(true), null);
  }
  s.emit(); await s.drain();
  assert.equal(s.getScans(), 2);
  assert.equal(s.outcomes[1].status, 'succeeded');
  assert.equal(s.c.isEligible(), true);
});


test('a byte-identical shared lockfile save evicts sibling caches at both sites and reloads', async t => {
  const s = await fixture(t);
  const file = s.current.selectedLockfilePath, cache = s.current.projectCacheStore;
  const sibling = { ...cache.get(s.c.options.cacheKey), lockfilePath: file };
  cache.set('unopened-sibling', sibling);
  const evictions = [], evict = cache.deleteByLockfilePath.bind(cache);
  cache.deleteByLockfilePath = target => { evictions.push(target); evict(target); };
  await writeFile(file, await readFile(file));
  s.emit(file);
  assert.equal(s.c.isEligible(), false);
  assert.deepEqual(evictions, [file]);
  assert.equal(cache.get('unopened-sibling'), undefined);
  cache.set('unopened-sibling', sibling);
  await s.drain();
  assert.deepEqual(evictions, [file, file]);
  assert.equal(cache.get('unopened-sibling'), undefined);
  assert.equal(s.getScans(), 1);
  assert.equal(s.c.isEligible(), true);
  assert.equal(s.snapshots().at(-1).data.rows[0].current, '1.0.0');
});
