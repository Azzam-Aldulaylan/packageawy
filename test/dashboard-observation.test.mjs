import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { DashboardObservation, OBSERVATION_RETRY_DELAYS_MS, OBSERVATION_ACTION_WAIT_MS } from '../out/host/dashboardObservation.js';
import { EXACT_WATCH_SWAP_TIMEOUT_MS } from '../out/host/exactFileWatchSwap.js';
import { FileChangeCoordinator } from '../out/core/cache/fileChangeCoordinator.js';
import { exactFileWatchMatcher } from '../out/host/platform/exactFileWatchMatcher.js';
import { observeProjectInput } from '../out/host/projectInputDependencies.js';
import { fakeClock, planFor, scope, deferred, until } from './helpers/exact-watch-swap-fixtures.mjs';

const candidate = id => ({ id, folder: { path: '/work' } });
function fixture() {
  const clock = fakeClock(), watches = [], published = [], notes = [], accepted = [];
  let value = 0, busy = false, fail = false, reads = 0, active = 0, peak = 0, reloads = 0;
  let current = candidate('a');
  const f = { clock, watches, published, notes, accepted,
    get value() { return value; }, set value(next) { value = next; },
    get fail() { return fail; }, set fail(next) { fail = next; },
    get reads() { return reads; }, get peak() { return peak; }, get reloads() { return reloads; },
    set busy(next) { busy = next; },
    emit(file = '/home/.npmrc', kind = 'change') {
      for (const watch of watches.filter(w => !w.closed)) if (watch.matches({ path: file, kind })) watch.listener({ path: file, kind });
    },
    select(id) { current = candidate(id); observation.cancel(); queue.discardPending(); },
    async read() {
      const selected = current;
      active++; peak = Math.max(peak, active);
      try {
        return await observation.read(selected, async () => {
          reads++;
          await f.onRead?.(reads);
          await observeProjectInput('/home/.npmrc', 'registry', 'read', async () => `${value}`);
          return { value, selection: selected.id };
        }, (snapshot, complete) => published.push({ ...snapshot, complete }), () => selected === current);
      } finally { active--; }
    },
  };
  const queue = new FileChangeCoordinator({ isBusy: () => busy, currentGeneration: () => 1,
    reload: async () => { reloads++; await f.read(); } });
  const observation = new DashboardObservation({ clock, scope: () => scope,
    platform: { watchExactFiles(request, listener) {
      const watch = { listener, request, matches: exactFileWatchMatcher(request, path.posix), closed: false };
      watches.push(watch);
      return { ready: Promise.resolve(fail ? { ready: false, reason: 'rejected' } : { ready: true, stage: 'subscriptions-installed' }),
        async updateExact(next) { watch.request = next; watch.matches = exactFileWatchMatcher(next, path.posix);
          return fail ? { ready: false, reason: 'rejected' } : { ready: true, stage: 'subscriptions-installed' }; },
        dispose() { watch.closed = true; } };
    } },
    accepted(selection, kind, preparing) { accepted.push({ selection, kind, preparing });
      if (!preparing) queue.notify(kind); },
    refresh() { queue.notify('configuration'); void queue.flush(); },
    note(complete, show, pending) { if (!pending) notes.push(complete); f.showNote = show; },
    swap: { plan: async inputs => f.plan?.(inputs) ?? planFor(inputs.map(i => i.path)),
      onState: (state, round) => f.onState?.(state, round) },
  });
  return Object.assign(f, { queue, observation, dispose() { queue.dispose(); observation.dispose(); } });
}

for (const phase of ['discovering', 'planning', 'registering', 'awaiting-readiness', 'rereading', 'revalidating', 'publishing']) {
  test(`accepted event during ${phase} is invalidated synchronously and incorporated before publication`, async t => {
    const f = fixture(); t.after(() => f.dispose()); await f.read();
    let fired = false;
    f.onState = state => {
      if (state !== phase || fired) return;
      fired = true; f.value++;
      const before = f.accepted.length; f.emit();
      assert.equal(f.accepted.length, before + 1);
      assert.equal(f.accepted.at(-1).preparing, true);
    };
    await f.read();
    assert.ok(fired); assert.equal(f.published.at(-1).value, 1);
    assert.equal(f.published.at(-1).complete, true);
    assert.equal(f.queue.hasPending, false, 'the swap owns preparation events');
  });
}

test('three startup backoff retries stop quietly and a later refresh recovers', async t => {
  const f = fixture(); t.after(() => f.dispose()); f.fail = true;
  await f.read();
  assert.deepEqual(f.notes, [false]);
  for (const [index, delay] of OBSERVATION_RETRY_DELAYS_MS.entries()) {
    f.clock.advance(delay - 1); assert.equal(f.reloads, index);
    f.clock.advance(1);
    await until(() => f.notes.length === index + 2 && f.clock.size === (index === 2 ? 0 : 1));
  }
  assert.equal(f.reloads, 3); assert.equal(f.peak, 1); assert.equal(f.showNote, false);
  f.clock.advance(100_000); assert.equal(f.reloads, 3);
  assert.equal(f.notes.at(-1), false);
  f.fail = false; await f.read();
  assert.equal(f.notes.at(-1), true); assert.equal(f.clock.size, 0);
});

test('busy retries use the same deferred owner and cannot overlap', async t => {
  const f = fixture(); t.after(() => f.dispose()); f.fail = true; await f.read();
  f.busy = true; f.clock.advance(2_000); await until(() => f.queue.hasDeferred);
  assert.equal(f.reloads, 0); f.fail = false; f.busy = false;
  await f.queue.flushAll(); assert.equal(f.reloads, 1); assert.equal(f.peak, 1);
});

test('only a previously working selection shows the note after all retries, including same-project reloads', async t => {
  const f = fixture(); t.after(() => f.dispose()); await f.read();
  f.plan = inputs => planFor(inputs.map(i => i.path), { complete: false });
  f.fail = true; await f.read(); assert.equal(f.showNote, false);
  for (const [index, delay] of OBSERVATION_RETRY_DELAYS_MS.entries()) {
    const count = f.notes.length;
    f.clock.advance(delay);
    await until(() => f.notes.length > count && !f.observation.pending);
    assert.equal(f.showNote, index === 2);
  }
  await f.read(); assert.equal(f.showNote, true);
  f.select('b'); await f.read(); assert.equal(f.showNote, false);
  for (const delay of OBSERVATION_RETRY_DELAYS_MS) {
    const count = f.notes.length; f.clock.advance(delay);
    await until(() => f.notes.length > count && !f.observation.pending);
    assert.equal(f.showNote, false);
  }
  f.fail = false; f.plan = undefined; await f.read(); assert.equal(f.showNote, false);
});

test('a failed reread cannot publish the preceding successful read as current', async t => {
  const f = fixture(); t.after(() => f.dispose()); await f.read();
  const previous = f.published.length;
  let calls = 0;
  f.onRead = () => { if (++calls === 2) throw Error('reread failed'); };
  await assert.rejects(f.read(), /reread failed/);
  assert.equal(f.published.length, previous);
  assert.equal(f.observation.complete, false);
});

test('unstable reads without delivered events cannot promote an incomplete fallback', async t => {
  const f = fixture(); t.after(() => f.dispose()); await f.read();
  const previous = f.published.length;
  f.onRead = () => { f.value++; };
  assert.equal(await f.read(), undefined);
  assert.equal(f.published.length, previous);
  assert.equal(f.observation.complete, false);
});

test('three healthy two second reads publish after the action wait has ended', async t => {
  const f = fixture(); t.after(() => f.dispose());
  f.onRead = () => new Promise(resolve => f.clock.setTimeout(resolve, 2_000));
  const reading = f.read();
  let actionDone = false;
  const action = f.observation.waitForActions().then(() => { actionDone = true; });
  f.clock.advance(2_000); await until(() => f.reads === 2);
  f.clock.advance(2_000); await until(() => f.reads === 3);
  f.clock.advance(OBSERVATION_ACTION_WAIT_MS - 4_000 - 1);
  await Promise.resolve(); assert.equal(actionDone, false);
  f.clock.advance(1); await action;
  assert.equal(f.observation.pending, true);
  assert.equal(f.published.length, 0);
  f.clock.advance(1_000); await reading;
  assert.equal(f.reads, 3);
  assert.equal(f.published.length, 1);
  assert.equal(f.published[0].complete, true);
  assert.equal(f.observation.pending, false);
  assert.equal(f.clock.size, 0);
});

test('a stuck preparation stops at its deadline after the action has returned', async t => {
  const f = fixture(); t.after(() => f.dispose());
  f.onRead = () => new Promise(() => {});
  const reading = f.read();
  const action = f.observation.waitForActions();
  f.clock.advance(OBSERVATION_ACTION_WAIT_MS); await action;
  assert.equal(f.observation.pending, true);
  f.clock.advance(EXACT_WATCH_SWAP_TIMEOUT_MS - OBSERVATION_ACTION_WAIT_MS - 1);
  await Promise.resolve(); assert.equal(f.observation.pending, true);
  f.clock.advance(1);
  assert.equal(await reading, undefined);
  assert.equal(f.observation.pending, false);
  assert.equal(f.observation.complete, false);
  assert.equal(f.published.length, 0);
});

test('successive swaps cannot extend an action wait past its own five second budget', async t => {
  const f = fixture(); t.after(() => f.dispose());
  const gates = [deferred(), deferred()];
  let calls = 0;
  f.onRead = () => gates[calls++].promise;
  const first = f.read();
  let actionDone = false;
  const action = f.observation.waitForActions().then(() => { actionDone = true; });
  f.clock.advance(4_000);
  const next = f.read();
  await first;
  f.clock.advance(999); await Promise.resolve(); assert.equal(actionDone, false);
  f.clock.advance(1); await action;
  assert.equal(f.observation.pending, true, 'new unfinished work remains fenced');
  f.observation.cancel(); gates.forEach(gate => gate.resolve()); await next;
});

for (const action of ['dispose', 'project switch']) {
  for (const phase of ['swap', 'retry']) test(`${action} cancels a pending ${phase}`, async () => {
    const f = fixture(), gate = deferred();
    if (phase === 'retry') { f.fail = true; await f.read(); }
    else { f.onRead = () => gate.promise; }
    const run = phase === 'swap' ? f.read() : undefined;
    if (phase === 'swap') await until(() => f.reads > 0);
    if (action === 'dispose') f.dispose(); else f.select('b');
    gate.resolve(); await run; f.clock.advance(100_000);
    assert.equal(f.clock.size, 0); assert.equal(f.reloads, 0);
    if (phase === 'swap') assert.equal(f.published.length, 0);
    f.dispose(); assert.ok(f.watches.every(w => w.closed));
  });
}

test('partial root coverage installs permitted watches, retains old inputs, and never claims complete', async t => {
  const f = fixture(); t.after(() => f.dispose()); await f.read();
  f.plan = inputs => planFor([...inputs.map(i => i.path), '/work/config'], { complete: false });
  await f.read();
  assert.equal(f.published.at(-1).complete, false);
  f.emit(); assert.equal(f.accepted.at(-1).preparing, false);
  assert.equal(f.queue.hasPending, true);
  for (let i = 0; i < 12; i++) await f.read();
  assert.ok(f.watches.filter(w => !w.closed).length <= 2, 'stable partial swaps share parent registrations');
  f.plan = undefined; await f.read(); assert.equal(f.notes.at(-1), true);
});

test('home parent activity delivers 10,000 shallow events and accepts no siblings', async t => {
  const f = fixture(); t.after(() => f.dispose()); await f.read();
  let raw = 0;
  for (let i = 0; i < 10_000; i++) {
    const watch = f.watches.find(w => !w.closed && w.request.parent === '/home');
    const event = { kind: ['create', 'change', 'delete'][i % 3], path: `/home/${['Downloads', '.cache', 'notes.txt', '.zsh_history'][i % 4]}-${i}` };
    raw++;
    // Host delivery uses the exact matcher, and the swap also rechecks raw host events.
    watch.listener(event);
  }
  assert.equal(raw, 10_000); assert.equal(f.accepted.length, 0); assert.equal(f.reloads, 0);
  t.diagnostic(`home parent: ${raw} delivered raw events, ${f.accepted.length} accepted, ${f.reloads} reloads (fake host)`);
});

test('a retry due during a slow scan waits for that scan to settle', async t => {
  const f = fixture(); t.after(() => f.dispose());
  let scanning = true;
  f.observation.options.isRefreshing = () => scanning;
  f.fail = true; await f.read();
  f.clock.advance(2_000); f.clock.advance(100_000);
  assert.equal(f.reloads, 0);
  scanning = false; f.fail = false; f.observation.resumeRetry();
  await until(() => f.notes.at(-1) === true);
  assert.equal(f.reloads, 1); assert.equal(f.peak, 1);
});

test('a synchronous project switch during discovery reserves the newer refresh owner', async t => {
  const f = fixture(); t.after(() => f.dispose());
  let newer;
  f.onState = state => {
    if (state !== 'discovering' || newer !== undefined) return;
    f.onState = undefined;
    f.select('b'); newer = f.read();
  };
  const old = await f.read(); await f.observation.whenSettled(); await newer;
  assert.equal(old, undefined);
  assert.equal(f.published.length, 1);
  assert.equal(f.published[0].selection, 'b');
  assert.equal(f.observation.complete, true);
});

