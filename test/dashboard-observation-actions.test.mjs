import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { writeFile } from 'node:fs/promises';
import { DashboardPanel } from '../out/host/dashboardPanel.js';
import { OBSERVATION_ACTION_WAIT_MS } from '../out/host/dashboardObservation.js';
import { panel, deferred, until } from './helpers/dashboard-startup.mjs';
import { fakeClock } from './helpers/exact-watch-swap-fixtures.mjs';
import { appHarness } from './helpers/app-harness.mjs';

function holdWatches(platform, ready) {
  const watch = platform.watchExactFiles;
  platform.watchExactFiles = (request, listener) => {
    const result = watch(request, listener);
    result.ready = ready.promise;
    return result;
  };
}

for (const early of [true, false]) test(`first display is independent of slow watch readiness, speculative startup=${early}`, async t => {
  const readiness = deferred(), clock = fakeClock(), view = appHarness(t);
  const s = await panel(t, { early, onMessage: message => view.event(message),
    configurePlatform: platform => holdWatches(platform, readiness) });
  s.current.observation.clock = clock; s.current.observation.swapper.clock = clock;
  s.gate.resolve();
  const ready = DashboardPanel.dispatchIntegrationTestMessage({ type: 'ready' });
  await until(() => s.snapshots().length > 0 && s.watchers.some(w => w.request));
  const c = s.current.controller;
  assert.equal(s.current.observation.pending, true);
  assert.equal(s.snapshots()[0].status, 'stale');
  assert.equal(c.isEligible(), false);
  assert.ok(s.posted.some(m => m.status === 'watch-observation' && m.pending));
  const wait = s.current.observation.whenSettled();
  let admitted = false;
  s.current.upgradeCoordinator.handleAnalyzeBulkUpgrade = async () => {
    admitted = c.validateBulkUpgradeRequest([{ package: 'clean-pkg', target: '1.0.1' }]).ok;
  };
  const action = s.current.handleOtherMessage({ type: 'bulk-upgrade', changes: [], requestId: 'held' });
  let settled = false; void wait.then(() => { settled = true; });
  clock.advance(OBSERVATION_ACTION_WAIT_MS - 1); await Promise.resolve();
  assert.equal(settled, false);
  assert.equal(admitted, false);
  assert.equal(s.snapshots().length, 1, 'display already exists before readiness or the deadline');
  clock.advance(1); await action;
  assert.equal(settled, false, 'the action returns while preparation is still pending');
  assert.equal(admitted, false);
  assert.ok(s.posted.some(m => m.status === 'upgrade-error' && m.requestId === 'held'));
  assert.equal(s.current.observation.pending, true);
  readiness.resolve({ ready: true, stage: 'subscriptions-installed' });
  await wait; await ready;
  await until(() => s.snapshots().at(-1).status === 'ready');
  assert.equal(s.current.observation.complete, true);
  assert.equal(c.isEligible(), true);
  assert.equal(admitted, false, 'an expired action is not dispatched after preparation finishes');
  assert.equal(c.scanId, 1, 'an identical current reread retains the initial scan');
  assert.equal(s.current.observation.showNote, false);
  t.diagnostic(`first display before any virtual time advance, action wait ${OBSERVATION_ACTION_WAIT_MS} ms`);
  readiness.resolve({ ready: true, stage: 'subscriptions-installed' });
});

test('a project switch displays its fresh data while its new registrations are held', async t => {
  const s = await panel(t, { projects: ['a', 'b'], early: false }); s.gate.resolve(); await s.ready();
  const readiness = deferred(); holdWatches(s.platform, readiness);
  const opened = s.open('b');
  await until(() => s.snapshots().at(-1)?.data.project.manifestPath === 'b/package.json');
  assert.equal(s.current.observation.pending, true);
  assert.equal(s.snapshots().at(-1).status, 'stale');
  assert.equal(s.current.controller.isEligible(), false);
  readiness.resolve({ ready: true, stage: 'subscriptions-installed' });
  await opened; await s.current.observation.whenSettled();
  await until(() => s.snapshots().at(-1).status === 'ready');
  assert.equal(s.current.controller.isEligible(), true);
});

test('incomplete watching allows single and bulk upgrades and ordinary removal but current reads still gate them', async t => {
  const s = await panel(t, { early: false }); s.gate.resolve(); await s.ready();
  const plan = s.current.observation.swapper.options.plan;
  s.current.observation.swapper.options.plan = async (...args) => ({ ...await plan(...args), complete: false });
  await s.refresh();
  const c = s.current.controller;
  const upgrade = { package: 'clean-pkg', target: '1.0.1' };
  assert.equal(c.validateUpgradeRequest(upgrade).ok, true);
  assert.equal(c.validateBulkUpgradeRequest([upgrade]).ok, true);
  assert.equal(c.validateBulkRemoveRequest([{ package: 'clean-pkg' }]).ok, true);
  assert.equal(c.lastResultEvidence(), null, 'incomplete coverage does not supply reusable evidence');
  const before = c.lastResultSnapshot();
  const local = await s.current.readAndApplyMutationLocalState();
  assert.equal(local.structurallyCurrent, true, 'post-upgrade enrichment can use a current local read');
  await s.refresh();
  const final = await s.current.reloadAndCaptureFinalState();
  assert.ok(final, 'Smart Cleanup final reporting uses the current scan and its independent confirmation reread');
  assert.ok(before);
  c.beginRevalidation();
  assert.equal(c.validateUpgradeRequest(upgrade).reason, 'revalidating');
  assert.equal(c.validateBulkUpgradeRequest([upgrade]).changeReason, 'revalidating');
  assert.equal(c.validateBulkRemoveRequest([{ package: 'clean-pkg' }]).changeReason, 'revalidating');
  await writeFile(path.join(s.root, 'a/package.json'), '{');
  await s.refresh();
  assert.equal(c.validateUpgradeRequest(upgrade).ok, false);
  assert.equal(c.lastResultEvidence(true), null);
});
