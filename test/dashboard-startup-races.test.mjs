import test from 'node:test';
import { join } from 'node:path';
import { rm, writeFile } from 'node:fs/promises';
import assert from 'node:assert/strict';
import { DashboardController } from '../out/host/dashboardController.js';
import { PersistentProjectCacheStore } from '../out/core/cache/projectCacheStore.js';
import { MemoryEtagStore } from '../out/core/registry/versions.js';
import { panel, deferred, network, store, manifest, lockfile } from './helpers/dashboard-startup.mjs';

import { fakeClock } from './helpers/exact-watch-swap-fixtures.mjs';
import { checkpoint, gitTransition } from './helpers/observation-checkpoints.mjs';

const statuses = messages => messages.filter(m => m.status !== 'watch-observation' && m.status !== 'scan-progress' && m.status !== 'update-advisories' && !m.status.startsWith('cleanup')).map(m => m.status);
const controller = (client, overrides = {}) => new DashboardController({
  root: '/tmp/startup', manifestText: manifest, lockfileText: lockfile, lockfilePath: null,
  registry: 'https://registry.npmjs.org', httpClient: client, auditRunner: client,
  etagStore: new MemoryEtagStore(), projectInfo: { id: 'a', label: 'a', manifestPath: 'package.json' },
  canChangeProject: false, buildInfo: { extensionVersion: 'test', builtAt: 'test' },
  projectCacheStore: new PersistentProjectCacheStore(store()), cacheKey: 'a', ttlMinutesProvider: () => 30, ...overrides,
});

test('a second ready during startup retains ordinary abort and restart behaviour', async t => {
  const s = await panel(t, { clock: fakeClock() });
  await s.prepared();
  const first = s.ready();
  await s.waitMessage(m => m.status === 'loading');
  const signal = s.current.controller.inFlight.signal;
  const before = s.posted.length;
  const second = s.ready();
  await s.waitMessage(m => m.status === 'loading', before);
  assert.equal(s.current.controller.scanId, 2);
  assert.equal(signal.aborted, true);
  s.gate.resolve();
  await Promise.all([first, second]);
  assert.deepEqual(statuses(s.posted), ['loading', 'loading', 'ready']);
});

test('ready restarts a watcher run that replaced startup instead of joining it', async t => {
  const s = await panel(t, { clock: fakeClock() });
  await s.prepared();
  const c = s.current.controller;
  const startupSignal = c.inFlight.signal;
  const watcher = c.refreshInBackground(s.current.sink);
  const watcherSignal = c.inFlight.signal;
  assert.equal(startupSignal.aborted, true);
  const ready = s.ready();
  await s.waitMessage(m => m.status === 'loading');
  assert.equal(c.scanId, 3);
  assert.equal(watcherSignal.aborted, true);
  s.gate.resolve(); await Promise.all([ready, watcher]);
  assert.deepEqual(statuses(s.posted), ['loading', 'ready']);
});

test('closing during a mutation and reopening preserves the shared lock and ready exception', async t => {
  const s = await panel(t, { clock: fakeClock() });
  s.gate.resolve(); await s.finished(); await s.ready();
  const owner = s.current.upgradeCoordinator;
  const handle = owner.reserve('clean-pkg');
  assert.equal(handle.ok, true);
  assert.equal(await handle.beginMutation({ workspaceRoot: s.root, root: join(s.root, 'a'), identity: 'startup-test', allowlistedPaths: [join(s.root, 'a', 'package.json')], operation: 'upgrade', hostKind: 'vscode' }), true);
  await s.ready();
  assert.equal(owner.isMutationBusy(), true, 'webview reload never releases an ongoing install');
  s.close();
  assert.equal(owner.isMutationBusy(), true, 'closing leaves the transaction owner alive');
  const reopened = await panel(t, { workspace: s.root, clock: fakeClock() });
  reopened.gate.resolve(); await reopened.finished();
  assert.equal(reopened.current.upgradeCoordinator.isMutationBusy(), true);
  await reopened.ready();
  assert.equal(reopened.current.upgradeCoordinator.isMutationBusy(), true);
  assert.equal(owner.isMutationBusy(), true);
  await handle.complete('kept');
  assert.equal(reopened.current.upgradeCoordinator.isMutationBusy(), false);
});

test('fatal startup state is available before its task completion continuation', async t => {
  const c = controller(network(), { manifestText: '{' });
  t.after(() => c.dispose());
  const delivered = [];
  let ready;
  const fatal = deferred();
  c.startStartup({ postMessage: message => {
    // Ready races the gated fatal message before run() has returned its outcome.
    if (message.status === 'fatal-error') { ready = c.handleStartupReady({ postMessage: m => delivered.push(m) }); fatal.resolve(); }
  } });
  await fatal.promise;
  await ready;
  assert.deepEqual(statuses(delivered), ['fatal-error']);
});

test('a superseded startup cannot post progress or results after B is presented', async t => {
  const s = await panel(t, { projects: ['a', 'b'], clock: fakeClock() });
  await s.prepared();
  const old = s.current.controller;
  const oldTask = old.startupTask;
  const replacement = network();
  s.current.httpClient.get = replacement.get;
  s.current.httpClient.post = replacement.post;
  s.current.auditRunner.run = replacement.run;
  s.open('b');
  await s.finished();
  await s.ready();
  const before = s.posted.filter(m => m.status === 'scan-progress' || 'data' in m);
  s.gate.resolve(); await oldTask.promise;
  assert.deepEqual(s.posted.filter(m => m.status === 'scan-progress' || 'data' in m), before);
  assert.equal(old.lastResult, undefined);
  assert.ok(s.snapshots().every(m => m.data.project.manifestPath === 'b/package.json'));
});

test('ready replay preserves a watcher eligibility revocation while its disk reload is pending', async t => {
  const s = await panel(t, { saved: { age: 3600000 }, clock: fakeClock() });
  await s.prepared();
  s.current.controller.beginRevalidation();
  s.current.controller.announceRevalidating(s.current.sink);
  const ready = s.ready();
  await s.waitMessage(m => 'data' in m);
  assert.equal(s.snapshots()[0].status, 'stale', 'watcher-invalidated rows replay as stale immediately');
  assert.equal(s.current.controller.isEligible(), false, 'ready cannot authorize data a watcher revoked');
  s.gate.resolve(); await ready;
});

test('a startup HEAD event holds branch selection until ready', async t => {
  const clock = fakeClock();
  const s = await panel(t, { projects: ['a', 'b', 'c'], clock });
  s.gate.resolve(); await s.finished();
  await rm(join(s.root, 'a/package.json'));
  await writeFile(join(s.root, 'b/package-lock.json'), lockfile.replaceAll('1.0.0', '1.0.1'));
  const find = s.platform.findFiles;
  s.platform.findFiles = search => search.include === '**/package.json'
    ? Promise.resolve([`${s.root}/b/package.json`, `${s.root}/c/package.json`]) : find(search);
  const transition = await gitTransition(s.root);
  const beforeReady = checkpoint(s.current, 'reconcileAfterGitHeadChange');
  await transition(() => s.current.onGitHeadChanged());
  assert.equal(s.current.controller.isEligible(), false);
  clock.advance(299);
  assert.deepEqual(s.picks, []);
  clock.advance(1); await beforeReady.settled;
  assert.deepEqual(s.picks, []);
  assert.deepEqual(s.posted, []);
  const reconciled = checkpoint(s.current, 'reconcileAfterGitHeadChange');
  await s.ready();
  assert.equal(s.current.controller.isEligible(), false);
  clock.advance(0); await reconciled.settled;
  await s.current.observation.displaySettled;
  assert.equal(s.snapshots().at(-1)?.data.project.manifestPath, 'b/package.json');
  assert.equal(s.snapshots().at(-1).data.rows[0].current, '1.0.1');
  assert.equal(s.current.controller.isEligible(), true);
  assert.equal(s.picks.length, 1);
});
