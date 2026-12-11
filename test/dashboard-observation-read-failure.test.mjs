import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { panel, manifest, deferred, until } from './helpers/dashboard-startup.mjs';
import { fixtureWatchPlan } from './helpers/panel-exact-watch.mjs';
import { fakeClock } from './helpers/exact-watch-swap-fixtures.mjs';
import { DashboardPanel } from '../out/host/dashboardPanel.js';
import { discoverProjects } from '../out/host/projectResolution.js';
import { checkpoint } from './helpers/observation-checkpoints.mjs';

const entries = ['startup', 'initial controller', 'ordinary reload', 'project switch', 'branch reload', 'watcher reload', 'mutation-local refresh'];
for (const entry of entries) {
  for (const failure of ['missing', 'syntax', 'unreadable']) {
    test(`${entry}: ${failure} validation failure settles with HTTP held and Refresh recovers`, { timeout: 60_000 }, async t => {
      const planning = deferred(), release = deferred(), clock = fakeClock();
      t.after(() => release.resolve());
      const cold = entry === 'startup' || entry === 'initial controller';
      const http = deferred();
      let holdingHttp = cold, releasedHttp = false;
      const gate = { get promise() { return holdingHttp ? http.promise : Promise.resolve(); },
        resolve() { releasedHttp = true; http.resolve(); } };
      t.after(() => gate.resolve());
      let held = false;
      const plan = async (...args) => {
        if (!held) { held = true; planning.resolve(); await release.promise; }
        return fixtureWatchPlan(...args);
      };
      const s = await panel(t, { projects: ['a', 'b'], early: entry === 'startup', clock, gate,
        ...(cold ? { watchPlan: plan } : {}) });
      if (!cold) {
        await s.ready();
        s.current.observation.swapper.options.plan = plan;
        holdingHttp = true;
      }
      s.current.requestAutomaticUsageRefresh = () => {};
      const sourceFailures = [];
      const finish = s.current.usageCoordinator.finishSourceReload.bind(s.current.usageCoordinator);
      s.current.usageCoordinator.finishSourceReload = (...args) => { if (args[2]) sourceFailures.push(args[2]); return finish(...args); };
      const creation = entry === 'initial controller' ? checkpoint(s.current, 'createController') : undefined;
      const startup = s.current.startup;
      const previous = s.current.controller;
      const target = entry === 'project switch' ? 'b' : 'a';
      const requestsBefore = s.client.requests.length;
      let running;
      if (cold) running = entry === 'initial controller' ? DashboardPanel.dispatchIntegrationTestMessage({ type: 'ready' }) : s.ready();
      else if (entry === 'watcher reload') running = s.current.reloadAfterFileChange(new Set(['manifest']), s.current.reloadGeneration);
      else if (entry === 'mutation-local refresh') running = s.current.upgradeCoordinator.refreshAfterCompletion(() => s.current.readAndApplyMutationLocalState());
      else {
        const candidate = target === 'a' ? s.current.selectedProject : (await discoverProjects(s.platform)).find(p => p.dir === 'b');
        running = s.current.reloadAndScan(candidate, { clearOnLoadFailure: entry === 'branch reload' });
      }
      await planning.promise;
      await until(() => s.client.requests.slice(requestsBefore).some(request => request.kind !== 'audit'));
      const requests = s.client.requests.slice(requestsBefore).filter(request => request.kind !== 'audit');
      assert.equal(releasedHttp, false);
      assert.equal(s.current.controller.root, path.join(s.root, target), 'the early read has been published');
      const c = s.current.controller;
      assert.equal(c.isEligible(), false);
      const failureSettled = checkpoint(c, 'settleProjectLoadFailure');
      const settled = s.current.observation.displaySettled.then(value => ({ value }), error => ({ error }));
      const file = path.join(s.root, target, 'package.json');
      if (failure === 'syntax') await writeFile(file, '{');
      else {
        await rm(file);
        if (failure === 'unreadable') await mkdir(file);
      }
      release.resolve();
      await failureSettled.settled;
      const result = await running;
      const final = await settled;
      assert.equal(releasedHttp, false, 'failure policy completed while HTTP was held');
      assert.ok(requests.every(request => request.signal?.aborted), 'obsolete read-only requests are cancelled');
      if (entry === 'startup') assert.equal(final.value?.status, 'failed', 'speculative startup owns the final failure result');
      if (entry === 'initial controller') assert.ok(final.error, 'initial controller creation receives the final read rejection');
      if (creation) assert.equal(await creation.settled, undefined, 'initial controller creation returns its failure outcome');
      if (entry === 'startup') assert.ok(startup.error, 'speculative startup records its own load failure');
      if (entry === 'watcher reload') assert.equal(sourceFailures.length, 1, 'the watcher failure policy settles usage');
      const errorCode = failure === 'missing' ? 'MISSING_MANIFEST' : failure === 'syntax' ? 'SyntaxError' : 'PROJECT_LOAD_FAILED';
      if (entry === 'ordinary reload' || entry === 'project switch' || entry === 'branch reload') {
        assert.equal(result.status, 'failed', 'the final read failure must replace the successful early scan outcome');
        assert.equal(result.error.code, errorCode);
      }
      if (entry === 'mutation-local refresh') assert.equal(result, undefined, 'post-completion policy must receive the failed final read');
      if (entry !== 'mutation-local refresh') {
        assert.equal(s.posted.at(-1).status, 'fatal-error');
        assert.equal(s.posted.at(-1).error.code, entry === 'branch reload' ? 'ProjectChangedDuringBranchLoadError' : errorCode);
      } else assert.ok(final.error, 'strict mutation read propagates into post-completion failure handling');
      assert.equal(c.isEligible(), false);
      assert.equal(c.lastResultEvidence(), null);
      if (entry === 'branch reload') {
        assert.equal(s.current.selectedProject, undefined);
        assert.equal(s.current.controller, undefined);
        assert.equal(s.current.selectedLockfilePath, null);
        assert.ok(s.watchers.every(w => w.disposed));
      } else if (entry === 'project switch') {
        assert.equal(s.current.selectedProject.dir, 'a', 'a failed switch preserves the previous selection');
        assert.equal(s.current.controller, undefined, 'the failed target controller cannot serve the restored selection');
      } else if (!cold && entry !== 'mutation-local refresh') assert.equal(s.current.controller, previous);
      const afterFailure = s.posted.slice();
      const selection = s.current.selectedProject, controller = s.current.controller;
      const earlyScan = c.startupTask?.promise;
      gate.resolve();
      await earlyScan;
      // Drain the released transport continuations, including the abandoned pipeline.
      await new Promise(resolve => setImmediate(resolve));
      assert.deepEqual(s.posted, afterFailure, 'late HTTP cannot change the settled failure');
      assert.equal(s.current.selectedProject, selection);
      assert.equal(s.current.controller, controller);
      assert.equal(c.isEligible(), false);
      assert.equal(c.lastResultEvidence(), null);
      if (failure === 'missing' && entry === 'branch reload') {
        const find = s.platform.findFiles;
        s.platform.findFiles = search => search.include === '**/package.json'
          ? Promise.resolve([path.join(s.root, 'b/package.json')]) : find(search);
      } else {
        if (failure === 'unreadable') await rm(file, { recursive: true });
        await writeFile(file, manifest);
      }
      await s.refresh();
      assert.equal(s.current.shownDashboardStatus, 'ready');
      assert.equal(s.current.controller.isEligible(), true);
      assert.equal(s.snapshots().at(-1).data.project.manifestPath,
        failure === 'missing' && entry === 'branch reload' ? 'b/package.json' : entry === 'project switch' ? 'a/package.json' : `${target}/package.json`);
      assert.equal(s.current.runtimeFailed, false);
    });
  }
}


test('HEAD reconciliation clears a manifest lost after early display and Refresh discovers the surviving project', async t => {
  const clock = fakeClock(), planning = deferred(), release = deferred();
  t.after(() => release.resolve());
  const s = await panel(t, { projects: ['a', 'b'], early: false, clock });
  s.gate.resolve(); await s.ready();
  s.current.requestAutomaticUsageRefresh = () => {};
  const old = s.current.controller;
  let held = false;
  s.current.observation.swapper.options.plan = async (...args) => {
    if (!held) { held = true; planning.resolve(); await release.promise; }
    return fixtureWatchPlan(...args);
  };
  const reconciled = checkpoint(s.current, 'reconcileAfterGitHeadChange');
  s.current.onGitHeadChanged(); clock.advance(300);
  await planning.promise;
  await s.waitMessage(m => 'data' in m);
  await rm(path.join(s.root, 'a/package.json'));
  release.resolve(); await reconciled.settled;
  assert.equal(s.posted.at(-1).error.code, 'ProjectChangedDuringBranchLoadError');
  assert.equal(s.current.controller, undefined);
  assert.equal(s.current.selectedProject, undefined);
  assert.equal(old.isEligible(), false);
  assert.ok(s.watchers.every(w => w.disposed));
  const find = s.platform.findFiles;
  s.platform.findFiles = search => search.include === '**/package.json'
    ? Promise.resolve([path.join(s.root, 'b/package.json')]) : find(search);
  await s.refresh();
  assert.equal(s.current.selectedProject.dir, 'b');
  assert.equal(s.current.controller.isEligible(), true);
  assert.equal(s.current.shownDashboardStatus, 'ready');
});


test('unexpected validation failure reaches the runtime policy and later Refresh can read data again', async t => {
  const s = await panel(t, { early: false });
  s.gate.resolve(); await s.ready();
  s.current.requestAutomaticUsageRefresh = () => {};
  const cause = new TypeError('unexpected validation failure');
  const load = s.current.loadProjectMeasured.bind(s.current);
  let reads = 0, reports = 0;
  const report = s.current.reportRuntimeFailure.bind(s.current);
  s.current.reportRuntimeFailure = (...args) => { reports++; return report(...args); };
  s.current.loadProjectMeasured = (...args) => {
    if (++reads === 2) throw cause;
    return load(...args);
  };
  await assert.rejects(s.refresh(), error => error === cause);
  assert.equal(s.current.runtimeFailed, true);
  assert.equal(s.current.backgroundStopped, true);
  assert.equal(reports, 1);
  s.current.loadProjectMeasured = load;
  const before = s.posted.length;
  await s.refresh();
  assert.ok(s.posted.slice(before).some(m => 'data' in m), 'read-only Refresh recovers its display');
  assert.equal(reports, 1, 'a new disk read must not join the old rejected display owner');
  assert.equal(s.current.runtimeFailed, true, 'the existing unexpected-error change fence remains');
});


test('mutation-local refresh returns the final validated bytes when validation changes the early display', async t => {
  const s = await panel(t, { early: false });
  s.gate.resolve(); await s.ready();
  s.current.requestAutomaticUsageRefresh = () => {};
  const planning = deferred(), release = deferred();
  t.after(() => release.resolve());
  let held = false;
  s.current.observation.swapper.options.plan = async (...args) => {
    if (!held) { held = true; planning.resolve(); await release.promise; }
    return fixtureWatchPlan(...args);
  };
  const reading = s.current.readAndApplyMutationLocalState();
  await planning.promise;
  const updated = manifest.replace('^1.0.0', '^1.0.1');
  await writeFile(path.join(s.root, 'a/package.json'), updated);
  release.resolve();
  const result = await reading;
  assert.equal(result.project.manifestText, updated);
  assert.equal(result.structurallyCurrent, true);
  await s.current.observation.displaySettled;
  assert.equal(s.current.controller.upgradeSource.manifestText, updated);
});
