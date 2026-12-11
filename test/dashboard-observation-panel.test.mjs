import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { writeFile } from 'node:fs/promises';
import { writeFileSync } from 'node:fs';
import { panel, lockfile, deferred } from './helpers/dashboard-startup.mjs';
import { checkpoint, gitTransition } from './helpers/observation-checkpoints.mjs';
import { appHarness } from './helpers/app-harness.mjs';
import { OBSERVATION_RETRY_DELAYS_MS } from '../out/host/dashboardObservation.js';
import { fakeClock } from './helpers/exact-watch-swap-fixtures.mjs';
import { isHostToWebviewMessage } from '../out/host/webviewProtocol.js';

for (const entry of ['startup restart', 'controller recreation', 'ordinary reload', 'mutation local', 'watcher reload', 'project switch', 'branch switch']) {
  for (const phase of ['discovering', 'planning', 'registering', 'awaiting-readiness', 'rereading', 'revalidating', 'publishing', 'retiring']) {
    test(`${entry} fences changed lockfile data at ${phase} and publishes its replacement`, async t => {
      const clock = fakeClock(), installed = deferred();
      let headChanged;
      const s = await panel(t, { projects: ['a', 'b'], early: false, clock,
        configurePlatform: platform => { platform.watchGitHead = async (_file, notify) => {
          headChanged = notify; installed.resolve(); return { dispose() {} };
        }; } });
      s.gate.resolve(); await s.ready(); await installed.promise;
      s.current.requestAutomaticUsageRefresh = () => {};
      const target = entry === 'project switch' ? 'b' : 'a';
      const file = path.join(s.root, target, 'package-lock.json');
      assert.equal(s.snapshots().at(-1).data.rows[0].current, '1.0.0');
      assert.equal(s.current.controller.isEligible(), true);
      const transition = entry === 'branch switch' ? await gitTransition(s.root) : undefined;
      const accepted = [], checks = [];
      const accept = s.current.observation.options.accepted;
      s.current.observation.options.accepted = (...args) => { accepted.push(args); accept(...args); };
      let fired = false, completed = false;
      s.current.observation.swapper.options.onState = state => {
        if (state === 'complete') completed = true;
        if (state !== phase || fired) return;
        fired = true;
        // A synchronous fixture write places changed bytes at this exact swap boundary.
        writeFileSync(file, lockfile.replaceAll('1.0.0', '1.0.1'));
        const before = accepted.length;
        for (const watch of s.watchers.filter(w => !w.disposed && w.request)) watch.listener(file);
        checks.push({ accepted: accepted.length - before, eligible: s.current.controller?.isEligible() ?? false,
          displayed: s.snapshots().at(-1).data.rows[0].current,
          pending: s.current.observation.pending });
      };
      if (entry === 'startup restart') { s.current.requestedManifestPath = path.join(s.root, 'a/package.json'); s.current.startStartup(); await s.current.startup.preparation; await s.ready(); }
      else if (entry === 'controller recreation') { s.current.controller.dispose(); s.current.controller = undefined; s.current.pending = undefined; await s.current.ensureController(); await s.current.presentDashboard(); }
      else if (entry === 'mutation local') await s.current.readAndApplyMutationLocalState();
      else if (entry === 'watcher reload') { s.current.onWatchedFileEvent('lockfile'); await s.current.fileChangeCoordinator.flush(); }
      else if (entry === 'project switch') await s.current.openManifest(path.join(s.root, 'b/package.json'));
      else if (entry === 'branch switch') {
        const reconciled = checkpoint(s.current, 'reconcileAfterGitHeadChange');
        await transition(headChanged);
        assert.equal(s.current.controller.isEligible(), false);
        clock.advance(300); await reconciled.settled;
      } else await s.refresh();
      await s.current.observation.whenSettled(); await s.current.observation.displaySettled;
      await s.current.fileChangeCoordinator.flush();
      // Mutation-local reads intentionally defer their dependency scan to enrichment.
      if (entry === 'mutation local') await s.current.controller.refreshInBackground(s.current.sink);
      const expectedAccepted = entry === 'project switch' && ['discovering', 'planning', 'registering'].includes(phase) ? 0 : 1;
      assert.equal(checks.length, 1);
      assert.equal(checks[0].accepted, expectedAccepted, 'only installed target watches accept the event');
      assert.equal(checks[0].eligible, false, 'the changed input is fenced at the event boundary');
      assert.equal(checks[0].pending, true);
      assert.equal(checks[0].displayed, '1.0.0');
      assert.ok(fired); assert.ok(completed);
      assert.equal(s.current.observation.complete, true);
      assert.equal(s.current.fileChangeCoordinator.hasPending, false);
      assert.equal(s.current.controller.root, path.join(s.root, target));
      assert.equal(s.snapshots().at(-1).data.rows[0].current, '1.0.1');
      assert.equal(s.current.controller.isEligible(), true);
      assert.equal(s.current.runtimeFailed, false);
    });
  }
}

test('incomplete watching permits current actions and a quiet note waits for three retries', async t => {
  const view = appHarness(t);
  const clock = fakeClock();
  const s = await panel(t, { early: false, clock, onMessage: message => view.event(message) });
  s.gate.resolve(); await s.ready();
  const plan = s.current.observation.swapper.options.plan;
  s.current.observation.swapper.options.plan = async (...args) => ({ ...await plan(...args), complete: false });
  await s.refresh();
  assert.equal(s.current.controller.isEligible(), true);
  assert.ok(s.current.controller.lastResultEvidence(true));
  assert.ok(s.snapshots().at(-1).data.rows.length > 0);
  const note = () => view.elements().find(e => e.type?.name === 'StatusBanner' &&
    typeof e.props.children === 'string' && e.props.children.startsWith('Last checked at '));
  assert.equal(note(), undefined);
  for (const delay of OBSERVATION_RETRY_DELAYS_MS) {
    const retry = checkpoint(s.current, 'reloadAfterFileChange');
    clock.advance(delay - 1);
    assert.equal(s.current.observation.pending, false);
    assert.equal(s.current.controller.isEligible(), true);
    clock.advance(1);
    assert.equal(s.current.fileChangeCoordinator.hasPending, true);
    clock.advance(299);
    assert.equal(s.current.observation.pending, false);
    clock.advance(1); await retry.settled;
    await s.current.observation.displaySettled;
    assert.equal(s.current.controller.isEligible(), true);
    assert.equal(s.snapshots().at(-1).data.rows[0].current, '1.0.0');
  }
  const checked = s.current.controller.displayValidationTime();
  const expected = `Last checked at ${new Date(checked).toLocaleTimeString()}. Refresh to check again.`;
  assert.equal(note()?.props.children, expected);
  assert.equal(note()?.props.tone, 'info');
  const transition = await gitTransition(s.root);
  const file = path.join(s.root, 'a/package-lock.json');
  await writeFile(file, lockfile.replaceAll('1.0.0', '1.0.1'));
  let accepted = 0;
  const accept = s.current.observation.options.accepted;
  s.current.observation.options.accepted = (...args) => { accepted++; accept(...args); };
  const branch = checkpoint(s.current, 'reconcileAfterGitHeadChange');
  await transition(() => s.current.onGitHeadChanged());
  s.watchers.find(w => !w.disposed && w.request?.files.includes(file)).listener(file);
  assert.equal(accepted, 1);
  assert.equal(s.current.controller.isEligible(), false);
  assert.equal(s.snapshots().at(-1).data.rows[0].current, '1.0.0');
  clock.advance(300); await branch.settled;
  assert.equal(s.snapshots().at(-1).data.rows[0].current, '1.0.1');
  assert.equal(note()?.props.children, `Last checked at ${new Date(s.current.controller.displayValidationTime()).toLocaleTimeString()}. Refresh to check again.`);
  assert.equal(s.current.controller.isEligible(), true);
  s.current.observation.swapper.options.plan = plan;
  await s.refresh();
  assert.equal(s.current.controller.isEligible(), true);
  assert.equal(note(), undefined);
  assert.ok(isHostToWebviewMessage({ status: 'watch-observation', complete: false }));
  assert.equal(isHostToWebviewMessage({ status: 'watch-observation', complete: 'yes' }), false);
});

test('byte-identical saves invalidate immediately and reload before the next npmrc edit', async t => {
  const s = await panel(t, { early: false, clock: fakeClock() }); s.gate.resolve(); await s.ready();
  s.current.requestAutomaticUsageRefresh = () => {};
  const c = s.current.controller, scan = c.refreshInBackground.bind(c);
  let scans = 0; c.refreshInBackground = async (...args) => { scans++; return scan(...args); };
  const file = path.join(s.root, 'a/.npmrc');
  const emit = () => s.watchers.find(w => !w.disposed && w.request?.files.includes(file)).listener(file);
  emit(); assert.equal(c.isEligible(), false);
  await s.current.fileChangeCoordinator.flush();
  assert.equal(scans, 1); assert.equal(c.isEligible(), true);
  await writeFile(file, 'registry=https://registry.npmjs.org/\nstrict-peer-deps=true');
  emit(); await s.current.fileChangeCoordinator.flush();
  assert.equal(scans, 2); assert.equal(c.upgradeSource.peerPolicy.strictPeerDeps, true);
});

test('manual viewing refresh still reads after an internal error stops all watching', async t => {
  const s = await panel(t, { early: false, clock: fakeClock() }); s.gate.resolve(); await s.ready();
  s.current.reportRuntimeFailure('file-reload', new TypeError('test failure'));
  assert.ok(s.watchers.every(w => w.disposed));
  const file = path.join(s.root, 'a/package.json');
  const text = await import('node:fs/promises').then(fs => fs.readFile(file, 'utf8'));
  await writeFile(file, text.replace('^1.0.0', '^1.0.1'));
  await s.refresh();
  assert.ok(s.current.controller.upgradeSource.manifestText.includes('^1.0.1'));
  assert.equal(s.current.controller.isEligible(), false);
  assert.ok(s.watchers.every(w => w.disposed));
});

test('a no-op save under incomplete coverage scans current data without promoting old evidence', async t => {
  const s = await panel(t, { early: false, clock: fakeClock() }); s.gate.resolve(); await s.ready();
  const plan = s.current.observation.swapper.options.plan;
  s.current.observation.swapper.options.plan = async (...args) => ({ ...await plan(...args), complete: false });
  await s.refresh();
  const c = s.current.controller, scan = c.refreshInBackground.bind(c), generation = c.lastResultDiskReadGeneration;
  let scans = 0; c.refreshInBackground = async (...args) => { scans++; return scan(...args); };
  const file = path.join(s.root, 'a/.npmrc');
  s.watchers.find(w => !w.disposed && w.request?.files.includes(file)).listener(file);
  await s.current.fileChangeCoordinator.flush();
  assert.equal(scans, 1); assert.equal(c.isEligible(), true);
  assert.ok(c.lastResultEvidence(true));
  assert.ok(c.lastResultDiskReadGeneration > generation);
  assert.equal(s.posted.findLast(m => m.status === 'watch-observation').complete, false);
});
