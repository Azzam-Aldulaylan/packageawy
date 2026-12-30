import assert from 'node:assert/strict';
import test from 'node:test';
import { UsageAnalysisCoordinator } from '../out/host/usage/usageCoordinator.js';
import { isHostToWebviewMessage } from '../out/host/webviewProtocol.js';
import { OutsideConfigProof, retainOutsideConfigProof } from '../out/host/usage/outsideConfigProof.js';
import { deferred, until, panel, manifest } from './helpers/dashboard-startup.mjs';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { dashboardProjectId } from '../out/host/projectIdentity.js';
import { USAGE_FILE_WATCH_GLOB } from '../out/host/usage/workspaceFiles.js';

function fixture(t) {
  const messages = [];
  let selected = { id: 'project', dir: '', folder: { id: 'workspace', name: 'workspace', path: '/workspace' } };
  const controller = {
    root: '/workspace',
    upgradeSource: { manifestText: JSON.stringify({ dependencies: { react: '*', lodash: '*' } }),
      lockfileText: null, lockfilePath: null, packageManager: 'npm', importerId: '.' },
    lastResultRows: () => [{ name: 'react' }, { name: 'lodash' }],
  };
  let gate;
  let discoveries = 0;
  const platform = {
    async findFiles() { discoveries++; await gate?.promise; return []; },
    statFile: async () => ({ size: 0 }), readFile: async () => new Uint8Array(),
    withProgress: async (_title, run) => run({ report() {} }, {
      isCancellationRequested: false, onCancellationRequested: () => ({ dispose() {} }),
    }),
  };
  const coordinator = new UsageAnalysisCoordinator({ platform,
    sink: { postMessage(message) { assert.ok(isHostToWebviewMessage(message), JSON.stringify(message)); messages.push(message); } },
    ensureController: async () => controller, getSelectedProject: () => selected, isDisposed: () => false });
  t.after(() => { coordinator.dispose(); gate?.resolve(); });
  const request = (packageName = 'react', sessionId = 'manage') => ({ package: packageName,
    projectId: dashboardProjectId(selected.id), sessionId, attemptId: `request-${messages.length}` });
  return { coordinator, controller, messages, request, get discoveries() { return discoveries; },
    hold() { gate = deferred(); return gate; }, switchProject() { selected = { ...selected, id: 'other-project' }; } };
}
const superseded = s => s.messages.findLast(message => message.status === 'usage-superseded');
const terminals = (s, attemptId) => s.messages.filter(message => message.attemptId === attemptId &&
  ['usage-result', 'usage-error'].includes(message.status));

async function visible(t) {
  const s = fixture(t);
  await s.coordinator.handleWhereUsed(s.request());
  return s;
}

test('raw and foreign wire project IDs cannot authorize usage controller lookup', async t => {
  const s = fixture(t);
  s.coordinator.options.ensureController = async () => { assert.fail('a mismatched project cannot start work'); };
  for (const projectId of ['project', dashboardProjectId('another-project')]) {
    const request = { ...s.request(), projectId };
    await s.coordinator.handleWhereUsed(request);
    const replies = terminals(s, request.attemptId);
    assert.equal(replies.length, 1);
    assert.equal(replies[0].error.code, 'STALE_SOURCE');
    assert.equal(replies[0].projectId, projectId);
  }
  assert.equal(s.discoveries, 0);
});

test('repeated source and manifest saves coalesce to one replacement for the latest generation', async t => {
  const s = await visible(t);
  const before = s.discoveries;
  for (let i = 0; i < 3; i++) s.coordinator.invalidateProjectSource('project', { replaceUsage: true, waitForReload: i === 1 });
  const latest = superseded(s);
  assert.equal(latest.generation, 3);
  assert.equal(latest.projectId, dashboardProjectId('project'));
  assert.equal(latest.sessionId, 'manage');
  assert.equal(new Set(s.messages.filter(m => m.status === 'usage-superseded').map(m => m.attemptId)).size, 3);
  const attempts = s.messages.filter(m => ['usage-result', 'usage-superseded'].includes(m.status));
  for (let i = 1; i < attempts.length; i++) assert.equal(attempts[i].supersededAttemptId, attempts[i - 1].attemptId);
  await s.coordinator.runPendingUsageReplacements();
  assert.equal(s.discoveries, before, 'a source event cannot bypass a pending manifest reload');
  s.coordinator.finishSourceReload('project', s.coordinator.sourceReloadToken('project'));
  await until(() => terminals(s, latest.attemptId).length === 1);
  await s.coordinator.runPendingUsageReplacements();
  assert.equal(s.discoveries, before + 3, 'one source/config/coverage discovery pass');
  assert.equal(terminals(s, latest.attemptId)[0].status, 'usage-result');
  assert.deepEqual(s.messages.filter(m => m.status === 'usage-result').map(m => m.generation), [0, 3]);
});

test('replacement waits for a foreground scan to finish instead of refusing it as busy', async t => {
  const s = await visible(t);
  const gate = s.hold();
  const foreground = s.coordinator.handleWhereUsed(s.request('lodash'), true);
  await until(() => s.coordinator.isBusy());
  s.coordinator.invalidateProjectSource('project', { replaceUsage: true });
  const pending = s.messages.filter(m => m.status === 'usage-superseded');
  await s.coordinator.runPendingUsageReplacements();
  assert.ok(pending.every(m => terminals(s, m.attemptId).length === 0));
  gate.resolve();
  await foreground;
  await until(() => pending.every(m => terminals(s, m.attemptId).length === 1));
  assert.ok(pending.every(m => terminals(s, m.attemptId)[0].status === 'usage-result'));
});

test('a save during a replacement retires the old scan and drains the latest generation exactly once', async t => {
  const s = await visible(t);
  s.coordinator.invalidateProjectSource('project', { replaceUsage: true });
  const old = superseded(s);
  const gate = s.hold();
  const running = s.coordinator.runPendingUsageReplacements();
  await until(() => s.coordinator.isBusy());
  s.coordinator.invalidateProjectSource('project', { replaceUsage: true });
  s.coordinator.invalidateProjectSource('project', { replaceUsage: true });
  const latest = superseded(s);
  gate.resolve();
  await running;
  await until(() => terminals(s, latest.attemptId).length === 1);
  assert.equal(terminals(s, old.attemptId).length, 0);
  assert.equal(terminals(s, latest.attemptId)[0].status, 'usage-result');
  assert.equal(s.discoveries, 9, 'initial, interrupted replacement and latest replacement only');
});

for (const boundary of ['queued', 'controller lookup', 'scan']) {
  test(`stopping background work during ${boundary} ends the replacement with a correlated error`, async t => {
    const s = await visible(t);
    s.coordinator.invalidateProjectSource('project', { replaceUsage: true });
    const replacement = superseded(s);
    let running;
    if (boundary === 'controller lookup') {
      const gate = deferred();
      s.coordinator.options.ensureController = async () => { await gate.promise; return s.controller; };
      running = s.coordinator.runPendingUsageReplacements();
      s.coordinator.stopBackground();
      gate.resolve();
    } else if (boundary === 'scan') {
      const gate = s.hold();
      running = s.coordinator.runPendingUsageReplacements();
      await until(() => s.coordinator.isBusy());
      s.coordinator.stopBackground();
      gate.resolve();
    } else s.coordinator.stopBackground();
    await running;
    await s.coordinator.runPendingUsageReplacements();
    assert.equal(terminals(s, replacement.attemptId).length, 1);
    assert.equal(terminals(s, replacement.attemptId)[0].error.code, 'USAGE_UNAVAILABLE');
  });
}

test('a failed replacement scan reports its failure exactly once', async t => {
  const s = await visible(t);
  const startScan = s.coordinator.startScan.bind(s.coordinator);
  s.coordinator.startScan = input => {
    const scan = startScan(input);
    scan.promise = scan.promise.then(() => { throw new Error('scan failed'); });
    return scan;
  };
  s.coordinator.invalidateProjectSource('project', { replaceUsage: true });
  const replacement = superseded(s);
  await s.coordinator.runPendingUsageReplacements();
  assert.equal(terminals(s, replacement.attemptId).length, 1);
  assert.equal(terminals(s, replacement.attemptId)[0].error.message, 'scan failed');
});

for (const unavailable of ['controller', 'package', 'reload']) {
  test(`an unavailable ${unavailable} ends queued replacement ownership`, async t => {
    const s = await visible(t);
    s.coordinator.invalidateProjectSource('project', { replaceUsage: true, waitForReload: unavailable === 'reload' });
    const replacement = superseded(s);
    if (unavailable === 'controller') s.coordinator.options.ensureController = async () => undefined;
    if (unavailable === 'package') s.controller.lastResultRows = () => [];
    if (unavailable === 'reload') s.coordinator.finishSourceReload('project', s.coordinator.sourceReloadToken('project'),
      { code: 'LOAD_FAILED', message: 'Could not load project data.' });
    await s.coordinator.runPendingUsageReplacements();
    assert.equal(terminals(s, replacement.attemptId).length, 1);
    assert.equal(terminals(s, replacement.attemptId)[0].status, 'usage-error');
  });
}

test('a project switch during replacement cannot publish over usage from the new project', async t => {
  const s = await visible(t);
  s.coordinator.invalidateProjectSource('project', { replaceUsage: true });
  const replacement = superseded(s);
  const gate = s.hold();
  const running = s.coordinator.runPendingUsageReplacements();
  await until(() => s.coordinator.isBusy());
  s.coordinator.invalidateProjectSource('project');
  s.switchProject();
  gate.resolve();
  await running;
  await until(() => !s.coordinator.isBusy());
  await s.coordinator.handleWhereUsed(s.request());
  const result = s.messages.findLast(m => m.status === 'usage-result');
  assert.equal(result.projectId, dashboardProjectId('other-project'));
  s.coordinator.invalidateProjectSource('project');
  assert.equal(s.messages.findLast(m => m.status === 'usage-result'), result);
  assert.equal(terminals(s, replacement.attemptId).length, 1);
  assert.equal(terminals(s, replacement.attemptId)[0].error.code, 'STALE_SOURCE');
});

test('a completed replacement remains reusable after its dialog session was abandoned', async t => {
  const s = await visible(t);
  s.coordinator.invalidateProjectSource('project', { replaceUsage: true });
  await s.coordinator.runPendingUsageReplacements();
  const count = s.discoveries;
  await s.coordinator.handleWhereUsed(s.request('react', 'new-dialog'));
  assert.equal(s.discoveries, count);
  const result = s.messages.findLast(m => m.status === 'usage-result');
  assert.equal(result.sessionId, 'new-dialog');
  assert.equal(result.analysis.fromCache, true);
});

test('reopened Manage receives its own terminal reply when a save interrupts cache proof validation during Reanalyze', async t => {
  const s = await visible(t);
  const cached = s.messages.findLast(m => m.status === 'usage-result').analysis.result;
  const proofStarted = deferred();
  const proofGate = deferred();
  t.after(() => proofGate.resolve());
  retainOutsideConfigProof(cached, new OutsideConfigProof(async () => {
    proofStarted.resolve();
    await proofGate.promise;
    return true;
  }));
  const scanGate = s.hold();
  const reanalyzeRequest = s.request();
  const reanalyze = s.coordinator.handleWhereUsed(reanalyzeRequest, true);
  await until(() => s.coordinator.isBusy());
  // Closing Manage has no host cancellation; reopening starts a new correlated request.
  const reopenedRequest = s.request('react', 'reopened-dialog');
  const reopened = s.coordinator.handleWhereUsed(reopenedRequest);
  await proofStarted.promise;
  s.coordinator.invalidateProjectSource('project', { replaceUsage: true });
  const replacement = superseded(s);
  assert.equal(replacement.sessionId, reanalyzeRequest.sessionId);
  assert.equal(replacement.supersededAttemptId, reanalyzeRequest.attemptId);
  proofGate.resolve();
  await reopened;
  const replies = terminals(s, reopenedRequest.attemptId);
  assert.equal(replies.length, 1, 'cache validation must settle even though the running scan owned publication');
  assert.equal(replies[0].sessionId, 'reopened-dialog');
  assert.equal(replies[0].generation, 0);
  assert.equal(replies[0].error.code, 'STALE_SOURCE');
  // Its terminal reply must preserve the replacement's visibility and queued work.
  s.coordinator.invalidateProjectSource('project', { replaceUsage: true });
  const latest = superseded(s);
  assert.notEqual(latest.attemptId, replacement.attemptId);
  assert.equal(latest.supersededAttemptId, replacement.attemptId);
  scanGate.resolve();
  await reanalyze;
  await until(() => terminals(s, latest.attemptId).length === 1);
  assert.equal(terminals(s, latest.attemptId)[0].status, 'usage-result');
  assert.equal(terminals(s, reopenedRequest.attemptId).length, 1);
});

test('real source and manifest watchers share replacement ownership and scan only the reloaded manifest', async t => {
  const s = await panel(t);
  await s.prepared(); s.gate.resolve(); await s.ready();
  await until(() => s.posted.some(m => m.status === 'cleanup-result'));
  const usage = s.current.usageCoordinator;
  await usage.handleWhereUsed({ package: 'clean-pkg', sessionId: 'dialog', attemptId: 'initial' });
  const sourceWatcher = s.watchers.findLast(w => w.glob === USAGE_FILE_WATCH_GLOB);
  const manifestWatcher = s.watchers.findLast(w => w.request?.files.includes(path.join(s.root, 'a/package.json')));
  let reads = 0;
  const gate = deferred();
  const loadProject = s.current.reloadSource.loadProject;
  s.current.reloadSource.loadProject = async candidate => { reads++; await gate.promise; return loadProject(candidate); };
  const nextManifest = JSON.stringify({ ...JSON.parse(manifest), scripts: { test: 'clean-pkg' } });
  await writeFile(path.join(s.root, 'a/package.json'), nextManifest);
  sourceWatcher.listener(path.join(s.root, 'a/package.json'));
  manifestWatcher.listener(path.join(s.root, 'a/package.json'));
  sourceWatcher.listener(path.join(s.root, 'a/package.json'));
  const replacement = s.posted.findLast(m => m.status === 'usage-superseded');
  const flush = s.current.fileChangeCoordinator.flush();
  await until(() => reads === 1);
  await usage.runPendingUsageReplacements();
  assert.ok(!s.posted.some(m => m.status === 'usage-result' && m.attemptId === replacement.attemptId));
  gate.resolve(); await flush;
  await until(() => s.posted.some(m => m.status === 'usage-result' && m.attemptId === replacement.attemptId));
  const result = s.posted.find(m => m.status === 'usage-result' && m.attemptId === replacement.attemptId);
  assert.ok(result.analysis.result.references.some(reference => reference.kind === 'script'));
  assert.equal(s.posted.filter(m => m.status === 'usage-result' && m.attemptId === replacement.attemptId).length, 1);
});

test('a manual reload failure ends the replacement whose queued watcher reload it superseded', async t => {
  const s = await panel(t);
  await s.prepared(); s.gate.resolve(); await s.ready();
  await until(() => s.posted.some(m => m.status === 'cleanup-result'));
  await s.current.usageCoordinator.handleWhereUsed({ package: 'clean-pkg', sessionId: 'dialog', attemptId: 'initial' });
  await writeFile(path.join(s.root, 'a/package.json'), '{');
  s.watchers.findLast(w => w.request?.files.includes(path.join(s.root, 'a/package.json'))).listener(path.join(s.root, 'a/package.json'));
  const replacement = s.posted.findLast(m => m.status === 'usage-superseded');
  await s.refresh();
  const terminal = s.posted.filter(m => m.status === 'usage-error' && m.attemptId === replacement.attemptId);
  assert.equal(terminal.length, 1);
  assert.equal(terminal[0].projectId, replacement.projectId);
  assert.equal(terminal[0].generation, replacement.generation);
});

test('a controller snapshot replaced during a scan cannot publish usage from its old manifest', async t => {
  const s = await visible(t);
  s.coordinator.invalidateProjectSource('project', { replaceUsage: true });
  const replacement = superseded(s);
  const gate = s.hold();
  const running = s.coordinator.runPendingUsageReplacements();
  await until(() => s.coordinator.isBusy());
  s.controller.upgradeSource = { ...s.controller.upgradeSource,
    manifestText: JSON.stringify({ dependencies: { react: '*', lodash: '*' }, scripts: { test: 'react' } }) };
  gate.resolve(); await running;
  const latest = superseded(s);
  assert.equal(latest.supersededAttemptId, replacement.attemptId);
  assert.ok(latest.generation > replacement.generation);
  assert.equal(terminals(s, replacement.attemptId).length, 0);
  await until(() => terminals(s, latest.attemptId).length === 1);
  const result = terminals(s, latest.attemptId)[0];
  assert.equal(result.status, 'usage-result');
  assert.ok(result.analysis.result.references.some(reference => reference.kind === 'script'));
});

test('consecutive stale scans exhaust one visible request retry budget with a correlated real error', async t => {
  const s = await visible(t);
  const startScan = s.coordinator.startScan.bind(s.coordinator);
  let scans = 0;
  s.coordinator.startScan = input => {
    const scan = startScan(input);
    scan.promise = scan.promise.then(results => {
      // Change the controller without a watcher, just as a concurrent reload can.
      s.controller.upgradeSource.manifestText += ' ';
      scans++;
      assert.ok(scans <= 4, 'staleness must not create unbounded replacements');
      return results;
    });
    return scan;
  };
  s.coordinator.invalidateProjectSource('project', { replaceUsage: true });
  await s.coordinator.runPendingUsageReplacements();
  await until(() => s.messages.some(m => m.status === 'usage-error'));
  const latest = superseded(s), replies = terminals(s, latest.attemptId);
  assert.equal(scans, 4);
  assert.equal(replies.length, 1);
  assert.equal(replies[0].error.code, 'USAGE_SOURCE_UNSTABLE');
  assert.equal(replies[0].generation, latest.generation);
  assert.equal(replies[0].sessionId, latest.sessionId);
  assert.equal(s.messages.some(m => m.status === 'usage-error' && m.error.code === 'STALE_SOURCE'), false);
});
