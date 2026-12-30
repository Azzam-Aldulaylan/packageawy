import { USAGE_FILE_WATCH_GLOB } from '../out/host/usage/workspaceFiles.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { appHarness } from './helpers/app-harness.mjs';
import { requestClock } from './helpers/request-clock.mjs';
import { panel, until, deferred } from './helpers/dashboard-startup.mjs';
import { requestHistory } from '../out/host/requestContext.js';
import { isHostToWebviewMessage, isWebviewToHostMessage, REPLY_FLOWS } from '../out/host/webviewProtocol.js';
import { build } from 'esbuild';
import { createRequire } from 'node:module';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

const overviewBundle = await build({ entryPoints: ['webview/src/components/OverviewPanel.tsx'],
  bundle: true, write: false, platform: 'node', format: 'cjs', packages: 'external', jsx: 'automatic' });
const overviewModule = { exports: {} };
new Function('require', 'module', 'exports', overviewBundle.outputFiles[0].text)(
  createRequire(import.meta.url), overviewModule, overviewModule.exports);
const overview = s => renderToStaticMarkup(createElement(overviewModule.exports.OverviewPanel, {
  ...manage(s), actionsDisabled: false, upgradeDisabled: false, updateResolutionAvailable: true, advisoriesAvailable: true,
}));

const manage = s => s.view.find('ManageDependencyModal')?.props;
const notice = s => s.view.find('ReadRequestNotice')?.props ?? s.view.elements().find(e => e.props?.requestNotice)?.props.requestNotice.props;
const attempt = (s, type) => s.view.sent.findLast(m => m.type === type);
const queries = s => s.view.sent.filter(m => m.type === 'query-operation-status');

function usageProgress(s) {
  const m = s.held.find(m => m.status === 'usage-result' || m.status === 'usage-analyzing');
  return { status: 'usage-analyzing', package: m.package, projectId: m.projectId, sessionId: m.sessionId,
    attemptId: m.attemptId, generation: m.generation, delivery: m.delivery };
}

async function connected(t, { loading = false, projects = ['a'] } = {}) {
  const clock = requestClock(), drops = new Set(loading ? ['dashboard'] : []), held = [], queue = [];
  let receive;
  const drain = () => { while (receive && queue.length) receive(queue.shift()); };
  const view = appHarness(t, { ...clock.options, postMessage(message) {
    assert.ok(isWebviewToHostMessage(message)); queue.push(message); queueMicrotask(drain);
  } });
  const s = await panel(t, { projects, onMessage(message) {
    assert.ok(isHostToWebviewMessage(message));
    if (message.delivery?.kind === 'reply' && drops.has(message.delivery.context.family)) held.push(message);
    else view.event(message);
  } });
  s.platform.log = () => {}; s.platform.showErrorMessage = () => {}; s.platform.showWarningMessage = () => {};
  await s.prepared(); s.gate.resolve(); receive = s.receive; drain();
  try { await until(() => s.posted.some(m => ['ready', 'partial-error'].includes(m.status) && m.delivery?.context?.action === 'ready')); }
  catch (error) { error.message += JSON.stringify({ sent: view.sent, posted: s.posted.map(m => [m.status,m.delivery]) }); throw error; }
  if (!loading) await until(() => view.find('Dashboard') && s.posted.some(m => m.status === 'cleanup-result'));
  const rawId = s.current.selectedProject.id, wireId = createHash('sha256').update(rawId).digest('hex');
  assert.notEqual(rawId, wireId); assert.equal(s.snapshots().at(-1).data.project.id, wireId);
  return { ...s, view, clock, drops, held, rawId, wireId,
    advance(ms) { clock.advance(ms); view.render(); },
    openManage() { view.find('Dashboard').props.onOpenManage('clean-pkg'); view.render(); },
    openBulk() { view.find('Dashboard').props.onOpenBulkActions(); view.render(); },
    async lost(type, status) {
      await until(() => attempt({ view }, type));
      const request = attempt({ view }, type);
      // Progress can arrive before the result needed by timeout/history assertions.
      await until(() => held.some(m => m.delivery.context.id === request.request.id &&
        (status ? m.status === status : REPLY_FLOWS[m.delivery.context.family].terminal.includes(m.status) ||
          ['display-unavailable', 'stale-session', 'request-rejected'].includes(m.status))));
      return request;
    },
  };
}
function assertUnavailable(s, family) {
  assert.ok(notice(s)?.reads.some(read => read.context.family === family), `unavailable ${family}`);
  assert.equal(s.view.sent.some(m => m.type === 'unhandled-host-message'), false);
}
function retry(s, family) {
  const props = notice(s), read = props.reads.find(read => read.context.family === family);
  props.retry(read); s.view.render();
}
function noCancelSince(s, start) {
  assert.deepEqual(s.view.sent.slice(start).filter(m => m.type.startsWith('cancel-')), []);
}

for (const ending of ['result', 'real error', 'silence']) test(`owned STALE_SOURCE keeps Checking usage until replacement ${ending}`, async t => {
  const s = await connected(t); s.openManage(); await until(() => manage(s)?.usage.phase === 'done');
  const coordinator = s.current.usageCoordinator, gate = deferred(); t.after(() => gate.resolve());
  const findFiles = s.platform.findFiles;
  s.platform.findFiles = async search => { await gate.promise; return findFiles(search); };
  // Keep the replacement queued so the interrupted attempt's display is observable.
  coordinator.options.isUpgradeBusy = () => true;
  manage(s).onReanalyzeUsage('clean-pkg'); s.view.render();
  await until(() => coordinator.isBusy());
  const request = attempt(s, 'reanalyze-usage');
  // A reload updates the controller while the owned source scan is in flight.
  const source = s.current.controller.options;
  source.manifestText = JSON.stringify({ ...JSON.parse(source.manifestText), scripts: { test: 'clean-pkg' } });
  gate.resolve();
  await until(() => s.posted.some(m => m.supersededAttemptId === request.attemptId ||
    m.status === 'usage-error' && m.attemptId === request.attemptId));
  assert.equal(manage(s).usage.phase, 'analyzing');
  assert.match(overview(s), /Checking usage…/);
  assert.doesNotMatch(overview(s), /Usage check failed/);
  const replacement = s.posted.findLast(m => m.status === 'usage-superseded');
  assert.ok(replacement);
  assert.equal(replacement.supersededAttemptId, request.attemptId);
  assert.ok(replacement.generation > s.posted.findLast(m => m.status === 'usage-analyzing').generation);
  assert.equal(s.posted.some(m => m.status === 'usage-error' && m.attemptId === request.attemptId), false);
  if (ending === 'silence') {
    s.advance(45_000); assertUnavailable(s, 'usage');
    assert.equal(manage(s).usage.phase, 'error');
    assert.equal(manage(s).usage.message, 'Not available right now');
    assert.doesNotMatch(overview(s), /Checking usage…/);
    return;
  }
  if (ending === 'real error') coordinator.options.ensureController = async () => { throw new Error('Cannot read project files.'); };
  coordinator.options.isUpgradeBusy = () => false;
  await coordinator.runPendingUsageReplacements();
  await until(() => manage(s).usage.phase !== 'analyzing');
  const terminal = s.posted.findLast(m => m.attemptId === replacement.attemptId && ['usage-result', 'usage-error'].includes(m.status));
  assert.equal(terminal.generation, replacement.generation);
  if (ending === 'result') {
    assert.equal(manage(s).usage.phase, 'done');
    assert.ok(manage(s).usage.result.references.some(reference => reference.kind === 'script'));
    assert.equal(terminal.status, 'usage-result');
    assert.doesNotMatch(overview(s), /Checking usage…|Usage check failed/);
  } else {
    assert.equal(terminal.status, 'usage-error');
    assert.notEqual(terminal.error.code, 'STALE_SOURCE');
    assert.equal(manage(s).usage.message, 'Cannot read project files.');
    assert.match(overview(s), /Usage check failed/);
  }
  s.advance(60_000); assert.equal(notice(s), undefined);
});

// Concurrent controller reloads can make each completed scan stale without a watcher.
// A finite source of churn also makes these tests terminate if the retry bound is removed.
function staleUsageScans(s) {
  const coordinator = s.current.usageCoordinator;
  const startScan = coordinator.startScan.bind(coordinator);
  const state = { remaining: 0, scans: 0 };
  coordinator.startScan = input => {
    const scan = startScan(input);
    scan.promise = scan.promise.then(results => {
      state.scans++;
      if (state.remaining > 0) {
        state.remaining--;
        s.current.controller.options.manifestText += ' ';
      }
      return results;
    });
    return scan;
  };
  return state;
}

for (const initial of ['user request', 'replacement']) test(`repeated STALE_SOURCE from a ${initial} ends with one correlated visible error and a fresh request resets the budget`, async t => {
  const s = await connected(t); s.openManage(); await until(() => manage(s)?.usage.phase === 'done');
  const churn = staleUsageScans(s), coordinator = s.current.usageCoordinator;
  const run = async fresh => {
    const start = s.posted.length;
    churn.scans = 0; churn.remaining = 8;
    if (fresh) { manage(s).onReanalyzeUsage('clean-pkg'); s.view.render(); }
    else coordinator.invalidateProjectSource(s.rawId, { replaceUsage: true });
    await coordinator.runPendingUsageReplacements();
    await until(() => manage(s).usage.phase === 'error' ||
      s.posted.slice(start).some(m => m.status === 'usage-result'));
    const messages = s.posted.slice(start);
    const errors = messages.filter(m => m.status === 'usage-error');
    assert.equal(churn.scans, 4, 'one request permits three retries across all replacements');
    assert.equal(errors.length, 1);
    const terminal = errors[0], replacement = messages.findLast(m => m.status === 'usage-superseded');
    assert.equal(terminal.error.code, 'USAGE_SOURCE_UNSTABLE');
    for (const field of ['projectId', 'sessionId', 'attemptId', 'generation']) {
      assert.equal(terminal[field], replacement[field], field);
    }
    assert.equal(requestHistory.facts(replacement.attemptId, 'read-only').outcome, 'answered');
    assert.equal(manage(s).usage.phase, 'error');
    assert.equal(manage(s).usage.message, terminal.error.message);
    assert.doesNotMatch(terminal.error.message, /—/);
    assert.match(overview(s), /Usage check failed/);
    assert.doesNotMatch(overview(s), /Checking usage…/);
    await coordinator.runPendingUsageReplacements();
    s.advance(60_000);
    assert.equal(s.posted.slice(start).filter(m => m.status === 'usage-error').length, 1);
    assert.equal(notice(s), undefined);
  };
  await run(initial === 'user request');
  await run(true);
});

test('a successful replacement resets the stale retry budget for the next visible check', async t => {
  const s = await connected(t); s.openManage(); await until(() => manage(s)?.usage.phase === 'done');
  const churn = staleUsageScans(s), coordinator = s.current.usageCoordinator;
  for (let check = 0; check < 2; check++) {
    const start = s.posted.length;
    churn.scans = 0; churn.remaining = 3;
    coordinator.invalidateProjectSource(s.rawId, { replaceUsage: true });
    assert.match(overview(s), /Checking usage…/);
    await coordinator.runPendingUsageReplacements();
    await until(() => manage(s).usage.phase !== 'analyzing');
    assert.equal(churn.scans, 4, `check ${check + 1} gets the full retry budget`);
    assert.equal(manage(s).usage.phase, 'done');
    const messages = s.posted.slice(start), replacement = messages.findLast(m => m.status === 'usage-superseded');
    assert.equal(messages.filter(m => m.status === 'usage-error').length, 0);
    const result = messages.findLast(m => m.status === 'usage-result');
    assert.equal(result.attemptId, replacement.attemptId);
    assert.equal(result.generation, replacement.generation);
    assert.doesNotMatch(overview(s), /Checking usage…|Usage check failed/);
  }
});

test('a delayed first supersession preserves the foreground transport request lifetime across replacements', async t => {
  const s = await connected(t); s.openManage(); await until(() => manage(s)?.usage.phase === 'done');
  const coordinator = s.current.usageCoordinator, gate = deferred(); t.after(() => gate.resolve());
  const findFiles = s.platform.findFiles;
  s.platform.findFiles = async search => { await gate.promise; return findFiles(search); };
  coordinator.options.isUpgradeBusy = () => true;
  manage(s).onReanalyzeUsage('clean-pkg'); s.view.render();
  const request = attempt(s, 'reanalyze-usage');
  assert.notEqual(request.request.id, request.attemptId);
  await until(() => s.posted.some(m => m.status === 'usage-analyzing' && m.attemptId === request.attemptId));
  const progress = s.posted.findLast(m => m.status === 'usage-analyzing' && m.attemptId === request.attemptId);
  assert.equal(progress.delivery.context.id, request.request.id);
  // Keep the original request alive without replacing it until 580 seconds.
  for (let elapsed = 20_000; elapsed <= 580_000; elapsed += 20_000) {
    s.advance(20_000); s.view.event(progress);
    assert.equal(manage(s).usage.phase, 'analyzing');
    assert.equal(notice(s), undefined);
  }
  coordinator.invalidateProjectSource(s.rawId, { replaceUsage: true });
  const first = s.posted.findLast(m => m.status === 'usage-superseded');
  assert.equal(first.supersededAttemptId, request.attemptId);
  s.advance(10_000);
  coordinator.invalidateProjectSource(s.rawId, { replaceUsage: true });
  const latest = s.posted.findLast(m => m.status === 'usage-superseded');
  assert.equal(latest.supersededAttemptId, first.attemptId);
  s.advance(9_999);
  assert.equal(manage(s).usage.phase, 'analyzing');
  assert.match(overview(s), /Checking usage…/);
  assert.equal(notice(s), undefined);
  s.advance(1);
  assertUnavailable(s, 'usage');
  assert.equal(notice(s).reads.find(read => read.context.family === 'usage').context.id, latest.attemptId);
  assert.equal(manage(s).usage.phase, 'error');
  assert.equal(manage(s).usage.message, 'Not available right now');
  assert.doesNotMatch(overview(s), /Checking usage…/);
});

test('continuous source supersession cannot renew the visible usage lifetime', async t => {
  const s = await connected(t); s.openManage(); await until(() => manage(s)?.usage.phase === 'done');
  const coordinator = s.current.usageCoordinator;
  coordinator.options.isUpgradeBusy = () => true;
  coordinator.invalidateProjectSource(s.rawId, { replaceUsage: true });
  for (let elapsed = 20_000; elapsed < 600_000; elapsed += 20_000) {
    s.advance(20_000);
    coordinator.invalidateProjectSource(s.rawId, { replaceUsage: true });
    assert.equal(manage(s).usage.phase, 'analyzing');
    assert.equal(notice(s), undefined);
  }
  s.advance(20_000);
  assertUnavailable(s, 'usage');
  assert.equal(manage(s).usage.phase, 'error');
  assert.doesNotMatch(overview(s), /Checking usage…/);
  coordinator.invalidateProjectSource(s.rawId, { replaceUsage: true });
  assert.equal(manage(s).usage.phase, 'error', 'later replacements cannot resurrect an expired wait');
});

for (const loading of [true, false]) test(`${loading ? 'initial loading' : 'refresh'} silence ends locally and Retry gets a fresh attempt`, async t => {
  const s = await connected(t, { loading });
  s.drops.add('dashboard');
  if (!loading) { s.view.find('Dashboard').props.onRefresh(); s.view.render(); }
  const type = loading ? 'ready' : 'refresh', old = await s.lost(type), start = s.view.sent.length;
  s.advance(44_000); assert.equal(notice(s), undefined);
  s.advance(1_000); assertUnavailable(s, 'dashboard'); noCancelSince(s, start);
  if (!loading) assert.equal(s.view.find('Dashboard').props.refreshStopped, true);
  s.drops.delete('dashboard'); retry(s, 'dashboard');
  assert.notEqual(attempt(s, type).request.id, old.request.id);
  await until(() => s.view.find('Dashboard') && !s.view.find('Dashboard').props.refreshStopped);
  const current = s.view.find('Dashboard').props.data;
  for (const message of s.held) s.view.event(message);
  assert.equal(s.view.find('Dashboard').props.data, current);
});

const flows = [
  { family: 'upgrade-targets', type: 'load-upgrade-targets', start: s => s.openManage(), done: s => manage(s).upgrade.targetState.phase === 'error' },
  { family: 'upgrade-analysis', type: 'upgrade', start: s => { manage(s).upgrade.onAnalyze('2.0.0'); s.view.render(); }, done: s => !manage(s).upgrade.analysis && !!manage(s).upgrade.error },
  { family: 'upgrade-analysis', type: 'bulk-upgrade', start: s => { s.openBulk(); s.view.find('ManageDependenciesModal').props.onBulkUpgrade([{ packageName: 'clean-pkg', targetVersion: '2.0.0', currentVersion: '1.0.0', major: true }]); s.view.render(); }, done: s => s.view.find('UpgradeAnalysisModal')?.props.error },
  { family: 'remove-analysis', type: 'bulk-remove', start: s => { s.openBulk(); s.view.find('ManageDependenciesModal').props.onBulkRemove(['clean-pkg'], new Map()); s.view.render(); }, done: s => !s.view.find('RemoveAnalysisModal') },
  { family: 'remediation-analysis', type: 'analyze-remediation', start: s => { manage(s).onAnalyzeRemediation('clean-pkg'); s.view.render(); }, done: s => manage(s).remediation.phase === 'error' },
  { family: 'usage', type: 'where-used', start: s => s.openManage(), done: s => manage(s).usage.phase === 'error' },
  { family: 'usage', type: 'reanalyze-usage', start: s => { manage(s).onReanalyzeUsage('clean-pkg'); s.view.render(); }, done: s => manage(s).usage.phase === 'error' },
  { family: 'cleanup', type: 'analyze-cleanup', start: s => { s.openBulk(); s.view.find('ManageDependenciesModal').props.onRecheckHealth(); s.view.render(); }, done: s => !s.view.find('Dashboard').props.cleanupChecking },
  { family: 'cleanup-metadata', type: 'analyze-smart-cleanup-metadata', start: s => { s.view.find('Dashboard').props.onOpenSmartCleanup(); s.view.render(); }, done: s => s.view.find('SmartCleanupWorkspace').props.state.phase !== 'analyzing' },
  { family: 'removal-impact', type: 'analyze-removal-impact', start: s => { s.openBulk(); s.view.find('ManageDependenciesModal').props.onAnalyzeRemovalImpact(['clean-pkg']); s.view.render(); }, done: s => s.view.find('ManageDependenciesModal').props.removalImpact.phase === 'error' },
];
for (const flow of flows) test(`lost ${flow.type} ends its real App wait and ignores its late terminal`, async t => {
  const s = await connected(t);
  if (!['load-upgrade-targets', 'where-used'].includes(flow.type)) {
    s.openManage(); await until(() => manage(s)?.usage.phase === 'done'); manage(s).onClose(); s.view.render();
    if (['upgrade', 'analyze-remediation', 'reanalyze-usage'].includes(flow.type)) { s.openManage(); await until(() => manage(s)?.usage.phase === 'done'); }
  }
  s.drops.add(flow.family); flow.start(s);
  const request = await s.lost(flow.type), start = s.view.sent.length;
  s.advance(45_000); assertUnavailable(s, flow.family); assert.ok(flow.done(s)); noCancelSince(s, start);
  assert.equal(requestHistory.facts(request.request.id, 'read-only', 'allowed').outcome, 'answered');
  const before = notice(s).reads[0];
  for (const message of s.held) s.view.event(message);
  assert.equal(notice(s).reads[0], before); assert.ok(flow.done(s));
  notice(s).close(before); s.view.render();
  assert.equal(notice(s), undefined); noCancelSince(s, start);
});

test('only same-attempt progress extends the 45 second deadline', async t => {
  const s = await connected(t); s.drops.add('usage'); s.openManage(); const request = await s.lost('where-used');
  const progress = usageProgress(s); assert.ok(isHostToWebviewMessage(progress));
  s.advance(40_000);
  s.view.event({ ...progress, delivery: { ...progress.delivery, context: { ...progress.delivery.context, id: 'unrelated-attempt' } } });
  s.view.event({ status: 'dependency-task', state: 'idle' });
  s.advance(4_000); assert.equal(notice(s), undefined);
  s.view.event(progress); s.advance(44_000); assert.equal(notice(s), undefined);
  s.advance(1_000); assertUnavailable(s, 'usage');
  assert.equal(attempt(s, 'where-used'), request, 'silence never starts another scan');
});

for (const host of ['vscode', 'jetbrains']) for (const frozen of [false, true]) test(`${host} visible sleep reconciles before timeout when monotonic time ${frozen ? 'freezes' : 'advances'}`, async t => {
  const s = await connected(t); s.platform.hostKind = host;
  const gate = deferred(); t.after(() => gate.resolve());
  const ensure = s.current.ensureController.bind(s.current);
  s.current.ensureController = async () => { await gate.promise; return ensure(); };
  s.openManage(); await until(() => attempt(s, 'where-used'));
  const request = attempt(s, 'where-used');
  s.clock.suspend(120_000, frozen ? 0 : 120_000); s.view.render();
  assert.equal(notice(s), undefined);
  await until(() => queries(s).some(query => query.operationId === request.request.id));
  const query = queries(s).find(query => query.operationId === request.request.id);
  await until(() => s.posted.some(m => m.status === 'operation-status' && m.operationId === request.request.id));
  assert.notEqual(query.request.id, request.request.id);
  assert.equal(s.posted.findLast(m => m.status === 'operation-status' && m.operationId === request.request.id).outcome, 'running');
  s.advance(44_000); assert.equal(notice(s), undefined);
  gate.resolve(); await until(() => manage(s)?.usage.phase === 'done');
});

for (const source of ['document', 'host']) test(`${source} hiding pauses timeouts and resumes with one query per pending request`, async t => {
  const s = await connected(t); s.drops.add('usage'); s.drops.add('operation-status'); s.openManage();
  const request = await s.lost('where-used');
  const visibility = value => source === 'document' ? s.view.visibility(value ? 'visible' : 'hidden') : s.view.event({ type: 'packageawy-visibility', visible: value });
  visibility(false); s.advance(120_000); assert.equal(notice(s), undefined); assert.equal(queries(s).length, 0);
  visibility(true); await until(() => queries(s).length > 0);
  assert.equal(queries(s).filter(q => q.operationId === request.request.id).length, 1);
  s.advance(14_000); assert.equal(notice(s), undefined);
  // Original progress never extends the independent reconciliation limit.
  s.view.event(usageProgress(s));
  s.advance(1_000); assertUnavailable(s, 'usage');
  const query = queries(s).find(q => q.operationId === request.request.id);
  await until(() => s.held.some(m => m.delivery.context.id === query.request.id));
  for (const m of s.held) s.view.event(m);
  assertUnavailable(s, 'usage');
});

test('retry during a real removal reservation shows correlated busy and never releases the earlier owner', async t => {
  const s = await connected(t); s.openBulk();
  const gate = deferred(); t.after(() => gate.resolve());
  const coordinator = s.current.upgradeCoordinator, load = coordinator.projectLoader;
  coordinator.projectLoader = async (...args) => { await gate.promise; return load(...args); };
  s.view.find('ManageDependenciesModal').props.onBulkRemove(['clean-pkg'], new Map()); s.view.render();
  await until(() => coordinator.pendingRemovalAnalysis?.handle);
  const old = attempt(s, 'bulk-remove'), owner = coordinator.pendingRemovalAnalysis.handle, start = s.view.sent.length;
  s.advance(45_000); assertUnavailable(s, 'remove-analysis'); assert.equal(coordinator.pendingRemovalAnalysis.handle, owner);
  retry(s, 'remove-analysis'); const current = attempt(s, 'bulk-remove'); assert.notEqual(current.request.id, old.request.id);
  await until(() => s.posted.some(m => m.status === 'remove-error' && m.delivery.context?.id === current.request.id));
  assert.equal(coordinator.pendingRemovalAnalysis.handle, owner);
  assert.equal(s.view.find('RemoveAnalysisModal'), undefined);
  assert.ok(s.view.elements().some(e => e.type?.name === 'StatusBanner' && JSON.stringify(e.props.children).includes('already in progress')));
  noCancelSince(s, start);
  gate.resolve(); await until(() => coordinator.pendingRemovalAnalysis === undefined);
  assert.equal(s.view.find('RemoveAnalysisModal'), undefined, 'late first analysis never reopens review');
});

test('Manage dismissal and project switch retire pending replies and timers', async t => {
  const s = await connected(t, { projects: ['a', 'b'] }); s.drops.add('usage'); s.openManage(); await s.lost('where-used');
  manage(s).onClose(); s.view.render(); const start = s.view.sent.length;
  s.advance(60_000); assert.equal(notice(s), undefined);
  for (const message of s.held) s.view.event(message);
  assert.equal(manage(s), undefined); noCancelSince(s, start);
  s.openManage(); await s.lost('where-used');
  await s.open('b'); await until(() => s.view.find('Dashboard')?.props.data.project.id !== s.wireId);
  s.advance(60_000); assert.equal(notice(s), undefined);
  for (const message of s.held) s.view.event(message);
  assert.equal(manage(s), undefined);
  s.view.unmount(); assert.equal(s.clock.timers, 0);
});

test('B1 host replacement silence ends locally and a late broadcast cannot overwrite manual retry', async t => {
  const s = await connected(t); s.openManage(); await until(() => manage(s)?.usage.phase === 'done');
  const source = path.join(s.root, 'a/index.js'); await writeFile(source, "import 'clean-pkg';\n");
  const delivered = [];
  // Stop only outbound delivery after host bookkeeping, retaining the actual replacement broadcast.
  const post = s.current.sink.postMessage;
  s.current.sink.postMessage = message => {
    if (message.status === 'usage-result') delivered.push(message);
    else post(message);
  };
  s.watchers.findLast(w => w.glob === USAGE_FILE_WATCH_GLOB).listener(source);
  await s.current.usageCoordinator.runPendingUsageReplacements();
  assert.equal(manage(s).usage.phase, 'analyzing');
  const start = s.view.sent.length;
  s.advance(45_000); assertUnavailable(s, 'usage'); assert.equal(manage(s).usage.phase, 'error'); noCancelSince(s, start);
  s.current.sink.postMessage = post;
  retry(s, 'usage'); await until(() => manage(s)?.usage.phase === 'done');
  const current = manage(s).usage;
  for (const message of delivered) post(message);
  assert.equal(manage(s).usage, current);
});

const remediationPlan = { analysisId: 'host-plan-evicted', rootPackage: 'clean-pkg', currentVersion: '1.0.0', outcome: 'full',
  explanation: 'A safe fix is available.', generatedAt: '2026-12-04T10:00:00.000Z', expiresAt: '2026-12-04T11:00:00.000Z',
  packageManager: 'npm', packageManagerVersion: null, lifecycleScriptsEnabled: false, directRootUnchanged: true,
  files: { manifestPath: 'package.json', lockfilePath: 'package-lock.json', manifestChanged: false, lockfileChanged: true },
  changes: [{ packageName: 'nested', fromVersions: ['1.0.0'], toVersions: ['1.0.1'], targeted: true, affectedPaths: [['clean-pkg', 'nested']] }],
  resolvedAdvisories: [{ advisoryId: 'GHSA-example', identifiers: ['GHSA-example'], title: 'Example', severity: 'high',
    flaggedPackage: 'nested', affectedPaths: [['clean-pkg', 'nested']] }],
  remainingAdvisories: [], introducedAdvisories: [], blockingReasons: [], verification: { configured: false, suggestedScriptNames: [] } };

test('lost B1 missing-plan retry ends its analysis owner and manual Retry can receive the real unavailable reply', async t => {
  const s = await connected(t); s.openManage(); await until(() => manage(s)?.usage.phase === 'done');
  s.current.sink.postMessage({ status: 'remediation-plan', package: 'clean-pkg', plan: remediationPlan });
  s.drops.add('remediation-analysis'); manage(s).onRetryRemediation(remediationPlan.analysisId); s.view.render();
  const old = await s.lost('retry-remediation'), start = s.view.sent.length;
  s.advance(45_000); assertUnavailable(s, 'remediation-analysis'); assert.equal(manage(s).remediation.phase, 'error');
  s.drops.delete('remediation-analysis'); retry(s, 'remediation-analysis');
  const current = attempt(s, 'retry-remediation'); assert.notEqual(current.request.id, old.request.id);
  await until(() => s.posted.some(m => m.status === 'remediation-unavailable' && m.delivery.context.id === current.request.id));
  assert.equal(manage(s).remediation.phase, 'error'); assert.match(manage(s).remediation.message, /Check it again/);
  const state = manage(s).remediation;
  for (const message of s.held) s.view.event(message);
  assert.equal(manage(s).remediation, state); noCancelSince(s, start);
});

test('enrichment silence ends the existing retry reducer and preserves the applied change', async t => {
  const s = await connected(t); s.openManage(); await until(() => manage(s)?.usage.phase === 'done');
  const result = { package: 'clean-pkg', refreshId: 'host-refresh', application: 'applied', install: 'succeeded',
    verification: 'not-configured', refreshingDerivedData: true, checks: [],
    changes: [{ packageName: 'clean-pkg', previousVersion: '1.0.0', currentVersion: '1.0.1', requestedVersion: '1.0.1', declaredRange: '^1.0.1', classification: 'prod' }] };
  s.current.sink.postMessage({ status: 'upgrade-result', result });
  s.current.sink.postMessage({ status: 'upgrade-enrichment-result', package: 'clean-pkg', refreshId: 'host-refresh', outcome: 'failed', error: { code: 'NETWORK', message: 'Try again.' } });
  s.current.mutationEnrichment = { refreshId: 'host-refresh', packageName: 'clean-pkg', state: 'failed' };
  s.drops.add('enrichment'); manage(s).onRetryUpgradeEnrichment(); s.view.render();
  const old = await s.lost('retry-upgrade-enrichment'), start = s.view.sent.length;
  s.advance(45_000); assertUnavailable(s, 'enrichment');
  assert.equal(manage(s).upgradeEnrichment.phase, 'failed'); assert.equal(manage(s).upgradeResult.application, 'applied');
  assert.equal(manage(s).upgradeResult.refreshingDerivedData, false);
  s.drops.delete('enrichment'); retry(s, 'enrichment'); assert.notEqual(attempt(s, 'retry-upgrade-enrichment').request.id, old.request.id);
  await until(() => manage(s)?.upgradeEnrichment.phase !== 'retrying');
  const state = manage(s).upgradeEnrichment;
  for (const message of s.held) s.view.event(message);
  assert.equal(manage(s).upgradeEnrichment, state); noCancelSince(s, start);
});

for (const action of ['restore-smart-cleanup', 'inspect-recovery']) test(`${action} opening is bounded without invoking recovery or cancellation`, async t => {
  const s = await connected(t);
  s.drops.add('undo');
  if (action === 'restore-smart-cleanup') {
    s.current.sink.postMessage({ status: 'smart-cleanup-backups', entries: [{ analysisId: 'host-backup-evicted', label: 'Project', operation: 'removal' }] });
    s.view.elements().find(e => e.props?.value?.review).props.value.review('host-backup-evicted');
  } else {
    s.current.sink.postMessage({ status: 'recovery', recovery: { state: 'blocked', message: 'Review recovery.', files: [], claim: null, canApply: false, canDismiss: false } });
    s.view.elements().find(e => e.props?.value?.openRecovery).props.value.openRecovery();
  }
  s.view.render(); const old = await s.lost(action), start = s.view.sent.length;
  s.advance(45_000); assertUnavailable(s, 'undo');
  const undo = s.view.elements().find(e => e.props?.value?.review)?.props.value;
  if (undo) assert.equal(undo.openingId, null);
  assert.equal(s.view.find('DisplayUnavailableReview'), undefined);
  s.drops.delete('undo'); retry(s, 'undo'); assert.notEqual(attempt(s, action).request.id, old.request.id);
  await until(() => s.posted.some(m => m.delivery?.context?.id === attempt(s, action).request.id));
  for (const message of s.held) s.view.event(message);
  assert.equal(s.view.find('DisplayUnavailableReview'), undefined);
  assert.equal(s.view.sent.slice(start).some(m => ['start-recovery', 'apply-recovery', 'dismiss-recovery'].includes(m.type)), false);
  noCancelSince(s, start);
});

test('Smart Cleanup usage and removal preparation have independent deadlines and fresh manual retries', async t => {
  const s = await connected(t);
  const source = path.join(s.root, 'a/index.js'); await writeFile(source, 'export const value = 1;\n');
  s.watchers.findLast(w => w.glob === USAGE_FILE_WATCH_GLOB).listener(source);
  const get = s.current.httpClient.get;
  s.current.httpClient.get = async (url, ...args) => url.endsWith('/clean-pkg/1.0.0')
    ? { status: 200, headers: {}, body: JSON.stringify({ name: 'clean-pkg', version: '1.0.0' }), wireBytes: 0 }
    : get(url, ...args);
  s.drops.add('cleanup');
  s.view.find('Dashboard').props.onOpenSmartCleanup(); s.view.render();
  const oldUsage = await s.lost('analyze-cleanup');
  await until(() => s.posted.some(m => m.status === 'smart-cleanup-metadata-result' && m.requestId === oldUsage.requestId));
  const start = s.view.sent.length;
  s.advance(45_000); assertUnavailable(s, 'cleanup'); assert.equal(s.view.find('SmartCleanupWorkspace').props.state.phase, 'failed');
  noCancelSince(s, start);
  s.drops.delete('cleanup'); retry(s, 'cleanup');
  assert.notEqual(attempt(s, 'analyze-cleanup').request.id, oldUsage.request.id);
  await until(() => ['ready', 'partial'].includes(s.view.find('SmartCleanupWorkspace').props.state.phase));
  const workspace = () => s.view.find('SmartCleanupWorkspace').props;
  const ids = workspace().state.plan.recommendations.filter(r => r.packageName === 'clean-pkg').map(r => r.id);
  assert.ok(ids.length);
  workspace().dispatch({ type: 'show-confirmation' }); s.view.render();
  s.drops.add('remove-analysis'); workspace().onPrepareRemoval(ids); s.view.render();
  const old = await s.lost('smart-cleanup-remove'), beforeTimeout = s.view.sent.length;
  s.advance(45_000); assertUnavailable(s, 'remove-analysis'); assert.equal(workspace().preflightBusy, false);
  assert.equal(workspace().state.message, 'Not available right now. No cleanup changes were made.');
  noCancelSince(s, beforeTimeout);
  s.drops.delete('remove-analysis'); retry(s, 'remove-analysis');
  const current = attempt(s, 'smart-cleanup-remove'); assert.notEqual(current.request.id, old.request.id);
  await until(() => workspace().removalPreflight !== null);
  const analysis = workspace().removalPreflight;
  for (const message of s.held) s.view.event(message);
  assert.equal(workspace().removalPreflight, analysis);
});

test('status history answered, unknown and invalid status displays all end reconciliation without replaying work', async t => {
  for (const kind of ['answered', 'unknown', 'malformed']) {
    const s = await connected(t); s.drops.add('usage'); s.openManage(); const old = await s.lost('where-used');
    if (kind === 'unknown') requestHistory.attempts.delete(old.request.id);
    if (kind === 'malformed') {
      const post = s.current.sink.postMessage;
      s.current.sink.postMessage = message => post(message.status === 'operation-status' ? { ...message, outcome: null } : message);
    }
    s.view.visibility('hidden'); s.advance(60_000); s.view.visibility('visible');
    await until(() => queries(s).length > 0 && notice(s));
    assertUnavailable(s, 'usage');
    assert.equal(s.view.sent.filter(m => m.type === 'where-used').length, 1);
    assert.equal(s.current.upgradeCoordinator.isMutationBusy(), false);
  }
});

test('publisher target progress does not finish upgrade analysis and retry preserves its earlier reservation', async t => {
  const s = await connected(t); s.openManage(); await until(() => manage(s)?.usage.phase === 'done');
  const gate = deferred(); t.after(() => gate.resolve());
  const coordinator = s.current.upgradeCoordinator, load = coordinator.projectLoader;
  let loading = false;
  coordinator.projectLoader = async (...args) => { loading = true; await gate.promise; return load(...args); };
  const target = s.view.find('Dashboard').props.data.rows[0].upgradeTo; assert.ok(target);
  await until(() => manage(s).upgrade.targetState.phase !== 'loading');
  manage(s).upgrade.onTargetChange(target); s.view.render();
  manage(s).upgrade.onAnalyze(target); s.view.render();
  await until(() => loading);
  const old = attempt(s, 'upgrade'), start = s.view.sent.length;
  assert.ok(s.posted.some(m => m.status === 'upgrade-targets' && m.delivery.context?.id === old.request.id));
  assert.equal(requestHistory.facts(old.request.id, 'read-only', 'blocked').outcome, 'running');
  assert.equal(manage(s).upgrade.analysis, null);
  const owner = coordinator.mutationLocks.holderOf(coordinator.requestMutationRoot()); assert.ok(owner);
  s.advance(45_000); assertUnavailable(s, 'upgrade-analysis');
  assert.equal(coordinator.mutationLocks.holderOf(coordinator.requestMutationRoot()), owner);
  manage(s).upgrade.onRefresh(); s.view.render(); const fresh = attempt(s, 'upgrade'); assert.notEqual(fresh.request.id, old.request.id);
  await until(() => s.posted.some(m => m.status === 'upgrade-error' && m.delivery.context?.id === fresh.request.id));
  assert.match(manage(s).upgrade.error, /already in progress/);
  assert.equal(coordinator.mutationLocks.holderOf(coordinator.requestMutationRoot()), owner);
  noCancelSince(s, start);
  const manifest = path.join(s.root, 'a/package.json');
  await writeFile(manifest, `${await readFile(manifest, 'utf8')}\n`);
  gate.resolve(); await until(() => coordinator.pendingAnalyzePackage === null);
  assert.equal(manage(s).upgrade.analysis, null);
  assert.match(manage(s).upgrade.error, /already in progress/);
});

test('completion and unmount cancel a queued resume query before transport posting', async t => {
  for (const ending of ['completion', 'unmount']) {
    const s = await connected(t); s.drops.add('usage'); s.openManage(); await s.lost('where-used');
    await until(() => manage(s).upgrade.targetState.phase !== 'loading');
    s.view.visibility('hidden'); s.view.visibility('visible');
    if (ending === 'completion') for (const message of s.held) s.view.event(message);
    else s.view.unmount();
    await Promise.resolve();
    assert.equal(queries(s).length, 0);
    s.advance(60_000); assert.equal(notice(s), undefined);
  }
});

test('closing recovery discovery retires its opening wait and a late real reply cannot reopen it', async t => {
  const s = await connected(t);
  s.current.sink.postMessage({ status: 'recovery', recovery: { state: 'blocked', message: 'Review recovery.', files: [], claim: null, canApply: false, canDismiss: false } });
  s.drops.add('undo');
  s.view.elements().find(e => e.props?.value?.openRecovery).props.value.openRecovery(); s.view.render();
  await s.lost('inspect-recovery');
  assert.ok(s.view.find('RecoveryScreen'));
  const start = s.view.sent.length;
  s.view.find('RecoveryScreen').props.close(); s.view.render();
  s.advance(60_000); assert.equal(notice(s), undefined); assert.equal(s.view.find('RecoveryScreen'), undefined);
  for (const message of s.held) s.view.event(message);
  assert.equal(s.view.find('RecoveryScreen'), undefined); noCancelSince(s, start);
});

for (const status of ['usage-analyzing', 'usage-result']) for (const elapsed of [600_000, 600_001]) test(`B1 ${status} at ${elapsed}ms cannot overwrite lifetime expiry while hidden or after resume`, async t => {
  const s = await connected(t); s.openManage(); await until(() => manage(s)?.usage.phase === 'done');
  const source = path.join(s.root, 'a/index.js'); await writeFile(source, "import 'clean-pkg';\n");
  const held = [], post = s.current.sink.postMessage;
  s.current.sink.postMessage = message => {
    if (message.status === 'usage-result') held.push(message);
    else post(message);
  };
  s.watchers.findLast(w => w.glob === USAGE_FILE_WATCH_GLOB).listener(source);
  await s.current.usageCoordinator.runPendingUsageReplacements();
  await until(() => held.some(message => message.status === 'usage-result'));
  const result = held.find(message => message.status === 'usage-result');
  assert.ok(result);
  const progress = { status: 'usage-analyzing', package: result.package, projectId: result.projectId,
    sessionId: result.sessionId, attemptId: result.attemptId, generation: result.generation };
  const late = status === 'usage-result' ? result : progress;
  assert.equal(manage(s).usage.phase, 'analyzing');
  const start = s.view.sent.length;
  s.view.visibility('hidden'); s.advance(elapsed);
  assert.equal(notice(s), undefined, 'hidden ticks leave the display pending until the late message');
  post(late);
  assert.equal(s.posted.at(-1).delivery.kind, 'broadcast');
  assertUnavailable(s, 'usage');
  assert.equal(manage(s).usage.phase, 'error');
  assert.equal(manage(s).usage.message, 'Not available right now');
  const current = manage(s).usage, expired = notice(s).reads[0];
  s.view.visibility('visible'); s.advance(60_000);
  post(progress); post(result);
  assert.equal(manage(s).usage, current); assert.equal(notice(s).reads[0], expired);
  assert.equal(queries(s).length, 0, 'the expired replacement has no pending reconciliation');
  noCancelSince(s, start);
});

test('a completed B1 replacement rejects delayed progress as well as duplicate terminal broadcasts', async t => {
  const s = await connected(t); s.openManage(); await until(() => manage(s)?.usage.phase === 'done');
  const source = path.join(s.root, 'a/index.js'); await writeFile(source, "import 'clean-pkg';\n");
  s.watchers.findLast(w => w.glob === USAGE_FILE_WATCH_GLOB).listener(source);
  await s.current.usageCoordinator.runPendingUsageReplacements();
  await until(() => manage(s).usage.phase === 'done');
  const result = s.posted.findLast(m => m.status === 'usage-result'), current = manage(s).usage;
  const progress = { status: 'usage-analyzing', package: result.package, projectId: result.projectId, sessionId: result.sessionId,
    attemptId: result.attemptId, generation: result.generation };
  s.current.sink.postMessage(progress); s.current.sink.postMessage(result);
  assert.equal(manage(s).usage, current);
  s.advance(60_000); assert.equal(notice(s), undefined);
});

test('a newer analysis retires an older enrichment retry and its late reply', async t => {
  const s = await connected(t); s.openManage(); await until(() => manage(s)?.usage.phase === 'done');
  const result = { package: 'clean-pkg', refreshId: 'old-refresh', application: 'applied', install: 'succeeded',
    verification: 'not-configured', refreshingDerivedData: true, checks: [],
    changes: [{ packageName: 'clean-pkg', previousVersion: '1.0.0', currentVersion: '1.0.1', requestedVersion: '1.0.1', declaredRange: '^1.0.1', classification: 'prod' }] };
  s.current.sink.postMessage({ status: 'upgrade-result', result });
  s.current.sink.postMessage({ status: 'upgrade-enrichment-result', package: 'clean-pkg', refreshId: 'old-refresh', outcome: 'failed', error: { code: 'NETWORK', message: 'Try again.' } });
  s.current.mutationEnrichment = { refreshId: 'old-refresh', packageName: 'clean-pkg', state: 'failed' };
  s.drops.add('enrichment'); manage(s).onRetryUpgradeEnrichment(); s.view.render(); await s.lost('retry-upgrade-enrichment');
  manage(s).upgrade.onAnalyze('2.0.0'); s.view.render();
  const request = attempt(s, 'upgrade');
  await until(() => s.posted.some(m => m.status === 'upgrade-error' && m.delivery.context?.id === request.request.id));
  s.advance(60_000); assert.equal(notice(s), undefined);
  const current = manage(s).upgrade;
  for (const message of s.held) s.view.event(message);
  assert.equal(manage(s).upgradeEnrichment, null); assert.equal(manage(s).upgrade.analysis, current.analysis);
  assert.equal(manage(s).upgrade.error, current.error);
});

for (const replacement of [false, true]) test(`${replacement ? 'replacement' : 'foreground'} usage timeout rejects delayed and later B1 supersession until manual retry`, async t => {
  const s = await connected(t); s.openManage(); await until(() => manage(s)?.usage.phase === 'done');
  const coordinator = s.current.usageCoordinator;
  let previous;
  if (replacement) {
    coordinator.invalidateProjectSource(s.rawId, { replaceUsage: true, waitForReload: true });
    previous = s.posted.findLast(m => m.status === 'usage-superseded');
  } else {
    s.drops.add('usage'); manage(s).onReanalyzeUsage('clean-pkg'); s.view.render();
    const request = await s.lost('reanalyze-usage', 'usage-result');
    previous = s.held.find(m => m.status === 'usage-result' && m.delivery.context.id === request.request.id);
  }
  s.advance(45_000); assertUnavailable(s, 'usage');
  const timedOut = notice(s).reads[0], current = manage(s).usage;
  s.current.sink.postMessage({ status: 'usage-superseded', package: previous.package,
    projectId: previous.projectId, sessionId: previous.sessionId, attemptId: 'delayed-replacement',
    supersededAttemptId: previous.attemptId, generation: previous.generation + 1 });
  assert.equal(notice(s).reads[0], timedOut); assert.equal(manage(s).usage, current);
  coordinator.invalidateProjectSource(s.rawId, { replaceUsage: true, waitForReload: true });
  coordinator.invalidateProjectSource(s.rawId, { replaceUsage: true, waitForReload: true });
  assert.equal(notice(s).reads[0], timedOut); assert.equal(manage(s).usage, current);
  s.drops.delete('usage'); retry(s, 'usage'); await until(() => manage(s).usage.phase === 'done');
  assert.equal(notice(s), undefined);
});

for (const stage of ['queued', 'running']) test(`B1 ${stage} replacement reconciles from real host history, and superseded generations settle`, async t => {
  const s = await connected(t); s.openManage(); await until(() => manage(s)?.usage.phase === 'done');
  const coordinator = s.current.usageCoordinator, gate = deferred(); t.after(() => gate.resolve());
  const ensure = coordinator.options.ensureController;
  let entered = false;
  coordinator.options.ensureController = async () => { entered = true; await gate.promise; return ensure(); };
  coordinator.invalidateProjectSource(s.rawId, { replaceUsage: true, waitForReload: stage === 'queued' });
  const first = s.posted.findLast(m => m.status === 'usage-superseded');
  let task;
  if (stage === 'running') { task = coordinator.runPendingUsageReplacements(); await until(() => entered); }
  assert.equal(requestHistory.facts(first.attemptId, 'read-only', 'allowed').outcome, 'running');
  s.view.visibility('hidden'); s.advance(60_000); s.view.visibility('visible');
  await until(() => s.posted.some(m => m.status === 'operation-status' && m.operationId === first.attemptId));
  assert.equal(notice(s), undefined); assert.equal(manage(s).usage.phase, 'analyzing');
  const status = s.posted.findLast(m => m.status === 'operation-status' && m.operationId === first.attemptId);
  assert.equal(status.outcome, 'running');
  coordinator.invalidateProjectSource(s.rawId, { replaceUsage: true, waitForReload: true });
  const newer = s.posted.findLast(m => m.status === 'usage-superseded');
  assert.notEqual(first.attemptId, newer.attemptId);
  assert.equal(requestHistory.facts(first.attemptId, 'read-only', 'allowed').outcome, 'answered');
  assert.equal(requestHistory.facts(newer.attemptId, 'read-only', 'allowed').outcome, 'running');
  gate.resolve(); await task;
  coordinator.finishSourceReload(s.rawId, coordinator.sourceReloadToken(s.rawId));
  await coordinator.runPendingUsageReplacements();
  await until(() => manage(s).usage.phase === 'done');
  assert.equal(requestHistory.facts(newer.attemptId, 'read-only', 'allowed').outcome, 'answered');
});

for (const source of ['document', 'host', 'sleep']) test(`cold initial loading reconciles its current ready attempt during ${source}`, async t => {
  const clock = requestClock(), gate = deferred(), queue = [];
  let receive;
  const drain = () => { while (receive && queue.length) receive(queue.shift()); };
  const view = appHarness(t, { ...clock.options, postMessage(message) { queue.push(message); queueMicrotask(drain); } });
  const s = await panel(t, { early: false, discover: () => gate.promise, onMessage: message => view.event(message) });
  t.after(() => gate.resolve()); s.gate.resolve(); receive = s.receive; drain();
  const ready = attempt({ view }, 'ready');
  await until(() => requestHistory.facts(ready.request.id, 'read-only', 'allowed').outcome === 'running');
  assert.equal(ready.request.epoch, 'awaiting-ready');
  assert.equal(view.find('Dashboard'), undefined);
  if (source === 'sleep') clock.suspend(60_000, 0);
  else {
    const visibility = value => source === 'document' ? view.visibility(value ? 'visible' : 'hidden') : view.event({ type: 'packageawy-visibility', visible: value });
    visibility(false); clock.advance(60_000); visibility(true);
  }
  view.render();
  await until(() => s.posted.some(m => m.status === 'operation-status' && m.operationId === ready.request.id));
  assert.equal(notice({ view }), undefined);
  assert.equal(s.posted.findLast(m => m.status === 'operation-status').outcome, 'running');
  assert.equal(s.posted.some(m => m.status === 'stale-session'), false);
  // The bootstrap exception cannot inspect another read or change admission.
  for (const [index, invalid] of [
    { type: 'query-operation-status', operationId: 'another-ready', operationKind: 'read-only' },
    { type: 'query-operation-status', operationId: ready.request.id, operationKind: 'change' },
    { type: 'refresh' },
  ].entries()) {
    const request = { id: `invalid-bootstrap-${source}-${index}`, epoch: 'awaiting-ready' };
    s.receive({ ...invalid, request });
    await until(() => s.posted.some(m => m.status === 'stale-session' && m.request.id === request.id));
  }
  clock.advance(44_000); view.render(); assert.equal(notice({ view }), undefined);
  gate.resolve(); await until(() => view.find('Dashboard'));
  assert.equal(view.sent.filter(m => m.type === 'ready').length, 1, 'reconciliation never replays the bootstrap');
});

test('real App accepts sequenced read liveness only for its current identity and ignores duplicates', async t => {
  const s = await connected(t); s.drops.add('usage'); s.openManage(); await s.lost('where-used');
  const progress = usageProgress(s), signal = { status: 'request-liveness', sequence: 3, delivery: progress.delivery };
  assert.ok(isHostToWebviewMessage(signal));
  s.advance(40_000); s.view.event(signal);
  s.advance(30_000);
  s.view.event(signal); s.view.event({ ...signal, sequence: 2 });
  for (const changed of [{ id: 'old-attempt' }, { epoch: 'old-epoch' }, { projectId: 'other-project' },
    { action: 'reanalyze-usage' }]) {
    s.view.event({ ...signal, sequence: 999, delivery: { ...signal.delivery, context: { ...signal.delivery.context, ...changed } } });
  }
  s.advance(14_000); assert.equal(notice(s), undefined);
  s.advance(1000); assertUnavailable(s, 'usage');
});

for (const delivery of ['dropped', 'delayed']) test(`pending ready rejects its original reply after a ${delivery} reconciliation passes 15 seconds`, async t => {
  const s = await connected(t, { loading: true });
  s.drops.add('operation-status');
  const request = attempt(s, 'ready');
  s.view.visibility('hidden'); s.advance(1_000); s.view.visibility('visible');
  await until(() => s.held.some(m => m.status === 'operation-status' && m.operationId === request.request.id));
  s.advance(15_000);
  assertUnavailable(s, 'dashboard');
  assert.equal(s.view.find('Dashboard'), undefined);
  assert.equal(s.view.elements().some(e => e.props?.tone === 'error' && e.props.children === 'Not available right now'), true);
  if (delivery === 'delayed') for (const message of s.held.filter(m => m.status === 'operation-status')) s.view.event(message);
  for (const message of s.held.filter(m => m.delivery.context.id === request.request.id)) s.view.event(message);
  assertUnavailable(s, 'dashboard');
  assert.equal(s.view.find('Dashboard'), undefined);
  assert.equal(s.view.sent.filter(m => m.type === 'ready').length, 1);
  noCancelSince(s, 0);
});
