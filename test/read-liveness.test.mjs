import test from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import vm from 'node:vm';
import ts from 'typescript';
import { readFile } from 'node:fs/promises';
import { RequestDelivery, RequestHistory, waitForUser, shareRequest, joinRequest, USER_WAIT_LIMIT_MS } from '../out/host/requestContext.js';
import { RpcPlatform } from '../out/host/platform/rpc/rpcPlatform.js';
import { fakeClient, init } from './helpers/rpc-client.mjs';
import { CancellationTokenSource } from '../out/host/platform/cancellation.js';
import { READ_LIFETIMES_MS, REQUEST_FAMILIES, REPLY_FLOWS, isHostToWebviewMessage } from '../out/host/webviewProtocol.js';

const bundle = await build({ entryPoints: ['webview/src/pendingRequests.ts'], bundle: true, write: false, platform: 'node', format: 'cjs' });
const module = { exports: {} }; vm.runInNewContext(bundle.outputFiles[0].text, { module, exports: module.exports });
const { createPendingRequests } = module.exports;
const vsCodeSource = await readFile('src/host/platform/vscode/vsCodePlatform.ts', 'utf8');
const vsCodeParsed = ts.createSourceFile('platform.ts', vsCodeSource, ts.ScriptTarget.Latest, true);
const vsCodeClass = vsCodeParsed.statements.find(node => ts.isClassDeclaration(node) && node.name?.text === 'VsCodePlatform');
function vsCodeMethod(name, vscode) {
  const method = vsCodeClass.members.find(node => node.name?.getText(vsCodeParsed) === name);
  const code = ts.transpileModule(method.getText(vsCodeParsed).replace(`async ${name}`, `async function ${name}`),
    { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  return vm.runInNewContext(`${code}\n${name}`, { vscode, waitForUser, toVsCodeToken: token => ({ token, dispose() {} }) });
}
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };
const actions = ['ready', 'load-upgrade-targets', 'upgrade', 'bulk-remove', 'analyze-remediation', 'where-used',
  'analyze-cleanup', 'analyze-smart-cleanup-metadata', 'analyze-removal-impact', 'retry-upgrade-enrichment', 'inspect-recovery'];

function fixture(t) {
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout', 'Date'], now: 0 });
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


test('a new ready joining controller creation inherits an open user prompt without extending silence rules', async t => {
  const f = fixture(t), gate = deferred(), first = f.context('refresh', 'picker-owner');
  let shared;
  f.register(first);
  const original = f.delivery.run(first, async () => { shared = shareRequest(waitForUser('picker', opened => { opened(); return gate.promise; })); await shared; });
  const next = f.context('ready', 'picker-joiner');
  f.register(next);
  const joined = f.delivery.run(next, async () => {
    await joinRequest(shared);
    const message = f.delivery.prepare({ status: 'fatal-error', error: { code: 'NoProjectSelectedError', message: 'Select a project.' } });
    assert.ok(message); f.pending.receive(message);
  });
  assert.equal(f.history.facts(next.id, 'read-only', 'blocked').waitingForUser, true);
  f.advance(USER_WAIT_LIMIT_MS - 1000);
  assert.deepEqual(f.unavailable, []);
  assert.ok(f.posted.filter(m => m.delivery.context.id === next.id).every(m => m.waitingForUser === true));
  gate.resolve(); await Promise.all([original, joined]);
  assert.equal(f.history.facts(next.id, 'read-only', 'blocked').waitingForUser, undefined);
  f.advance(45_000); assert.deepEqual(f.unavailable, []);
});

for (const prompt of ['picker', 'modal']) test(`an unanswered ${prompt} RPC without open confirmation expires normally over an hour`, async t => {
  const f = fixture(t), ctx = f.context('refresh'), gate = deferred();
  const method = prompt === 'picker' ? 'window/showQuickPick' : 'window/showModal';
  const client = fakeClient({ [method]: () => gate.promise });
  const platform = new RpcPlatform(client, init());
  f.register(ctx);
  const task = f.delivery.run(ctx, async () => {
    if (prompt === 'picker') await platform.showQuickPick([{ label: 'A', value: 'A' }], { title: '', placeholder: '', matchOnDescription: false, matchOnDetail: false });
    else await platform.showModalWarning('Choose', '', ['A']);
  });
  await new Promise(setImmediate);
  const lifetime = READ_LIFETIMES_MS[ctx.family];
  assert.equal(f.history.facts(ctx.id, 'read-only', 'allowed').waitingForUser, undefined);
  f.advance(lifetime - 1000); assert.deepEqual(f.unavailable, []);
  f.advance(1000); assert.deepEqual(f.unavailable, [ctx.id]);
  const count = f.posted.length;
  f.advance(3_600_000 - lifetime);
  assert.equal(f.posted.length, count);
  assert.ok(f.posted.every(message => !Object.hasOwn(message, 'waitingForUser')));
  assert.equal(client.requests.length, 1);
  assert.deepEqual(client.notifications, []);
  if (prompt === 'picker') client.emit('window/promptOpened', { promptId: client.requests[0].params.promptId });
  f.advance(60_000); assert.equal(f.posted.length, count, 'late confirmation cannot revive an expired read');
  gate.resolve(); await task;
});

test('a confirmed RPC prompt can pause a read for at most ten minutes without retries or cancellation', async t => {
  const f = fixture(t), ctx = f.context('refresh'), gate = deferred();
  const client = fakeClient({ 'window/showQuickPick': () => gate.promise });
  const platform = new RpcPlatform(client, init());
  f.register(ctx);
  const task = f.delivery.run(ctx, () => platform.showQuickPick([{ label: 'A', value: 'A' }], { title: '', placeholder: '', matchOnDescription: false, matchOnDetail: false }));
  await new Promise(setImmediate);
  const promptId = client.requests[0].params.promptId;
  client.emit('window/promptOpened', { promptId: 'another-prompt' });
  assert.equal(f.history.facts(ctx.id, 'read-only', 'allowed').waitingForUser, undefined);
  client.emit('window/promptOpened', { promptId });
  assert.equal(f.history.facts(ctx.id, 'read-only', 'allowed').waitingForUser, true);
  f.advance(USER_WAIT_LIMIT_MS - 1000); assert.deepEqual(f.unavailable, []);
  f.advance(1000);
  assert.equal(f.history.facts(ctx.id, 'read-only', 'allowed').waitingForUser, undefined);
  assert.equal(Object.hasOwn(f.posted.at(-1), 'waitingForUser'), false);
  client.emit('window/promptOpened', { promptId });
  f.advance(READ_LIFETIMES_MS[ctx.family] - 1000); assert.deepEqual(f.unavailable, []);
  f.advance(1000); assert.deepEqual(f.unavailable, [ctx.id]);
  f.advance(3_600_000);
  assert.equal(client.requests.length, 1);
  assert.deepEqual(client.notifications, []);
  gate.resolve(); await task;
});

for (const outcome of ['selected', 'active', 'escape', 'cancel', 'already cancelled']) {
  test(`VS Code picker settles once for ${outcome}`, async t => {
    const source = new CancellationTokenSource();
    t.after(() => source.dispose());
    const active = new Set();
    const accept = new Set();
    const hide = new Set();
    const subscribe = (listeners, handler) => {
      listeners.add(handler);
      return { dispose: () => listeners.delete(handler) };
    };
    const emit = listeners => {
      for (const handler of [...listeners]) handler();
    };
    let visible = false;
    let disposed = 0;
    let resolutions = 0;
    const picker = {
      activeItems: [],
      selectedItems: [],
      onDidChangeActive: handler => subscribe(active, handler),
      onDidAccept: handler => subscribe(accept, handler),
      onDidHide: handler => subscribe(hide, handler),
      show() { visible = true; },
      dispose() {
        disposed++;
        visible = false;
        emit(hide);
      },
    };
    const show = vsCodeMethod('showQuickPick', { window: { createQuickPick: () => picker } });
    const item = { label: 'Project', value: { path: '/work/project' } };
    if (outcome === 'already cancelled') source.cancel();
    const result = show([item], { title: 'Select a project', placeholder: 'Filter projects',
      matchOnDescription: false, matchOnDetail: false }, source.token).then(value => {
      resolutions++;
      return value;
    });
    t.after(() => source.cancel());

    if (outcome !== 'already cancelled') {
      picker.value = 'no matching project';
      emit(active);
      emit(accept);
      await new Promise(setImmediate);
      assert.equal(resolutions, 0);
      assert.equal(visible, true);
      assert.equal(disposed, 0);

      if (outcome === 'escape') {
        visible = false;
        emit(hide);
      }
      if (outcome === 'cancel') source.cancel();
      picker.value = item.label;
      picker[outcome === 'active' ? 'activeItems' : 'selectedItems'] = [item];
      emit(active);
      emit(accept);
      emit(accept);
      emit(hide);
      source.cancel();
    }

    const expected = outcome === 'selected' || outcome === 'active' ? item.value : undefined;
    assert.equal(await result, expected);
    emit(accept);
    emit(hide);
    source.cancel();
    await new Promise(setImmediate);
    assert.equal(resolutions, 1);
    assert.equal(disposed, 1);
    assert.equal(visible, false);
    assert.equal(active.size + accept.size + hide.size, 0);
  });
}

for (const prompt of ['picker', 'modal']) test(`an unconfirmed VS Code ${prompt} keeps normal deadlines for an hour`, async t => {
  const f = fixture(t), ctx = f.context('refresh'), gate = deferred();
  let opened, calls = 0, disposed = 0;
  const picker = {
    onDidChangeActive(fn) { opened = fn; return { dispose() {} }; },
    onDidAccept() { return { dispose() {} }; },
    onDidHide(fn) { gate.promise.then(fn); return { dispose() {} }; },
    show() { calls++; }, dispose() { disposed++; },
  };
  const api = { window: { createQuickPick: () => picker, showWarningMessage: () => { calls++; return gate.promise; } } };
  const show = vsCodeMethod(prompt === 'picker' ? 'showQuickPick' : 'showModalWarning', api);
  f.register(ctx);
  const task = f.delivery.run(ctx, async () => {
    if (prompt === 'picker') await show([{ label: 'A', value: 'A' }], { title: '', placeholder: '', matchOnDescription: false, matchOnDetail: false });
    else await show('Choose', '', ['A']);
  });
  const lifetime = READ_LIFETIMES_MS[ctx.family];
  f.advance(lifetime - 1000); assert.deepEqual(f.unavailable, []);
  f.advance(1000); assert.deepEqual(f.unavailable, [ctx.id]);
  f.advance(3_600_000 - lifetime);
  assert.equal(calls, 1);
  assert.equal(disposed, 0, 'expiry leaves the IDE prompt alone');
  assert.ok(f.posted.every(message => !Object.hasOwn(message, 'waitingForUser')));
  if (prompt === 'picker') assert.equal(typeof opened, 'function');
  gate.resolve(); await task;
});

test('a shared prompt loses its wait at the original cap for a later joining request', async t => {
  const f = fixture(t), gate = deferred(), first = f.context('refresh', 'owner');
  f.register(first);
  let shared;
  const original = f.delivery.run(first, async () => {
    shared = shareRequest(waitForUser('picker', opened => { opened(); return gate.promise; }));
    await shared;
  });
  f.advance(300_000);
  const next = f.context('ready', 'joiner'); f.register(next);
  const joined = f.delivery.run(next, () => joinRequest(shared));
  assert.equal(f.history.facts(next.id, 'read-only', 'allowed').waitingForUser, true);
  f.advance(300_000);
  assert.equal(f.history.facts(first.id, 'read-only', 'allowed').waitingForUser, undefined);
  assert.equal(f.history.facts(next.id, 'read-only', 'allowed').waitingForUser, undefined);
  f.advance(READ_LIFETIMES_MS[next.family]);
  assert.ok(f.unavailable.includes(next.id));
  gate.resolve(); await Promise.all([original, joined]);
});
