import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { RequestHistory, RequestDelivery, requestHistory, beginOperation, settleOperation, withoutRequest, bindRequest } from '../out/host/requestContext.js';
import { DashboardPanel } from '../out/host/dashboardPanel.js';
import { ProjectMutationLocks, projectMutationLocks, canonicalProjectRoot } from '../out/host/projectMutationLock.js';
import { isHostToWebviewMessage, isWebviewToHostMessage, REQUEST_FAMILIES, REPLY_FLOWS } from '../out/host/webviewProtocol.js';
import { blocker, makeCoordinator, makeProject, review } from './helpers/removal-project.mjs';
import { appHarness } from './helpers/app-harness.mjs';
import { UsageAnalysisCoordinator } from '../out/host/usage/usageCoordinator.js';

const context = (action = 'confirm-remove', id = randomUUID(), epoch = 'epoch') => ({
  id, epoch, action, family: REQUEST_FAMILIES[action], projectId: 'project',
});
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };

function panelFixture(t, root = `/tmp/request-context-${randomUUID()}`, onMessage = () => {}) {
  globalThis.__BUILD_TIME__ = 'test';
  const store = { get() {}, async update() {} };
  const posted = [];
  let dispose, receive;
  const panel = new DashboardPanel({ getSetting: (_key, fallback) => fallback,
    globalState: store, workspaceState: store, log() {}, onDidChangeSetting: () => ({ dispose() {} }),
  }, { postMessage(message) { assert.equal(isHostToWebviewMessage(message), true, JSON.stringify(message)); posted.push(message); onMessage(message); },
    onDidReceiveMessage(listener) { receive = listener; }, onDidDispose(listener) { dispose = listener; },
  }, { extensionVersion: 'test', integrationTestMode: false });
  panel.deliveryReady = true;
  panel.controller = { upgradeSource: { mutationTarget: { ok: true, target: { root } } }, dispose() {} };
  panel.handleMessage = async () => {};
  t.after(dispose);
  const request = (type, fields = {}, id = randomUUID(), epoch = panel.requests.epoch) => ({ type, ...fields, request: { id, epoch } });
  return { panel, posted, request, receive, root, send: message => panel.handleRequest(message) };
}

test('the reply matrix covers every family and references only protocol statuses', () => {
  assert.deepEqual(new Set(Object.values(REQUEST_FAMILIES)), new Set(Object.keys(REPLY_FLOWS)));
  for (const flow of Object.values(REPLY_FLOWS)) assert.equal(flow.progress.some(status => flow.terminal.includes(status)), false);
});

test('overlapping async requests keep progress and terminal replies in their own context', async () => {
  const history = new RequestHistory();
  const delivery = new RequestDelivery(() => 'project', () => 'allowed', history);
  const first = context('upgrade'), second = context('upgrade');
  history.register(first, '/root', false); history.register(second, '/root', false);
  const gate = deferred(), messages = [];
  const a = delivery.run(first, async () => {
    messages.push(delivery.prepare({ status: 'upgrade-analyzing', package: 'a', phase: 'compatibility', requestId: 'a' }));
    await gate.promise;
    messages.push(delivery.prepare({ status: 'upgrade-error', package: 'a', error: { code: 'BUSY', message: 'Busy.' } }));
  });
  await delivery.run(second, async () => {
    messages.push(delivery.prepare({ status: 'upgrade-error', package: 'b', error: { code: 'BUSY', message: 'Busy.' } }));
    assert.equal(withoutRequest(() => delivery.prepare({ status: 'loading' })).delivery.kind, 'broadcast');
  });
  gate.resolve(); await a;
  assert.deepEqual(messages.map(message => message.delivery.context.id), [first.id, second.id, first.id]);
  assert.equal(history.facts(first.id, 'read-only', 'allowed').outcome, 'answered');
});

test('a shared callback into another panel is a broadcast, never the originating request reply', async () => {
  const a = new RequestDelivery(() => 'a', () => 'allowed');
  const b = new RequestDelivery(() => 'b', () => 'allowed');
  await a.run(context('upgrade'), async () => {
    const message = b.prepare({ status: 'upgrade-error', package: 'pkg', error: { code: 'BUSY', message: 'Busy.' } });
    assert.deepEqual(message.delivery, { kind: 'broadcast', projectId: 'b', epoch: b.epoch });
  });
});

test('IDs are registered before the first await and duplicate active changes execute once', async t => {
  const f = panelFixture(t), gate = deferred(); let executions = 0;
  f.panel.handleMessage = async () => { executions++; beginOperation(); await gate.promise; settleOperation('settled'); };
  const message = f.request('confirm-remove', { analysisId: 'review' });
  const pending = f.send(message);
  assert.equal(requestHistory.operation(message.request.id).outcome, 'pending');
  await f.send(message);
  assert.equal(executions, 1);
  assert.equal(f.posted.at(-1).facts.outcome, 'pending');
  gate.resolve(); await pending;
  assert.equal(f.posted.at(-1).status, 'display-unavailable');
  assert.equal(f.posted.at(-1).facts.outcome, 'settled');
  await f.send(message);
  assert.equal(executions, 1);
  assert.equal(f.posted.at(-1).facts.outcome, 'settled');
});

test('action and root reuse are rejected without overwriting the original record or cached reply', async t => {
  const a = panelFixture(t), b = panelFixture(t); let executions = 0;
  a.panel.handleMessage = async () => { executions++; settleOperation('settled'); a.panel.sink.postMessage({ status: 'remove-error', package: 'pkg', error: { code: 'OBSERVED', message: 'Observed result.' } }); };
  const message = a.request('confirm-remove', { analysisId: 'review' }); await a.send(message);
  const original = requestHistory.reply(message.request.id);
  await a.send({ ...message, type: 'confirm-remediation' });
  assert.equal(a.posted.at(-1).status, 'request-rejected');
  b.panel.requests.epoch = a.panel.requests.epoch;
  await b.send(message);
  assert.equal(b.posted.at(-1).status, 'request-rejected');
  assert.deepEqual(requestHistory.reply(message.request.id), original);
  assert.equal(requestHistory.operation(message.request.id).outcome, 'settled');
  assert.equal(executions, 1);
});

for (const action of ['confirm-upgrade', 'use-smart-plan', 'confirm-remove', 'confirm-remediation', 'start-recovery', 'apply-recovery', 'dismiss-recovery']) {
  test(`${action} rejects a retired or missing epoch before any handler work`, async t => {
    const f = panelFixture(t); let calls = 0;
    f.panel.handleMessage = async () => { calls++; };
    const fields = action === 'start-recovery' ? { stopped: true, claim: null } : action === 'apply-recovery' ? { choices: [] } :
      action === 'dismiss-recovery' ? { stopped: true, discardIncomplete: false } : { analysisId: 'analysis' };
    const message = f.request(action, fields, randomUUID(), 'retired');
    assert.equal(isWebviewToHostMessage(message), true);
    await f.send(message);
    assert.equal(f.posted.at(-1).status, 'stale-session');
    await f.send({ type: action, ...fields });
    assert.equal(f.posted.at(-1).status, 'stale-session');
    assert.equal(calls, 0);
  });
}

test('ready issues a fresh epoch and a former session cannot execute an evicted change', async t => {
  const f = panelFixture(t), oldEpoch = f.panel.requests.epoch;
  f.panel.handleMessage = async () => { f.panel.sink.postMessage({ status: 'fatal-error', error: { code: 'NO_PROJECT', message: 'No project.' } }); };
  await f.send(f.request('ready', {}, randomUUID(), 'awaiting-ready'));
  assert.notEqual(f.panel.requests.epoch, oldEpoch);
  assert.equal(f.posted.at(-1).sessionEpoch, f.panel.requests.epoch);
  assert.equal(f.posted.at(-1).delivery.context.epoch, f.panel.requests.epoch);
  const retired = context('confirm-remove', randomUUID(), oldEpoch);
  requestHistory.register(retired, canonicalProjectRoot(f.root), true);
  requestHistory.settle(requestHistory.operation(retired.id), 'settled');
  for (let i = 0; i < 1024; i++) { const next = context(); requestHistory.register(next, '/root', true); requestHistory.settle(requestHistory.operation(next.id), 'settled'); }
  assert.equal(requestHistory.operation(retired.id), undefined);
  let calls = 0; f.panel.handleMessage = async () => { calls++; };
  await f.send(f.request('confirm-remove', { analysisId: 'old' }, retired.id, oldEpoch));
  assert.equal(f.posted.at(-1).status, 'stale-session'); assert.equal(calls, 0);
});

test('presentation eviction and oversize replies keep independent authoritative outcomes', () => {
  const history = new RequestHistory(), first = context();
  history.register(first, '/root', true); history.settle(history.operation(first.id), 'settled');
  history.cache(first.id, { status: 'loading' });
  for (let i = 0; i < 32; i++) history.cache(`reply-${i}`, { status: 'loading' });
  assert.equal(history.reply(first.id), undefined);
  assert.equal(history.facts(first.id, 'change', 'blocked').outcome, 'settled');
  history.cache(first.id, { status: 'fatal-error', error: { code: 'LARGE', message: 'é'.repeat(256 * 1024) } });
  assert.equal(history.reply(first.id), undefined);
  for (let i = 0; i < 4; i++) history.cache(`bytes-${i}`, { status: 'fatal-error', error: { code: 'LARGE', message: 'x'.repeat(80 * 1024) } });
  assert.equal(history.reply('bytes-0'), undefined, 'the total byte limit also evicts replies');
  assert.equal(history.operation(first.id).outcome, 'settled');
});

test('read-only attempts are bounded and an evicted attempt answers unknown', () => {
  const history = new RequestHistory(), first = context('upgrade');
  history.register(first, '/root', false);
  assert.equal(history.facts(first.id, 'read-only', 'blocked').outcome, 'running');
  history.answered(first.id);
  assert.equal(history.facts(first.id, 'read-only', 'allowed').outcome, 'answered');
  for (let i = 0; i < 256; i++) history.register(context('upgrade'), '/root', false);
  assert.equal(history.facts(first.id, 'read-only', 'allowed').outcome, 'unknown');
});

test('status queries answer during fences and compute admission from live root ownership', async t => {
  const f = panelFixture(t), operation = context('confirm-remove');
  requestHistory.register(operation, canonicalProjectRoot(f.root), true); requestHistory.settle(requestHistory.operation(operation.id), 'settled');
  const query = () => f.send(f.request('query-operation-status', { operationId: operation.id, operationKind: 'change' }));
  await query(); assert.equal(f.posted.at(-1).outcome, 'settled'); assert.equal(f.posted.at(-1).admission, 'allowed');
  const holder = {}; const key = projectMutationLocks.tryAcquire(f.root, holder); t.after(() => projectMutationLocks.release(key, holder));
  await query(); assert.equal(f.posted.at(-1).admission, 'blocked');
  projectMutationLocks.release(key, holder);
  f.panel.runtimeFailed = true;
  await query(); assert.equal(f.posted.at(-1).outcome, 'settled'); assert.equal(f.posted.at(-1).admission, 'blocked');
  f.panel.runtimeFailed = false;
  f.panel.protocolMismatch = true;
  await query(); assert.equal(f.posted.at(-1).admission, 'blocked');
  f.panel.protocolMismatch = false;
  const restartId = randomUUID(); projectMutationLocks.prepareRestart(restartId);
  try { await query(); assert.equal(f.posted.at(-1).admission, 'blocked'); } finally { projectMutationLocks.cancelRestart(restartId); }
  await f.send(f.request('query-operation-status', { operationId: 'missing', operationKind: 'change' }));
  assert.equal(f.posted.at(-1).outcome, 'unknown'); assert.equal(f.posted.at(-1).admission, 'allowed');
});

test('a real removal records settlement before its display, without changing lock ownership', async t => {
  const project = await makeProject(t), locks = new ProjectMutationLocks();
  const f = makeCoordinator(project, { mutationLocks: locks, mutationRoot: () => project.root });
  t.after(() => f.coordinator.disposeWhenIdle());
  const analysisId = await review(f), operation = context(), delivery = new RequestDelivery(() => 'project', () => f.coordinator.changeAdmission());
  requestHistory.register(operation, project.root, true);
  const hold = blocker(); f.state.holdInstall = hold.wait;
  const pending = delivery.run(operation, () => f.coordinator.handleConfirmRemove({ analysisId }));
  await hold.arrived;
  assert.equal(requestHistory.operation(operation.id).outcome, 'pending');
  const holder = locks.holderOf(canonicalProjectRoot(project.root));
  delivery.prepare({ status: 'display-unavailable', request: operation, reason: 'Display unavailable.' });
  assert.equal(locks.holderOf(canonicalProjectRoot(project.root)), holder);
  assert.equal(requestHistory.operation(operation.id).outcome, 'pending');
  hold.release(); await pending;
  assert.equal(requestHistory.operation(operation.id).outcome, 'settled');
  assert.deepEqual(f.commands, ['install']);
  assert.equal(locks.holderOf(canonicalProjectRoot(project.root)), undefined);
});

test('wire guards keep context closed, bind families, and separate operation outcome from admission', () => {
  const request = context();
  const message = { status: 'display-unavailable', request, reason: 'Display unavailable.', facts: {
    operationId: request.id, operationKind: 'change', outcome: 'settled', admission: 'blocked',
  }, delivery: { kind: 'reply', context: request } };
  assert.equal(isHostToWebviewMessage(message), true);
  assert.equal(isHostToWebviewMessage({ ...message, reason: 'x'.repeat(241) }), false);
  assert.equal(isHostToWebviewMessage({ ...message, request: { ...request, unexpected: true } }), false);
  assert.equal(isHostToWebviewMessage({ ...message, facts: { ...message.facts, outcome: 'answered' } }), false);
  assert.equal(isHostToWebviewMessage({ status: 'cleanup-error', error: { code: 'X', message: 'Error.' }, delivery: message.delivery }), false);
  assert.equal(isWebviewToHostMessage({ type: 'query-operation-status', operationId: 'op', operationKind: 'change', request: { id: 'attempt', epoch: 'epoch' } }), true);
  assert.equal(isWebviewToHostMessage({ type: 'query-operation-status', operationId: 'op', operationKind: 'change', request: { id: '', epoch: 'epoch' } }), false);
});

test('evicting a current-epoch operation retires that epoch before its ID can run again', async t => {
  const f = panelFixture(t); let executions = 0;
  f.panel.handleMessage = async () => { executions++; settleOperation('settled'); };
  const first = f.request('confirm-remove', { analysisId: 'first' }); await f.send(first);
  for (let i = 0; i < 1024; i++) {
    const next = context(); requestHistory.register(next, '/other-root', true); requestHistory.settle(requestHistory.operation(next.id), 'settled');
  }
  assert.equal(f.panel.requests.epochRetired, true);
  assert.equal(requestHistory.operation(first.request.id), undefined);
  await f.send(first); assert.equal(f.posted.at(-1).status, 'stale-session'); assert.equal(executions, 1);
  await f.send(f.request('query-operation-status', { operationId: first.request.id, operationKind: 'change' }));
  assert.equal(f.posted.at(-1).outcome, 'unknown'); assert.equal(f.posted.at(-1).admission, 'blocked');
});

test('the real inbound channel scopes a ready reply and accepts only that issued epoch for changes', async t => {
  const f = panelFixture(t), readyId = randomUUID();
  f.panel.handleMessage = async message => {
    if (message.type === 'ready') f.panel.sink.postMessage({ status: 'fatal-error', error: { code: 'EMPTY', message: 'No project.' } });
    else settleOperation('settled');
  };
  f.receive({ type: 'ready', request: { id: readyId, epoch: 'awaiting-ready' } });
  for (let i = 0; i < 20 && !f.posted.some(message => message.status === 'fatal-error'); i++) await Promise.resolve();
  const snapshot = f.posted.find(message => message.status === 'fatal-error');
  assert.equal(snapshot.delivery.context.id, readyId);
  assert.equal(snapshot.sessionEpoch, snapshot.delivery.context.epoch);
  const operation = f.request('confirm-remove', { analysisId: 'review' }, randomUUID(), snapshot.sessionEpoch);
  f.receive(operation);
  for (let i = 0; i < 20 && requestHistory.operation(operation.request.id)?.outcome !== 'settled'; i++) await Promise.resolve();
  assert.equal(requestHistory.operation(operation.request.id).outcome, 'settled');
});

test('status preserves a known operation outcome after the selected root changes', async t => {
  const a = panelFixture(t), b = panelFixture(t), operation = context();
  requestHistory.register(operation, canonicalProjectRoot(a.root), true);
  requestHistory.settle(requestHistory.operation(operation.id), 'settled');
  await b.send(b.request('query-operation-status', { operationId: operation.id, operationKind: 'change' }));
  assert.equal(b.posted.at(-1).outcome, 'settled');
  assert.equal(b.posted.at(-1).admission, 'allowed');
});

test('status never reports admission allowed without a resolved mutation or recovery root', async t => {
  const f = panelFixture(t); f.panel.controller = undefined;
  await f.send(f.request('query-operation-status', { operationId: 'missing', operationKind: 'change' }));
  assert.equal(f.posted.at(-1).outcome, 'unknown'); assert.equal(f.posted.at(-1).admission, 'blocked');
});


test('shared progress callbacks retain their originating request when invoked by another scan', async () => {
  const delivery = new RequestDelivery(() => 'project', () => 'allowed');
  const first = context('analyze-cleanup'), second = context('analyze-cleanup');
  let progress;
  await delivery.run(first, async () => {
    progress = bindRequest(() => delivery.prepare({ status: 'cleanup-analyzing', scanned: 1, total: 2 }));
  });
  await delivery.run(second, async () => {
    assert.equal(progress().delivery.context.id, first.id);
    const background = withoutRequest(() => delivery.prepare({ status: 'cleanup-result', findings: [], analyzedAt: 'now', cacheExpiresAt: 'later' }));
    assert.equal(background.delivery.kind, 'broadcast');
    assert.equal(delivery.answered(), false, 'the broadcast never completes the foreground request');
  });
});


test('opening Undo uses read-only status tracking while keeping its existing change-start gate', async t => {
  const f = panelFixture(t), message = f.request('restore-smart-cleanup', { analysisId: 'backup' });
  f.panel.handleMessage = async () => { f.panel.sink.postMessage({ status: 'smart-cleanup-backup', analysisId: 'backup', outcome: 'unavailable' }); };
  await f.send(message);
  assert.equal(requestHistory.operation(message.request.id), undefined);
  await f.send(f.request('query-operation-status', { operationId: message.request.id, operationKind: 'read-only' }));
  assert.equal(f.posted.at(-1).outcome, 'answered');
});

test('terminal availability answers through its utility request context', async t => {
  const f = panelFixture(t), message = f.request('reveal-check-terminal', { commandId: 'check' });
  f.panel.handleMessage = async () => { f.panel.sink.postMessage({ status: 'check-terminal', commandId: 'check', available: false }); };
  await f.send(message);
  assert.equal(f.posted.at(-1).delivery.kind, 'reply');
  assert.equal(f.posted.at(-1).delivery.context.id, message.request.id);
});

for (const overlapping of [false, true]) test(`duplicate ready preserves the issued session with overlapping delivery ${overlapping}`, async t => {
  const f = panelFixture(t), gate = deferred();
  let executions = 0;
  f.panel.handleMessage = async message => {
    assert.equal(message.type, 'ready');
    executions++;
    await gate.promise;
    f.panel.sink.postMessage({ status: 'fatal-error', error: { code: 'EMPTY', message: 'No project.' } });
  };
  const ready = f.request('ready', {}, randomUUID(), 'awaiting-ready');
  const first = f.send(ready);
  const issuedEpoch = f.panel.requests.epoch;
  let replay;
  if (overlapping) replay = f.send(ready);
  gate.resolve();
  await first;
  if (!overlapping) replay = f.send(ready);
  await replay;
  assert.equal(executions, 1);
  assert.equal(f.panel.requests.epoch, issuedEpoch);
  assert.equal(f.posted.find(message => message.status === 'fatal-error').sessionEpoch, issuedEpoch);
  assert.equal(f.posted.some(message => message.status === 'request-rejected'), false);
  await f.send(f.request('query-operation-status', { operationId: ready.request.id, operationKind: 'read-only' }, randomUUID(), issuedEpoch));
  assert.equal(f.posted.at(-1).status, 'operation-status');
  assert.equal(f.posted.at(-1).outcome, 'answered');
  assert.equal(f.posted.at(-1).admission, 'allowed');
});

test('a canceled removal analysis cannot close its replacement through a late fallback reply', async t => {
  const view = appHarness(t);
  const f = panelFixture(t, `/tmp/removal-delivery-${randomUUID()}`, message => view.event(message));
  delete f.panel.handleMessage;
  view.event({ status: 'ready', sessionEpoch: f.panel.requests.epoch, data: {
    rows: [], generatedAt: 'now', availability: { updates: 'complete', advisories: 'complete', unavailableUpdatePackages: [] },
    project: { id: 'unselected', label: 'fixture', manifestPath: 'package.json' }, canChangeProject: false,
    extensionVersion: 'test', builtAt: 'test', hygieneFindings: [],
  } });
  const gates = [deferred(), deferred()], arrivals = [deferred(), deferred()];
  let lookups = 0;
  f.panel.ensureController = () => {
    const index = lookups++;
    arrivals[index].resolve();
    return gates[index].promise;
  };
  t.after(() => gates.forEach(gate => gate.resolve()));
  view.find('Dashboard').props.onOpenBulkActions(); view.render();
  const start = () => {
    view.find('ManageDependenciesModal').props.onBulkRemove(['pkg'], new Map()); view.render();
    return view.sent.at(-1);
  };
  const first = start(), pendingFirst = f.send(first);
  await arrivals[0].promise;
  view.find('RemoveAnalysisModal').props.onCancel(); view.render();
  assert.equal(view.find('RemoveAnalysisModal'), undefined);
  await f.send(view.sent.at(-1));
  const second = start(), pendingSecond = f.send(second);
  await arrivals[1].promise;
  assert.notEqual(first.request.id, second.request.id);
  const owner = f.panel.upgradeCoordinator.pendingRemovalAnalysis;
  assert.ok(owner);

  gates[0].resolve(f.panel.controller); await pendingFirst;
  assert.ok(f.posted.some(message => message.status === 'display-unavailable' && message.request.id === first.request.id));
  assert.equal(f.panel.upgradeCoordinator.pendingRemovalAnalysis, owner, 'B remains pending in the real coordinator');
  assert.ok(view.find('RemoveAnalysisModal'), 'B remains visible after A returns');
  assert.deepEqual([...view.find('RemoveAnalysisModal').props.packages], ['pkg'], 'A cannot dismiss B, even for the same package');
  assert.equal(view.find('RemoveAnalysisModal').props.analysis, null);
  assert.equal(view.find('Dashboard').props.actionsDisabled, true);

  gates[1].resolve(); await pendingSecond;
  assert.ok(f.posted.some(message => message.status === 'display-unavailable' && message.request.id === second.request.id));
  assert.equal(view.find('RemoveAnalysisModal'), undefined, 'the matching fallback still settles B');
  assert.equal(view.find('Dashboard').props.actionsDisabled, false);
  assert.equal(f.panel.runtimeFailed, false);
});

for (const background of [false, true]) for (const fail of [false, true]) test(`cleanup subscribers receive terminal replies through RequestDelivery and App, background ${background}, failure ${fail}`, async t => {
  const views = [appHarness(t), appHarness(t)];
  const f = panelFixture(t, `/tmp/cleanup-delivery-${randomUUID()}`, message => views.forEach(view => view.event(message)));
  const project = { id: 'cleanup-project', dir: '', manifestPath: `${f.root}/package.json`, folder: { id: 'workspace', name: 'workspace', path: f.root } };
  f.panel.selectedProject = project;
  const projectId = createHash('sha256').update(project.id).digest('hex');
  const row = { name: 'react', current: '18.0.0', range: '^18.0.0', wanted: '18.0.0', latest: '18.0.0',
    dev: false, optional: false, advisories: [], worstSeverity: null, upgradeTo: null, upgradeReason: null };
  const snapshot = { status: 'ready', sessionEpoch: f.panel.requests.epoch, data: {
    rows: [row], generatedAt: 'now', availability: { updates: 'complete', advisories: 'complete', unavailableUpdatePackages: [] },
    project: { id: projectId, label: 'fixture', manifestPath: 'package.json' }, canChangeProject: false,
    extensionVersion: 'test', builtAt: 'test', hygieneFindings: [],
  } };
  for (const view of views) view.event(snapshot);
  Object.assign(f.panel.controller, { root: f.root, upgradeSource: {
    ...f.panel.controller.upgradeSource, manifestText: JSON.stringify({ dependencies: { react: '^18.0.0' } }),
    lockfileText: null, lockfilePath: null, packageManager: 'npm', importerId: '.',
  }, lastResultRows: () => [row] });
  const gate = deferred(), arrived = deferred();
  let discoveries = 0;
  const coordinator = new UsageAnalysisCoordinator({
    platform: {
      async findFiles() { discoveries++; arrived.resolve(); await gate.promise; if (fail) throw new Error('Discovery failed.'); return []; },
      statFile: async () => ({ size: 0 }), readFile: async () => new Uint8Array(),
      withProgress: async (_title, run) => run({ report() {} }, { isCancellationRequested: false, onCancellationRequested: () => ({ dispose() {} }) }),
    },
    sink: f.panel.sink, ensureController: async () => f.panel.controller, getSelectedProject: () => project, isDisposed: () => false,
  });
  t.after(() => { gate.resolve(); coordinator.dispose(); });
  f.panel.handleMessage = async message => { assert.equal(message.type, 'analyze-cleanup'); await coordinator.handleAnalyzeCleanup(); };
  const backgroundRun = background ? coordinator.handleAnalyzeCleanup({ background: true }) : undefined;
  if (background) await arrived.promise;
  const requests = [], pending = [];
  for (const view of views) {
    view.find('Dashboard').props.onOpenBulkActions(); view.render();
    view.find('ManageDependenciesModal').props.onRecheckHealth(); view.render();
    const request = view.sent.findLast(message => message.type === 'analyze-cleanup');
    assert.equal(request.requestId, undefined);
    assert.equal(view.find('Dashboard').props.cleanupChecking, true);
    requests.push(request);
    pending.push(f.send(request));
  }
  await arrived.promise;
  gate.resolve();
  await Promise.all([...pending, backgroundRun]);
  assert.equal(discoveries, 3, 'all callers share one source/config/coverage scan');
  for (let index = 0; index < requests.length; index++) {
    const replies = f.posted.filter(message => message.delivery.kind === 'reply' && message.delivery.context.id === requests[index].request.id);
    assert.equal(replies.filter(message => message.status === (fail ? 'cleanup-error' : 'cleanup-result')).length, 1);
    assert.equal(replies.some(message => message.status === 'display-unavailable'), false);
    assert.equal(views[index].find('Dashboard').props.cleanupChecking, false);
    assert.equal(views[index].find('Dashboard').props.cleanupAnalyzed, !fail);
    assert.equal(views[index].find('Dashboard').props.actionsDisabled, false);
  }
  assert.equal(f.posted.filter(message => message.status === 'cleanup-result' && message.delivery.kind === 'broadcast').length, background && !fail ? 1 : 0);
});
