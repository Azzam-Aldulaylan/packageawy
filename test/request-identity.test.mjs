import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { build } from 'esbuild';
import vm from 'node:vm';
const bundle = await build({ entryPoints: ['webview/src/requestIdentity.ts'], bundle: true, write: false, platform: 'node', format: 'cjs' });
const module = { exports: {} }; vm.runInNewContext(bundle.outputFiles[0].text, { module, exports: module.exports, crypto: { randomUUID } });
const { createRequestIdentity } = module.exports;
const reply = (request, epoch, status = 'fatal-error', family = 'dashboard') => ({ status, sessionEpoch: epoch,
  delivery: { kind: 'reply', context: { id: request.request.id, epoch, action: request.type, family, projectId: 'unselected' } } });

test('each mount and retry uses a fresh identity and changes carry the host-issued epoch', () => {
  const first = createRequestIdentity(), second = createRequestIdentity();
  const ready = first.prepare({ type: 'ready' });
  assert.equal(first.receive(reply(ready, 'issued-epoch')), true);
  const a = first.prepare({ type: 'confirm-remove', analysisId: 'review' });
  const b = first.prepare({ type: 'confirm-remove', analysisId: 'review' });
  assert.equal(a.request.epoch, 'issued-epoch'); assert.notEqual(a.request.id, b.request.id);
  assert.notEqual(second.prepare({ type: 'ready' }).request.id, ready.request.id);
});

test('an older ready response cannot replace the latest session epoch', () => {
  const identity = createRequestIdentity();
  const old = identity.prepare({ type: 'ready' }), current = identity.prepare({ type: 'ready' });
  assert.equal(identity.receive(reply(current, 'new-epoch')), true);
  assert.equal(identity.receive(reply(old, 'old-epoch')), false);
  assert.equal(identity.epoch(), 'new-epoch');
});

test('family, action, epoch and project must match the exact request before it can update a display', () => {
  const identity = createRequestIdentity(), ready = identity.prepare({ type: 'ready' }); identity.receive(reply(ready, 'epoch'));
  const request = identity.prepare({ type: 'load-upgrade-targets', package: 'pkg', requestId: 'targets' });
  const response = reply(request, 'epoch', 'upgrade-targets-error', 'upgrade-targets'); delete response.sessionEpoch;
  assert.equal(identity.receive(response), true);
  for (const overrides of [{ action: 'upgrade' }, { family: 'usage' }, { projectId: 'another-project' }, { epoch: 'retired' }, { id: 'another-id' }]) {
    assert.equal(identity.receive({ ...response, delivery: { kind: 'reply', context: { ...response.delivery.context, ...overrides } } }), false);
  }
  identity.receive({ status: 'ready', data: { project: { id: 'another-project' } } });
  assert.equal(identity.receive(response), false);
});

test('a dismissed operation cannot reopen and pending attempts survive completed-entry pressure', () => {
  const identity = createRequestIdentity(), ready = identity.prepare({ type: 'ready' }); identity.receive(reply(ready, 'epoch'));
  const pending = identity.prepare({ type: 'upgrade', requestId: 'analysis', package: 'pkg', target: '2.0.0' });
  for (let i = 0; i < 600; i++) identity.prepare({ type: 'show-log' });
  const response = reply(pending, 'epoch', 'upgrade-error', 'upgrade-analysis'); delete response.sessionEpoch;
  assert.equal(identity.receive(response), true);
  identity.dismiss(pending.request.id); assert.equal(identity.receive(response), false);
});

test('a refresh settles its selected project after an early snapshot with the original wire context', () => {
  const identity = createRequestIdentity(), ready = identity.prepare({ type: 'ready' });
  identity.receive(reply(ready, 'epoch'));
  const refresh = identity.prepare({ type: 'refresh' });
  const snapshot = { ...reply(refresh, 'epoch', 'stale'), data: { project: { id: 'selected' } } };
  assert.equal(identity.receive(snapshot), true);
  assert.equal(identity.receive({ ...snapshot, status: 'empty' }), true);
  identity.receive({ status: 'ready', data: { project: { id: 'another' } } });
  assert.equal(identity.receive({ ...snapshot, status: 'empty' }), false);
});

test('a snapshot with a mismatched session epoch leaves the accepted project and request unchanged', () => {
  const identity = createRequestIdentity(), ready = identity.prepare({ type: 'ready' });
  identity.receive(reply(ready, 'epoch'));
  const refresh = identity.prepare({ type: 'refresh' });
  const snapshot = { ...reply(refresh, 'epoch', 'stale'), data: { project: { id: 'A' } } };
  assert.equal(identity.receive(snapshot), true);
  assert.equal(identity.receive({ ...snapshot, status: 'empty', sessionEpoch: 'other', data: { project: { id: 'B' } } }), false);
  assert.equal(identity.projectId(), 'A');
  assert.equal(identity.lookup(refresh.request.id).displayProjectId, 'A');
  assert.equal(identity.lookup(refresh.request.id).answered, false);
  assert.equal(identity.epoch(), 'epoch');
  assert.equal(identity.receive({ ...snapshot, status: 'empty' }), true);
});
