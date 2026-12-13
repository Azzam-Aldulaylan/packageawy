import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { mkdir, writeFile } from 'node:fs/promises';
import { panel, deferred } from './helpers/dashboard-startup.mjs';
import { checkpoint } from './helpers/observation-checkpoints.mjs';
import { fakeClock } from './helpers/exact-watch-swap-fixtures.mjs';
import { EXACT_WATCH_SWAP_TIMEOUT_MS } from '../out/host/exactFileWatchSwap.js';
import { watchSourceEvidenceFiles, sourceEvidencePending } from '../out/host/usage/sourceEvidenceFiles.js';
import { OBSERVATION_RETRY_DELAYS_MS } from '../out/host/dashboardObservation.js';

for (const relevant of [true, false]) test(`pending new-directory classification fences removal before confirmation, relevant=${relevant}`, async t => {
  const clock = fakeClock();
  const s = await panel(t, { early: false, clock }); s.gate.resolve(); await s.ready();
  await s.waitMessage(m => m.status === 'cleanup-result');
  const usage = s.current.usageCoordinator;
  await usage.handleAnalyzeRemovalImpact({ requestId: 'impact', packages: ['clean-pkg'] });
  const guard = usage.smartCleanupRemovalEvidence('impact', ['clean-pkg']);
  assert.ok(guard); assert.equal(guard.isCurrent(), true); assert.equal(await guard.revalidate(), true);
  const root = path.join(s.root, 'a'), file = path.join(root, 'new.directory');
  if (relevant) { await mkdir(file); await writeFile(path.join(file, 'index.ts'), 'import "clean-pkg";'); }
  else await writeFile(file, 'unrelated content');
  const classification = deferred();
  let accepted = 0;
  const delivery = watchSourceEvidenceFiles(s.platform, root, () => {
    accepted++; usage.invalidateProjectSource(s.current.selectedProject.id);
  }, async () => { await classification.promise; return { isDirectory: () => relevant }; });
  t.after(() => delivery.dispose());
  // Use the actual watcher delivery path with a held asynchronous lstat result.
  s.watchers.at(-1).listener(file);
  assert.equal(guard.isCurrent(), false);
  assert.equal(sourceEvidencePending(s.platform, root), true);
  assert.equal(await guard.revalidate(), false, 'confirmation reread cannot admit pending classification');
  assert.equal(accepted, 0);
  classification.resolve(); await delivery.whenSettled();
  assert.equal(sourceEvidencePending(s.platform, root), false);
  assert.equal(accepted, relevant ? 1 : 0);
  assert.equal(guard.isCurrent(), !relevant);
  assert.equal(await guard.revalidate(), !relevant);
});

for (const early of [true, false]) test(`startup discovery released after deadline and drained retry cannot publish late, early=${early}`, async t => {
  const clock = fakeClock(), held = deferred(), entries = [deferred(), deferred()], lateReads = [deferred(), deferred()];
  let block = true, loads = 0, reads = 0;
  const s = await panel(t, { early, clock, load: async () => {
    if (block) { entries[loads++]?.resolve(); await held.promise; }
  } });
  const swapper = s.current.observation.swapper, swap = swapper.swap.bind(swapper);
  swapper.swap = request => {
    const done = lateReads[reads++];
    return swap({ ...request, discover: async () => {
      try { return await request.discover(); } finally { done?.resolve(); }
    } });
  };
  s.gate.resolve();
  const initial = early ? s.current.startup.preparation : s.current.ensureController();
  await entries[0].promise;
  clock.advance(EXACT_WATCH_SWAP_TIMEOUT_MS); await initial;
  assert.equal(s.current.controller, undefined);
  assert.equal(s.current.observation.pending, false);
  const retry = checkpoint(s.current, 'reloadAfterFileChange');
  clock.advance(OBSERVATION_RETRY_DELAYS_MS[0]); clock.advance(300);
  assert.equal(await Promise.race([entries[1].promise.then(() => true), retry.settled.then(() => false)]), true,
    'a retry must retain a discovery owner when no controller exists');
  clock.advance(EXACT_WATCH_SWAP_TIMEOUT_MS); await retry.settled;
  assert.equal(s.current.controller, undefined);
  block = false;
  await writeFile(path.join(s.root, 'a/package-lock.json'), JSON.stringify({ lockfileVersion: 3, packages: {
    '': { dependencies: { 'clean-pkg': '^1.0.0' } }, 'node_modules/clean-pkg': { version: '1.0.1' },
  } }));
  held.resolve(); await Promise.all(lateReads.map(done => done.promise));
  assert.equal(s.current.controller, undefined, 'expired reads must never construct a controller');
  assert.equal(s.snapshots().length, 0);
  assert.equal(s.current.observation.pending, false);
  const recovered = checkpoint(s.current, 'reloadAfterFileChange');
  s.current.deliveryReady = true;
  clock.advance(OBSERVATION_RETRY_DELAYS_MS[1]); clock.advance(300);
  await recovered.settled; await s.current.observation.displaySettled;
  assert.equal(s.current.controller.isEligible(), true);
  assert.equal(s.snapshots().at(-1).data.rows[0].current, '1.0.1');
  assert.equal(s.current.controller.scanRunning(), false);
  assert.equal(s.current.observation.pending, false);
});

for (const supersede of ['project', 'generation', 'session', 'cancel', 'pending deadline']) {
  test(`queued action receives a correlated rejection after ${supersede} supersedes it`, async t => {
    const clock = fakeClock();
    const s = await panel(t, { projects: ['a', 'b'], early: false, clock }); s.gate.resolve(); await s.ready();
    s.current.requestAutomaticUsageRefresh = () => {};
    const held = deferred(), entered = deferred();
    const read = s.current.loadProjectMeasured.bind(s.current);
    s.current.loadProjectMeasured = async (...args) => { entered.resolve(); await held.promise; return read(...args); };
    const refreshing = s.refresh(); await entered.promise;
    const before = s.posted.length;
    const dispatched = [];
    s.current.upgradeCoordinator.handleLoadUpgradeTargets = async () => dispatched.push(s.current.selectedProject.id);
    const projectId = s.current.controller.options.projectInfo.id;
    const wireId = `queued-${supersede}`;
    const action = s.current.handleRequest({ type: 'load-upgrade-targets', package: 'clean-pkg', requestId: 'queued-a',
      request: { id: wireId, epoch: s.current.requests.epoch } });
    if (supersede === 'project') {
      s.current.loadProjectMeasured = read;
      await s.current.openManifest(path.join(s.root, 'b/package.json'));
    } else if (supersede === 'generation') s.current.onGitHeadChanged();
    else if (supersede === 'session') s.current.requests.epoch = 'replacement-session';
    else if (supersede === 'cancel') await s.current.handleOtherMessage({ type: 'cancel-upgrade-targets', requestId: 'queued-a' });
    else {
      // A newer read is still pending when the original action budget ends.
      clock.advance(4_000);
      s.current.observation.read(s.current.selectedProject, () => held.promise, () => {}, () => true);
      clock.advance(1_000);
    }
    if (supersede !== 'pending deadline') held.resolve();
    await action;
    assert.deepEqual(dispatched, []);
    const reply = s.posted.slice(before).find(m => m.status === 'upgrade-targets-error');
    assert.equal(reply?.requestId, 'queued-a');
    assert.equal(reply?.package, 'clean-pkg');
    assert.equal(reply?.error.code, 'STALE_SOURCE');
    assert.equal(reply.delivery.kind, 'reply');
    assert.equal(reply.delivery.context.id, wireId);
    assert.equal(reply.delivery.context.projectId, projectId);
    held.resolve(); s.current.observation.cancel(); await refreshing;
  });
}
