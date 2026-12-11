import assert from 'node:assert/strict';
import { test } from 'node:test';
import path from 'node:path';
import { DashboardPanel } from '../out/host/dashboardPanel.js';
import { RpcWebviewChannel } from '../out/host/platform/rpc/rpcWebviewChannel.js';
import { appHarness } from './helpers/app-harness.mjs';
import { panel as startupPanel } from './helpers/dashboard-startup.mjs';

const snapshot = generatedAt => ({ status: 'ready', data: {
  generatedAt, rows: [],
  availability: { updates: 'complete', advisories: 'complete', unavailableUpdatePackages: [] },
  project: { id: 'app', label: 'app', manifestPath: 'package.json' }, canChangeProject: false,
  extensionVersion: 'test', builtAt: 'test', hygieneFindings: [],
} });
const payloads = messages => messages.map(({ delivery, sessionEpoch, ...payload }) => {
  assert.ok(delivery?.kind === 'reply' || delivery?.kind === 'broadcast');
  return payload;
});
const settle = async () => { for (let i = 0; i < 40; i++) await Promise.resolve(); };
function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

function fixture(t, send) {
  globalThis.__BUILD_TIME__ = 'test';
  const store = { get() {}, async update() {} };
  const posted = [], logs = [], visibility = new Set();
  let dispose;
  const channel = {
    visible: true,
    postMessage(message) { posted.push(message); return send(message, posted.length); },
    onDidReceiveMessage() {},
    onDidDispose(listener) { dispose = listener; },
    onDidChangeVisibility(listener) { visibility.add(listener); return { dispose: () => visibility.delete(listener) }; },
  };
  const panel = new DashboardPanel({
    getSetting: (_key, fallback) => fallback, globalState: store, workspaceState: store,
    log: line => logs.push(line), onDidChangeSetting: () => ({ dispose() {} }),
  }, channel, { extensionVersion: 'test', integrationTestMode: true });
  panel.webviewReady = true;
  panel.deliveryReady = true;
  t.after(() => { if (!panel.disposed) dispose(); });
  return {
    panel, posted, logs, dispose,
    post: message => panel.sink.postMessage(message),
    visible(value) { channel.visible = value; for (const listener of [...visibility]) listener(); },
  };
}

for (const failure of ['false', 'rejection', 'throw']) {
  for (const message of [snapshot('latest'), { status: 'remediation-analyzing', package: 'left-pad' }]) {
    test(`${message.status} delivery logs ${failure} once per attempt without fencing or resend`, async t => {
      const view = fixture(t, () => {
        if (failure === 'throw') throw new Error('private delivery details');
        return failure === 'false' ? Promise.resolve(false) : Promise.reject(new Error('private delivery details'));
      });
      view.post(message); await settle();
      assert.deepEqual(payloads(view.posted), [message]);
      assert.deepEqual(view.logs, ['runtime: webview-delivery failed (Error)']);
      view.post(message); await settle();
      assert.deepEqual(payloads(view.posted), [message, message]);
      assert.deepEqual(view.logs, Array(2).fill('runtime: webview-delivery failed (Error)'));
      assert.equal(view.panel.runtimeFailed, false);
      assert.equal(view.panel.backgroundStopped, false);
      let confirmations = 0;
      view.panel.upgradeCoordinator.handleConfirmUpgrade = async () => { confirmations++; };
      await view.panel.handle({ type: 'confirm-upgrade', analysisId: 'review' });
      assert.equal(confirmations, 1, 'delivery failure leaves dependency changes available');
      assert.deepEqual(payloads(view.posted), [message, message], 'no recursive error message is posted');
    });
  }
}

test('visibility changes alone never resend a failed post', async t => {
  const view = fixture(t, () => false);
  view.visible(false);
  const message = snapshot('hidden');
  view.post(message); await settle();
  for (let i = 0; i < 10; i++) { view.visible(true); view.visible(false); }
  await settle();
  assert.deepEqual(payloads(view.posted), [message]);
  assert.deepEqual(view.logs, ['runtime: webview-delivery failed (Error)']);
});

for (const outcome of ['false', 'rejection']) {
  test(`an unresolved post allows later snapshots and operation results before a late ${outcome}`, async t => {
    const first = deferred(), app = appHarness(t);
    const view = fixture(t, (message, attempt) => {
      if (attempt === 1) return first.promise;
      app.event(structuredClone(message));
      return true;
    });
    const old = snapshot('old'), current = snapshot('current');
    const result = { status: 'cleanup-result', findings: [], analyzedAt: 'now', cacheExpiresAt: 'later' };
    view.post(old); view.post(current); view.post(result);
    assert.deepEqual(payloads(view.posted), [old, current, result], 'later messages post immediately');
    assert.equal(app.find('Dashboard').props.data.generatedAt, 'current');
    assert.equal(app.find('Dashboard').props.cleanupAnalyzed, true);
    if (outcome === 'false') first.resolve(false);
    else first.reject(new Error('late failure'));
    await settle();
    view.visible(false); view.visible(true); await settle();
    assert.deepEqual(payloads(view.posted), [old, current, result]);
    assert.equal(app.find('Dashboard').props.data.generatedAt, 'current');
    assert.equal(app.find('Dashboard').props.cleanupAnalyzed, true);
    assert.deepEqual(view.logs, ['runtime: webview-delivery failed (Error)']);
    assert.equal(view.panel.runtimeFailed, false);
  });
}

for (const transition of ['project change', 'reload']) {
  for (const failure of ['false', 'rejection']) {
    test(`a late ${failure} after ${transition} logs without replay or state changes`, async t => {
      const s = await startupPanel(t, { projects: ['a', 'b'], early: false });
      s.gate.resolve();
      s.current.requestAutomaticUsageRefresh = () => {};
      const old = deferred(), logs = [];
      s.platform.log = line => logs.push(line);
      const post = s.current.channel.postMessage;
      let held = false;
      s.current.channel.postMessage = message => {
        post(message);
        if ('data' in message && !held) { held = true; return old.promise; }
        return true;
      };
      await s.ready();
      assert.equal(held, true);
      if (transition === 'project change') await s.current.openManifest(path.join(s.root, 'b/package.json'));
      else await s.ready();
      await settle();
      const messages = [...s.posted], controller = s.current.controller, project = s.current.selectedProject;
      assert.ok(s.snapshots().length >= 2, 'current state posts while the old result is unresolved');
      assert.equal(s.snapshots().at(-1).data.project.manifestPath, project.manifestPath);
      if (transition === 'project change') assert.equal(s.snapshots().at(-1).data.project.manifestPath, 'b/package.json');
      if (failure === 'false') old.resolve(false);
      else old.reject(new Error('old document failed'));
      await settle();
      assert.deepEqual(s.posted, messages);
      assert.equal(s.current.controller, controller);
      assert.equal(s.current.selectedProject, project);
      assert.equal(s.current.runtimeFailed, false);
      assert.equal(s.current.backgroundStopped, false);
      assert.deepEqual(logs, ['runtime: webview-delivery failed (Error)']);
    });
  }
}

test('a new ready presents current controller state after a failed delivery', async t => {
  const s = await startupPanel(t, { projects: ['a', 'b'], early: false });
  s.gate.resolve();
  s.current.requestAutomaticUsageRefresh = () => {};
  const post = s.current.channel.postMessage;
  s.current.channel.postMessage = message => { post(message); return false; };
  await s.ready();
  await s.current.openManifest(path.join(s.root, 'b/package.json'));
  await s.current.observation.whenSettled();
  const start = s.posted.length;
  s.current.channel.postMessage = message => { post(message); return true; };
  await s.ready(); await settle();
  const snapshots = s.posted.slice(start).filter(message => 'data' in message);
  assert.equal(snapshots.length, 1);
  assert.equal(snapshots[0].data.project.manifestPath, s.current.selectedProject.manifestPath);
  assert.equal(snapshots[0].data.project.manifestPath, 'b/package.json');
  assert.equal(s.current.runtimeFailed, false);
});

test('a successful host post does not synthesize a render acknowledgement', async t => {
  const view = fixture(t, () => Promise.resolve(true));
  let inspections = 0;
  view.panel.recoveryInspectionPending = true;
  view.panel.scheduleRecoveryInspection = () => { inspections++; };
  view.post(snapshot('posted')); await settle();
  assert.equal(inspections, 0);
  assert.notEqual(view.panel.recoveryInspectionTimer, undefined, 'the existing recovery deadline still waits');
  assert.deepEqual(view.panel.integrationTestMessages.map(event => event.direction), ['outbound']);
  assert.deepEqual(view.logs, []);
  await view.panel.handle({ type: 'rendered', generatedAt: 'posted' });
  assert.equal(inspections, 1, 'only the webview acknowledgement releases the wait');
});

test('a late failure after disposal logs once and sends nothing else', async t => {
  const pending = deferred();
  const view = fixture(t, () => pending.promise);
  const message = snapshot('disposed');
  view.post(message); view.dispose(); pending.reject(new Error('disposed')); await settle();
  view.post(snapshot('ignored'));
  assert.deepEqual(payloads(view.posted), [message]);
  assert.deepEqual(view.logs, ['runtime: webview-delivery failed (Error)']);
});

test('a failed host log does not resend or pause changes', async t => {
  const view = fixture(t, () => false);
  view.panel.platform.log = () => { throw new Error('log failed'); };
  const message = snapshot('logging');
  view.post(message); await settle();
  assert.deepEqual(payloads(view.posted), [message]);
  assert.equal(view.panel.runtimeFailed, false);
  assert.equal(view.panel.backgroundStopped, false);
});

test('RPC reports posting a notification and refuses delivery after disposal', () => {
  const sent = [];
  const channel = new RpcWebviewChannel({ sendNotification: (method, params) => sent.push({ method, params }) });
  const message = snapshot('rpc');
  assert.equal(channel.postMessage(message), true);
  assert.deepEqual(sent[0].params, { message });
  channel.dispose();
  assert.equal(channel.postMessage(message), false);
  assert.equal(sent.length, 1);
});
