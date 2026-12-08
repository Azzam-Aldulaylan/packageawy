import test from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import vm from 'node:vm';
import { RequestDelivery, RequestHistory } from '../out/host/requestContext.js';
import { READ_LIFETIMES_MS, REQUEST_FAMILIES, REPLY_FLOWS, isHostToWebviewMessage } from '../out/host/webviewProtocol.js';

const bundle = await build({ entryPoints: ['webview/src/pendingRequests.ts'], bundle: true, write: false, platform: 'node', format: 'cjs' });
const module = { exports: {} }; vm.runInNewContext(bundle.outputFiles[0].text, { module, exports: module.exports });
const { createPendingRequests } = module.exports;
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };
const actions = ['ready', 'load-upgrade-targets', 'upgrade', 'bulk-remove', 'analyze-remediation', 'where-used',
  'analyze-cleanup', 'analyze-smart-cleanup-metadata', 'analyze-removal-impact', 'retry-upgrade-enrichment', 'inspect-recovery'];

function fixture(t) {
  t.mock.timers.enable({ apis: ['setInterval', 'Date'], now: 0 });
  const unavailable = [], retired = [], posted = [], history = new RequestHistory();
  const pending = createPendingRequests({ monotonic: () => Date.now(), wall: () => Date.now(),
    query: () => { throw new Error('ordinary ticking must not reconcile'); },
    retire: id => retired.push(id), unavailable: read => unavailable.push(read.context.id) });
  const delivery = new RequestDelivery(() => 'project', () => 'allowed', history, message => {
    const prepared = delivery.prepare(message);
    assert.ok(prepared); assert.ok(isHostToWebviewMessage(prepared));
    posted.push(prepared); pending.receive(prepared);
  });
  t.after(() => delivery.dispose());
  const context = (type, id = type) => ({ id, epoch: delivery.epoch, action: type, family: REQUEST_FAMILIES[type], projectId: 'project' });
  const register = ctx => { history.register(ctx, '/root', false); pending.register({ type: ctx.action, request: { id: ctx.id, epoch: ctx.epoch } }, ctx.projectId); };
  const advance = ms => { for (let elapsed = 0; elapsed < ms; elapsed += 1000) { t.mock.timers.tick(1000); pending.tick(); } };
  return { unavailable, retired, posted, history, pending, delivery, context, register, advance };
}

for (const action of actions) test(`${action}: a healthy pending handler survives 45 s and a hung handler reaches its fixed lifetime`, async t => {
  const f = fixture(t), context = f.context(action), gate = deferred();
  f.register(context);
  const task = f.delivery.run(context, () => gate.promise);
  f.advance(60_000);
  assert.deepEqual(f.unavailable, []);
  assert.deepEqual(f.posted.map(m => m.sequence), [1, 2, 3, 4]);
  assert.ok(f.posted.every(m => m.delivery.context.id === context.id && m.delivery.context.epoch === context.epoch));
  const lifetime = READ_LIFETIMES_MS[context.family];
  f.advance(lifetime - 61_000); assert.deepEqual(f.unavailable, []);
  f.advance(1000); assert.deepEqual(f.unavailable, [context.id]);
  const count = f.posted.length; f.advance(60_000); assert.equal(f.posted.length, count, 'host liveness stops at the lifetime');
  assert.equal(f.history.facts(context.id, 'read-only', 'allowed').outcome, 'running', 'display expiry makes no outcome claim');
  gate.resolve(); await task;
});

test('settlement, terminal delivery, supersession, teardown, epoch replacement and disposal stop liveness', async t => {
  const f = fixture(t);
  const first = f.context('where-used', 'first'); f.register(first);
  const settled = deferred(), task = f.delivery.run(first, () => settled.promise);
  f.advance(15_000); settled.resolve(); await task;
  let count = f.posted.length; f.advance(15_000); assert.equal(f.posted.length, count);
  const second = f.context('where-used', 'second'); f.register(second);
  const terminal = deferred(); const terminalTask = f.delivery.run(second, async () => {
    // A terminal can precede the handler's final cleanup await.
    f.delivery.prepare({ status: 'usage-error', package: 'pkg', projectId: 'project', sessionId: 'dialog', attemptId: 'second', generation: 0,
      error: { code: 'FAILED', message: 'Done.' } });
    await terminal.promise;
  }, { type: 'where-used', package: 'pkg', attemptId: 'second' });
  f.advance(30_000); assert.equal(f.posted.length, count); terminal.resolve(); await terminalTask;
  const old = f.context('where-used', 'old'), newer = f.context('where-used', 'new');
  const oldGate = deferred(), newGate = deferred();
  const oldTask = f.delivery.run(old, () => oldGate.promise);
  const newTask = f.delivery.run(newer, () => newGate.promise);
  f.advance(15_000); assert.equal(f.posted.at(-1).delivery.context.id, 'new');
  assert.equal(f.posted.some(m => m.delivery.context.id === 'old'), false);
  await f.delivery.run(f.context('cancel-usage-analysis'), async () => {});
  count = f.posted.length; f.advance(30_000); assert.equal(f.posted.length, count);
  f.delivery.watchRead(f.context('upgrade')); f.delivery.epoch = 'new-epoch';
  f.advance(30_000); assert.equal(f.posted.length, count);
  f.delivery.watchRead(f.context('upgrade')); f.delivery.dispose();
  f.advance(30_000); assert.equal(f.posted.length, count);
  oldGate.resolve(); newGate.resolve(); await Promise.all([oldTask, newTask]);
});

test('duplicate and stale liveness sequences cannot extend the silence deadline', t => {
  const f = fixture(t), ctx = f.context('where-used'); f.register(ctx);
  const signal = sequence => ({ status: 'request-liveness', sequence, delivery: { kind: 'reply', context: ctx } });
  f.advance(30_000); f.pending.receive(signal(2));
  f.advance(30_000); f.pending.receive(signal(2)); f.pending.receive(signal(1));
  f.advance(14_000); assert.deepEqual(f.unavailable, []);
  f.advance(1000); assert.deepEqual(f.unavailable, [ctx.id]);
});

test('queued replacement attempts are recorded, sequenced and settled including superseded generations', t => {
  const f = fixture(t);
  const old = f.delivery.replacement('old', 'project', '/root');
  assert.equal(f.history.facts('old', 'read-only', 'allowed').outcome, 'running');
  old();
  const stop = f.delivery.replacement('new', 'project', '/root');
  assert.equal(f.history.facts('old', 'read-only', 'allowed').outcome, 'answered');
  f.advance(60_000);
  assert.ok(f.posted.every(m => m.delivery.context.id === 'new'));
  stop();
  assert.equal(f.history.facts('new', 'read-only', 'allowed').outcome, 'answered');
  const count = f.posted.length; f.advance(60_000); assert.equal(f.posted.length, count);
  for (let i = 0; i < 300; i++) f.delivery.replacement(`generation-${i}`, 'project', '/root')();
  assert.equal(f.history.facts('old', 'read-only', 'allowed').outcome, 'unknown', 'replacement history retains the 256-attempt bound');
});

test('liveness accepts only small sequenced read replies and does not inspect a pending result', async t => {
  const f = fixture(t), ctx = f.context('upgrade'); f.register(ctx);
  let traversed = 0;
  const payload = { get data() { traversed++; throw new Error('must never inspect a pending payload'); } };
  const gate = deferred(); const task = f.delivery.run(ctx, async () => { await gate.promise; void payload; });
  f.advance(60_000); assert.equal(traversed, 0);
  assert.deepEqual(Object.keys(f.posted[0]).sort(), ['delivery', 'sequence', 'status']);
  const signal = f.posted[0];
  for (const sequence of [0, -1, NaN, Infinity, 1.5, Number.MAX_SAFE_INTEGER + 1]) assert.equal(isHostToWebviewMessage({ ...signal, sequence }), false);
  assert.equal(isHostToWebviewMessage({ ...signal, delivery: { ...signal.delivery, context: f.context('confirm-remove') } }), false);
  assert.equal(isHostToWebviewMessage({ ...signal, delivery: undefined }), false);
  assert.equal(isHostToWebviewMessage({ ...signal, data: Array(1000).fill('large') }), false);
  assert.ok(actions.every(action => READ_LIFETIMES_MS[REQUEST_FAMILIES[action]] > 45_000));
  assert.ok(REPLY_FLOWS['upgrade-analysis'].progress.includes('upgrade-targets'));
  gate.resolve(); await task;
});

test('an exact read teardown cannot stop a newer request or act through a stale-session dispatch', async t => {
  const f = fixture(t), ctx = f.context('analyze-smart-cleanup-metadata'); f.register(ctx);
  const gate = deferred();
  const task = f.delivery.run(ctx, () => gate.promise, { type: 'analyze-smart-cleanup-metadata', requestId: 'current' });
  const cancel = f.context('cancel-smart-cleanup-metadata');
  await f.delivery.run(cancel, async () => {}, { type: 'cancel-smart-cleanup-metadata', requestId: 'old' });
  await f.delivery.run(cancel, async () => {}, { type: 'cancel-smart-cleanup-metadata', requestId: 'current' }, false);
  f.advance(60_000); assert.equal(f.posted.length, 4); assert.deepEqual(f.unavailable, []);
  await f.delivery.run(cancel, async () => {}, { type: 'cancel-smart-cleanup-metadata', requestId: 'current' });
  f.advance(30_000); assert.equal(f.posted.length, 4);
  gate.resolve(); await task;
});

test('a queued B1 replacement keeps its display live until its own maximum lifetime', t => {
  const f = fixture(t), ctx = f.context('where-used', 'replacement'); f.register(ctx);
  const stop = f.delivery.replacement(ctx.id, ctx.projectId, '/root');
  f.advance(60_000); assert.deepEqual(f.unavailable, []);
  f.advance(540_000); assert.deepEqual(f.unavailable, [ctx.id]);
  assert.equal(f.history.facts(ctx.id, 'read-only', 'allowed').outcome, 'running');
  const count = f.posted.length; f.advance(60_000); assert.equal(f.posted.length, count);
  stop(); assert.equal(f.history.facts(ctx.id, 'read-only', 'allowed').outcome, 'answered');
});

test('a rejected handler stops liveness without affecting change or status-query behavior', async t => {
  const f = fixture(t), gate = deferred();
  const task = f.delivery.run(f.context('upgrade'), async () => { await gate.promise; throw new Error('failed'); });
  f.advance(60_000); assert.equal(f.posted.length, 4);
  gate.resolve(); await assert.rejects(task, /failed/);
  for (const action of ['query-operation-status', 'confirm-remove', 'confirm-upgrade', 'confirm-remediation', 'start-recovery', 'apply-recovery', 'dismiss-recovery']) {
    f.delivery.watchRead(f.context(action));
  }
  f.advance(60_000); assert.equal(f.posted.length, 4);
});

test('queued replacements for other previously viewed packages cannot silence the visible replacement', async t => {
  const f = fixture(t), original = f.context('where-used', 'wire-foreground'), gate = deferred();
  const task = f.delivery.run(original, () => gate.promise, { type: 'where-used', package: 'visible', attemptId: 'foreground-attempt' });
  const first = f.delivery.replacement('visible-replacement', 'project', '/root', 'foreground-attempt');
  const sibling = f.delivery.replacement('other-package-replacement', 'project', '/root', 'other-predecessor');
  f.advance(60_000);
  assert.equal(f.posted.filter(m => m.delivery.context.id === original.id).length, 0, 'the replaced foreground heartbeat stops');
  assert.equal(f.posted.filter(m => m.delivery.context.id === 'visible-replacement').length, 4);
  assert.equal(f.posted.filter(m => m.delivery.context.id === 'other-package-replacement').length, 4);
  first(); sibling(); gate.resolve(); await task;
});
