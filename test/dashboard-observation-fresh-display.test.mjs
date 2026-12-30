import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { writeFile } from 'node:fs/promises';
import { panel, lockfile, deferred } from './helpers/dashboard-startup.mjs';
import { checkpoint, gitTransition } from './helpers/observation-checkpoints.mjs';
import { fakeClock } from './helpers/exact-watch-swap-fixtures.mjs';

for (const entry of ['ordinary reload', 'watcher reload', 'mutation-local refresh', 'same-project branch reload']) {
  test(`${entry} displays changed bytes before held watch preparation and keeps actions fenced`, async t => {
    const clock = fakeClock(), installed = deferred();
    let headChanged;
    const s = await panel(t, { early: false, clock, configurePlatform: platform => {
      platform.watchGitHead = async (_file, notify) => {
        headChanged = notify; installed.resolve(); return { dispose() {} };
      };
    } });
    s.gate.resolve(); await s.ready(); await installed.promise;
    s.current.requestAutomaticUsageRefresh = () => {};
    const c = s.current.controller, candidate = s.current.selectedProject;
    assert.equal(s.snapshots().at(-1).data.rows[0].current, '1.0.0');
    assert.equal(c.isEligible(), true);
    const transition = entry === 'same-project branch reload' ? await gitTransition(s.root) : undefined;
    // These bytes are already on disk when the entry point starts, with no intervening event.
    await writeFile(path.join(s.root, 'a/package-lock.json'), lockfile.replaceAll('1.0.0', '1.0.1'));
    const planning = deferred(), release = deferred();
    const plan = s.current.observation.swapper.options.plan;
    let held = false;
    s.current.observation.swapper.options.plan = async (...args) => {
      if (!held) { held = true; planning.resolve(); await release.promise; }
      return plan(...args);
    };
    const messages = s.posted.length;
    let running;
    if (entry === 'ordinary reload') running = s.refresh();
    else if (entry === 'watcher reload') {
      s.current.onWatchedFileEvent('lockfile');
      running = s.current.fileChangeCoordinator.flushAll();
    } else if (entry === 'mutation-local refresh') {
      // The production completion path applies local facts, then starts its derived-data phase.
      running = s.current.readAndApplyMutationLocalState().then(local => {
        assert.equal(local.structurallyCurrent, true);
        return s.current.refreshMutationEnrichmentInBackground('held-local', 'clean-pkg', local.structurallyCurrent);
      });
    } else {
      const reconciled = checkpoint(s.current, 'reconcileAfterGitHeadChange');
      await transition(headChanged);
      clock.advance(300);
      running = reconciled.settled;
    }
    try {
      await planning.promise;
      assert.ok(c.upgradeSource.lockfileText.includes('1.0.1'), 'the first fresh read is applied before planning');
      await s.waitMessage(message => 'data' in message && message.data.rows[0]?.current === '1.0.1', messages);
      assert.equal(s.snapshots().at(-1).data.rows[0].current, '1.0.1');
      assert.equal(s.snapshots().at(-1).status, 'stale');
      assert.equal(s.current.observation.pending, true);
      assert.equal(c.isEligible(), false);
      assert.equal(c.validateUpgradeRequest({ package: 'clean-pkg', target: '1.0.1' }).ok, false);
      assert.equal(c.validateBulkUpgradeRequest([{ package: 'clean-pkg', target: '1.0.1' }]).ok, false);
      assert.equal(c.validateBulkRemoveRequest([{ package: 'clean-pkg' }]).ok, false);
      assert.equal(c.lastResultEvidence(), null, 'early display cannot supply removal evidence');
      assert.ok(s.posted.slice(messages).some(message => message.status === 'watch-observation' && message.pending));
      if (entry !== 'mutation-local refresh') {
        const file = path.join(s.root, 'a/package-lock.json');
        s.watchers.find(w => !w.disposed && w.request?.files.includes(file)).listener(file);
        assert.ok(s.current.usageCoordinator.sourceReloadToken(candidate.id), 'an event during preparation holds usage replacements');
      }
    } finally {
      release.resolve(); await running;
      await s.current.observation.whenSettled(); await s.current.observation.displaySettled;
    }
    assert.equal(s.current.controller, c);
    assert.equal(s.current.selectedProject.id, candidate.id);
    assert.equal(s.current.observation.pending, false);
    assert.equal(s.current.observation.complete, true);
    assert.equal(s.current.fileChangeCoordinator.hasPending, false);
    assert.equal(s.current.usageCoordinator.sourceReloadToken(candidate.id), undefined);
    assert.equal(s.snapshots().at(-1).status, 'ready');
    assert.equal(s.snapshots().at(-1).data.rows[0].current, '1.0.1');
    assert.equal(c.isEligible(), true);
    assert.ok(c.lastResultEvidence());
    assert.equal(s.current.projectCacheStore.get(c.options.cacheKey).rows[0].current, '1.0.1');
    assert.equal(s.current.runtimeFailed, false);
  });
}
