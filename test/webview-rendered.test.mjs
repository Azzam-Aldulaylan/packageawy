import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import ts from 'typescript';

const source = readFileSync('webview/src/snapshotRender.ts', 'utf8');
const javaScript = ts.transpileModule(source, {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022 },
}).outputText;
const { createSnapshotRenderTracker } = await import(
  `data:text/javascript;base64,${Buffer.from(javaScript).toString('base64')}`
);

function webview(enabled = true, send = () => {}) {
  let nextId = 1;
  const pending = new Map();
  const messages = [];
  const attempts = [];
  const timers = new Map();
  const visibility = new Set();
  let now = 0;
  const retries = {
    set(callback, delayMs) { const id = nextId++; timers.set(id, { callback, at: now + delayMs }); return id; },
    clear(id) { timers.delete(id); }, now: () => now,
    onVisible(callback) { visibility.add(callback); return () => visibility.delete(callback); },
  };
  const frames = {
    request: callback => { const id = nextId++; pending.set(id, callback); return id; },
    cancel: id => pending.delete(id),
  };
  const mount = () => createSnapshotRenderTracker(enabled, message => {
    attempts.push({ generatedAt: message.generatedAt, at: now });
    send(message, attempts.length);
    messages.push(message);
  }, frames, retries);
  return {
    messages, attempts, mount, schedule: mount(),
    visible() { for (const callback of [...visibility]) callback(); },
    get listeners() { return visibility.size; },
    get timerCount() { return timers.size; },
    takeTimer() { const [id, timer] = timers.entries().next().value; timers.delete(id); return timer.callback; },
    get callbacks() { return [...pending.values(), ...[...timers.values()].map(timer => timer.callback), ...visibility]; },
    advance(ms, runTimers = true) {
      const target = now + ms;
      while (runTimers) {
        const due = [...timers.entries()].filter(([, timer]) => timer.at <= target).sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        timers.delete(due[0]); now = due[1].at; due[1].callback();
      }
      now = target;
    },
    frame() {
      const callbacks = [...pending.values()];
      pending.clear();
      for (const callback of callbacks) callback();
    },
    get pendingCount() { return pending.size; },
  };
}

test('a committed snapshot is acknowledged after its second frame, once per distinct generatedAt', () => {
  const view = webview();
  let measured = 0;
  view.schedule('first', () => measured++);
  assert.deepEqual(view.messages, []);
  view.frame();
  assert.deepEqual(view.messages, []);
  assert.equal(measured, 0);
  view.frame();
  assert.deepEqual(view.messages, [{ type: 'rendered', generatedAt: 'first' }]);
  assert.equal(measured, 1);
  for (const generatedAt of ['first', 'second', 'first']) {
    view.schedule(generatedAt);
    view.frame(); view.frame();
  }
  assert.deepEqual(view.messages.map(message => message.generatedAt), ['first', 'second']);
});

for (const elapsedFrames of [0, 1]) {
  test(`cleanup cancels a superseded snapshot after ${elapsedFrames} frames`, () => {
    const view = webview();
    let measured = false;
    const cleanup = view.schedule('superseded', () => { measured = true; });
    if (elapsedFrames === 1) view.frame();
    cleanup();
    assert.equal(view.pendingCount, 0);
    view.schedule('replacement');
    view.frame(); view.frame();
    assert.equal(measured, false);
    assert.deepEqual(view.messages, [{ type: 'rendered', generatedAt: 'replacement' }]);
    view.schedule('superseded');
    view.frame(); view.frame();
    assert.equal(view.messages.at(-1).generatedAt, 'superseded', 'cancellation does not mark a snapshot acknowledged');
  });
}

test('a webview reload acknowledges a warm replay with its original generatedAt again', () => {
  const view = webview();
  const generatedAt = '2020-01-01T00:00:00.000Z';
  view.schedule(generatedAt);
  view.frame(); view.frame();
  const reloaded = view.mount();
  reloaded(generatedAt);
  view.frame(); view.frame();
  assert.deepEqual(view.messages, [
    { type: 'rendered', generatedAt }, { type: 'rendered', generatedAt },
  ]);
});

test('the flag disables acknowledgements while keeping the existing render measurement', () => {
  const view = webview(false);
  view.schedule('silent');
  assert.equal(view.pendingCount, 0);
  let measured = false;
  view.schedule('measured', () => { measured = true; });
  view.frame(); view.frame();
  assert.equal(measured, true);
  assert.deepEqual(view.messages, []);
});


test('a throwing send retries without another commit and measures only on the frame path', () => {
  const view = webview(true, (_message, attempt) => { if (attempt < 3) throw new Error('send failed'); });
  let measured = 0;
  view.schedule('retry', () => measured++);
  view.visible(); view.advance(1000);
  assert.equal(view.attempts.length, 0);
  view.frame(); view.visible(); view.advance(1000);
  assert.equal(view.attempts.length, 0);
  view.frame();
  assert.equal(measured, 1);
  view.advance(99); view.visible();
  assert.equal(view.attempts.length, 1);
  view.advance(1);
  assert.equal(view.attempts.length, 2);
  view.advance(199); view.visible();
  assert.equal(view.attempts.length, 2);
  view.advance(1);
  assert.deepEqual(view.attempts.map(attempt => attempt.at), [2000, 2100, 2300]);
  assert.deepEqual(view.messages, [{ type: 'rendered', generatedAt: 'retry' }]);
  assert.equal(measured, 1);
  assert.equal(view.listeners, 0);
  assert.equal(view.timerCount, 0);
});

test('visibility and a queued retry share one successful send gate', () => {
  const view = webview(true, (_message, attempt) => { if (attempt === 1) throw new Error('send failed'); });
  view.schedule('race'); view.frame(); view.frame();
  const competingCallbacks = view.callbacks;
  view.advance(100, false);
  view.visible();
  for (const callback of competingCallbacks) callback();
  for (let i = 0; i < 10; i++) view.visible();
  view.advance(1000);
  assert.equal(view.attempts.length, 2);
  assert.deepEqual(view.messages, [{ type: 'rendered', generatedAt: 'race' }]);
  assert.equal(view.timerCount, 0);
  assert.equal(view.listeners, 0);
});

test('repeated visibility events and effect restarts never renew an exhausted attempt budget', () => {
  const view = webview(true, () => { throw new Error('send failed'); });
  view.schedule('exhausted'); view.frame(); view.frame();
  for (let i = 0; i < 10; i++) view.visible();
  assert.equal(view.attempts.length, 1);
  view.advance(100);
  view.schedule('exhausted'); view.visible(); view.frame(); view.visible(); view.frame();
  assert.equal(view.attempts.length, 2);
  view.advance(200);
  for (let i = 0; i < 10; i++) { view.visible(); view.schedule('exhausted'); view.frame(); view.frame(); }
  view.advance(5000);
  assert.equal(view.attempts.length, 3);
  assert.deepEqual(view.messages, []);
  assert.equal(view.listeners, 0);
  assert.equal(view.timerCount, 0);
});

for (const unmount of [false, true]) {
  test(`${unmount ? 'unmount' : 'supersession'} cancels retries and already queued callbacks`, () => {
    const view = webview(true, message => { if (message.generatedAt === 'old') throw new Error('send failed'); });
    const cleanup = view.schedule('old'); view.frame(); view.frame();
    const queued = view.callbacks;
    if (unmount) cleanup();
    else view.schedule('new');
    queued.forEach(callback => callback());
    view.advance(1000); view.visible(); view.frame(); view.frame();
    assert.equal(view.attempts.filter(attempt => attempt.generatedAt === 'old').length, 1);
    assert.deepEqual(view.messages.map(message => message.generatedAt), unmount ? [] : ['new']);
    assert.equal(view.listeners, 0);
    assert.equal(view.timerCount, 0);
  });
}


test('a stale timer callback cannot replace a retry scheduled by visibility', () => {
  const view = webview(true, (_message, attempt) => { if (attempt < 3) throw new Error('send failed'); });
  view.schedule('race'); view.frame(); view.frame();
  const staleCallbacks = view.callbacks;
  view.advance(100, false); view.visible();
  assert.equal(view.attempts.length, 2);
  staleCallbacks.forEach(callback => callback());
  assert.equal(view.timerCount, 1);
  view.advance(200, false); view.visible();
  assert.equal(view.messages.length, 1);
  assert.equal(view.timerCount, 0);
});

test('an early retry timer waits for the remaining backoff instead of losing the retry', () => {
  const view = webview(true, (_message, attempt) => { if (attempt === 1) throw new Error('send failed'); });
  view.schedule('early'); view.frame(); view.frame();
  const earlyCallback = view.takeTimer();
  view.advance(99, false); earlyCallback();
  assert.equal(view.attempts.length, 1);
  assert.equal(view.timerCount, 1);
  view.advance(1);
  assert.equal(view.messages.length, 1);
});
