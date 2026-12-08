import test from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { createRequire } from 'node:module';
import vm from 'node:vm';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { appHarness } from './helpers/app-harness.mjs';
import { REQUEST_FAMILIES, isHostToWebviewMessage, isWebviewToHostMessage } from '../out/host/webviewProtocol.js';

const row = { name: 'pkg', current: '1.0.0', range: '^1.0.0', wanted: '1.0.0', latest: '2.0.0',
  dev: false, optional: false, advisories: [], worstSeverity: null, upgradeTo: '2.0.0', upgradeReason: 'update' };
const snapshot = { status: 'ready', sessionEpoch: 'epoch', data: { generatedAt: 'now', rows: [row],
  project: { id: 'project', label: 'Project', manifestPath: 'package.json' }, canChangeProject: false,
  availability: { updates: 'complete', advisories: 'complete', unavailableUpdatePackages: [] },
  hygieneFindings: [], extensionVersion: 'test', builtAt: 'test' } };
const recovery = { state: 'blocked', message: 'Existing recovery facts.', files: [], claim: null, canApply: false, canDismiss: false, undoReview: true };
function context(message) { return { ...message.request, action: message.type, family: REQUEST_FAMILIES[message.type], projectId: 'project' }; }
function unavailable(message, extra = {}) {
  const request = context(message);
  return { status: 'display-unavailable', request, reason: 'The result could not be displayed.',
    delivery: { kind: 'reply', context: request }, ...extra };
}
function status(query, outcome = 'settled', admission = 'allowed') {
  return { status: 'operation-status', operationId: query.operationId, operationKind: 'change', outcome, admission,
    delivery: { kind: 'reply', context: context(query) } };
}
function fixture(t, options = {}) {
  const view = appHarness(t, options); view.event(snapshot);
  view.event({ status: 'recovery', recovery });
  return { view, send(message) { view.find('RecoveryScreen').props.send(message); view.render(); return view.sent.at(-1); } };
}
const issue = view => view.find('DisplayUnavailableReview').props;
const blocked = view => view.elements().find(e => e.props?.value && 'blocked' in e.props.value)?.props.value.blocked;

for (const type of ['confirm-upgrade', 'use-smart-plan', 'confirm-remove', 'confirm-remediation', 'start-recovery', 'apply-recovery', 'dismiss-recovery']) {
  test(`${type} display loss gives local dismissal and never starts recovery or sends cancellation`, t => {
    const { view, send } = fixture(t);
    const fields = type === 'start-recovery' ? { stopped: true, claim: null } : type === 'apply-recovery' ? { choices: [] } :
      type === 'dismiss-recovery' ? { stopped: true, discardIncomplete: false } : { analysisId: 'analysis' };
    const request = send({ type, ...fields });
    assert.equal(isWebviewToHostMessage(request), true);
    const facts = { operationId: request.request.id, operationKind: 'change', outcome: 'settled', admission: 'allowed' };
    const reply = unavailable(request, { facts }); assert.equal(isHostToWebviewMessage(reply), true);
    view.event(reply);
    assert.deepEqual(JSON.parse(JSON.stringify(issue(view).state.facts)), facts);
    assert.equal(blocked(view), true, 'even accompanying admission does not replace an explicit status check');
    assert.equal(view.find('RecoveryScreen'), undefined);
    const sentBeforeClose = view.sent.length;
    issue(view).close(); view.render();
    assert.equal(view.sent.length, sentBeforeClose);
    assert.equal(issue(view).state.open, false);
    assert.equal(blocked(view), true);
    issue(view).showLog(); assert.equal(view.sent.at(-1).type, 'show-log');
    assert.equal(view.sent.some(message => message.type.startsWith('cancel-')), false);
  });
}

test('a status check has its own attempt and only matching live admission clears the display blocker', t => {
  const { view, send } = fixture(t), operation = send({ type: 'apply-recovery', choices: [] });
  view.event(unavailable(operation)); issue(view).check(); view.render();
  const query = view.sent.at(-1); assert.equal(query.type, 'query-operation-status');
  assert.notEqual(query.request.id, operation.request.id); assert.equal(query.operationId, operation.request.id);
  issue(view).check(); assert.equal(view.sent.at(-1), query, 'double click sends one query');
  view.event({ ...status(query), operationId: 'another-operation' }); assert.equal(blocked(view), true);
  view.event(status(query, 'settled', 'blocked')); assert.equal(blocked(view), true);
  issue(view).check(); view.render(); const nextQuery = view.sent.at(-1);
  assert.notEqual(nextQuery.request.id, query.request.id);
  view.event(status(query)); assert.equal(blocked(view), true, 'a late earlier answer cannot clear the newer query');
  view.event({ status: 'recovery', recovery: { ...recovery, undoReview: undefined } });
  view.event(status(nextQuery, 'unknown', 'allowed'));
  assert.equal(issue(view).state.blocked, false, 'admission is independent of missing outcome history');
  assert.equal(blocked(view), true, 'the existing recovery fence still applies');
  issue(view).close(); view.render(); assert.equal(view.find('DisplayUnavailableReview'), undefined);
});

test('a matching allowed status replaces the old recovery admission while preserving its outcome facts', t => {
  const { view, send } = fixture(t), operation = send({ type: 'dismiss-recovery', stopped: true, discardIncomplete: false });
  view.event(unavailable(operation)); issue(view).check(); view.render(); const query = view.sent.at(-1);
  view.event(status(query, 'settled', 'allowed'));
  assert.equal(blocked(view), false);
  assert.equal(issue(view).state.facts.outcome, 'settled');
});

test('status silence ends after 15 seconds and a late answer cannot clear a newer blocker', t => {
  const timers = new Map(); let timer = 0;
  const { view, send } = fixture(t, { setTimeout(callback, delay) { const id = ++timer; timers.set(id, { callback, delay }); return id; }, clearTimeout(id) { timers.delete(id); } });
  const operation = send({ type: 'confirm-remove', analysisId: 'analysis' });
  view.event(unavailable(operation)); issue(view).check(); view.render(); const query = view.sent.at(-1);
  const timeout = [...timers.values()].find(entry => entry.delay === 15_000); assert.ok(timeout);
  view.event({ status: 'dependency-task', state: 'running' });
  timeout.callback(); view.render();
  assert.equal(issue(view).state.query.phase, 'unavailable');
  view.event(status(query)); assert.equal(issue(view).state.blocked, true);
  issue(view).close(); view.render(); assert.equal(issue(view).state.open, false);
  issue(view).check(); view.render(); const fresh = view.sent.at(-1);
  view.event(unavailable(fresh)); assert.equal(issue(view).state.query.phase, 'unavailable');
});

test('closing an unavailable review prevents its late result from reopening a display', t => {
  const { view, send } = fixture(t), operation = send({ type: 'confirm-remove', analysisId: 'analysis' });
  view.event(unavailable(operation)); issue(view).close(); view.render();
  view.event({ status: 'remove-error', package: 'pkg', error: { code: 'OBSERVED', message: 'A late observed result.' },
    delivery: { kind: 'reply', context: context(operation) } });
  assert.equal(issue(view).state.open, false);
  assert.equal(view.find('Dashboard').props.actionsDisabled, true);
});

test('read-only unavailable display ends the matching target wait without creating a change blocker', t => {
  const view = appHarness(t); view.event(snapshot);
  view.find('Dashboard').props.onOpenManage('pkg'); view.render();
  const request = view.sent.findLast(message => message.type === 'load-upgrade-targets'); assert.ok(request);
  view.event(unavailable(request));
  assert.equal(view.find('DisplayUnavailableReview'), undefined);
  assert.equal(view.find('ManageDependencyModal').props.upgrade.targetState.phase, 'error');
  assert.equal(blocked(view), false);
});

test('unavailable change review renders all mandatory controls and preserves facts', async () => {
  const bundle = await build({ stdin: { resolveDir: process.cwd(), contents: "export { DisplayUnavailableReview } from './webview/src/components/ChangeResultModal.tsx';", loader: 'tsx' },
    bundle: true, write: false, platform: 'node', format: 'cjs', packages: 'external' });
  const module = { exports: {} }; vm.runInNewContext(bundle.outputFiles[0].text, { module, exports: module.exports, require: createRequire(import.meta.url) });
  const html = renderToStaticMarkup(createElement(module.exports.DisplayUnavailableReview, { state: {
    request: { id: 'op' }, reason: 'Display unavailable.', facts: { outcome: 'settled', admission: 'blocked' },
    open: true, blocked: true, query: { phase: 'unavailable' },
  }, close() {}, check() {}, showLog() {} }));
  for (const text of ['Close review', 'Check status', 'Show log', 'Status unavailable', 'The operation finished. Check the log for result details.']) assert.ok(html.includes(text), text);
  assert.match(html, /role="dialog"/);
  assert.doesNotMatch(html, /[\u2013\u2014\u2190-\u21ff]/);
});


test('opening Undo is read-only and an unavailable display ends its opening state without a change blocker', t => {
  const view = appHarness(t); view.event(snapshot);
  view.event({ status: 'smart-cleanup-backups', entries: [{ analysisId: 'backup', label: 'Project', operation: 'removal' }] });
  const provider = view.elements().find(element => element.props?.value?.review && 'openingId' in element.props.value);
  provider.props.value.review('backup', 'dashboard'); view.render();
  const request = view.sent.at(-1); assert.equal(request.type, 'restore-smart-cleanup');
  view.event(unavailable(request));
  assert.equal(view.find('DisplayUnavailableReview'), undefined);
  assert.equal(blocked(view), false);
  const updated = view.elements().find(element => element.props?.value?.review && 'openingId' in element.props.value);
  assert.equal(updated.props.value.openingId, null);
  assert.equal(updated.props.value.error.id, 'backup');
});
