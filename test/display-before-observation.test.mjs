import test from 'node:test';
import assert from 'node:assert/strict';
import { displayBeforeObservation } from '../out/host/displayBeforeObservation.js';
import { DashboardObservation } from '../out/host/dashboardObservation.js';
import { deferred, fakeClock, planFor, scope } from './helpers/exact-watch-swap-fixtures.mjs';

function fixture(t, { failed, firstFailure, note = () => {}, publish = () => {}, applied = () => {}, retain = true, scan = async () => ({ status: 'succeeded' }) } = {}) {
  const reread = deferred(), release = deferred(), clock = fakeClock();
  const settlements = [], messages = [];
  let reads = 0, generation = 0, current = true;
  const project = { root: '/work/a' };
  const controller = {
    root: project.root, pending: false,
    readGeneration: () => generation,
    setObservationPending(value) { this.pending = value; },
    setObservationComplete() {},
    acceptInitialRead: () => retain,
    updateProjectSnapshot: () => ({ structurallyCurrent: true }),
    refreshInBackground: scan,
    scanRunning: () => true,
    settleProjectLoadFailure(error, root, token) {
      if (token !== generation) return false;
      settlements.push({ error, root, token }); return true;
    },
  };
  const observation = new DashboardObservation({ clock, scope: () => scope,
    platform: { watchExactFiles() { throw Error('no files need watching'); } },
    accepted() {}, refresh() {}, note,
    swap: { plan: async () => planFor([]) },
  });
  t.after(() => { release.resolve(); observation.dispose(); });
  const options = { observation, candidate: { id: 'a', folder: { path: '/work' } },
    discover: async () => {
      if (++reads === 1) { if (firstFailure) throw firstFailure; return project; }
      reread.resolve(); return release.promise;
    },
    publish, controller: () => controller, current: () => current,
    snapshot: p => p, applied, sink: { postMessage: m => messages.push(m) }, strict: true, failed,
  };
  const early = displayBeforeObservation(options);
  return { early, options, observation, reread, release, controller, settlements, messages, clock,
    supersede() { current = false; }, advanceRead() { generation++; } };
}

for (const code of ['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM', 'EISDIR', 'EIO']) {
  test(`late ${code} is carried to the entry policy with its exact final outcome`, async t => {
    const cause = Object.assign(Error('read failed'), { code });
    const outcome = { status: 'failed', error: { code, message: 'entry policy' } };
    const calls = [];
    const f = fixture(t, { failed: error => { calls.push(error); return outcome; } });
    await f.early; await f.reread.promise;
    f.release.reject(cause);
    await assert.rejects(f.observation.readSettled, error => error === cause);
    assert.equal(await f.observation.displaySettled, outcome);
    assert.deepEqual(calls, [cause]);
    assert.equal(f.settlements[0].error, cause);
    assert.equal(f.controller.pending, false);
    assert.equal(f.observation.pending, false);
  });
}

for (const first of [false, true]) {
  test(`${first ? 'first' : 'late'} unexpected read error reaches the caller unchanged`, async t => {
    const cause = new TypeError('programming error');
    const f = fixture(t, first ? { firstFailure: cause } : {});
    if (first) await assert.rejects(f.early, error => error === cause);
    else {
      await f.early; await f.reread.promise;
      f.release.reject(cause);
      await assert.rejects(f.observation.displaySettled, error => error === cause);
      assert.equal(f.settlements[0].error, cause);
    }
    assert.equal(f.observation.pending, false);
  });
}

for (const stop of ['cancel', 'supersede', 'dispose', 'newer disk read']) {
  test(`${stop} after early display cannot present a late failure or claim success`, async t => {
    const calls = [];
    const f = fixture(t, { failed: error => calls.push(error) });
    await f.early; await f.reread.promise;
    if (stop === 'cancel') f.observation.cancel();
    else if (stop === 'dispose') f.observation.dispose();
    else if (stop === 'supersede') f.supersede();
    else f.advanceRead();
    f.release.reject(new SyntaxError('late invalid bytes'));
    assert.deepEqual(await f.observation.displaySettled, { status: 'superseded' });
    assert.deepEqual(calls, []);
    assert.deepEqual(f.settlements, []);
    assert.deepEqual(f.messages, []);
    assert.equal(f.observation.pending, false);
  });
}

test('an unexpected status callback failure settles the read owner instead of leaving waiters pending', async t => {
  const cause = new Error('status delivery failed');
  const f = fixture(t, { note: () => { throw cause; } });
  await assert.rejects(f.early, error => error === cause);
  await f.observation.whenSettled();
  assert.equal(f.observation.pending, false);
  assert.equal(f.clock.size, 0);
});


for (const boundary of ['early publication', 'final publication', 'failure policy', 'final status']) {
  test(`${boundary} exception remains observable and settles the owner`, async t => {
    const cause = new TypeError(`${boundary} failed`);
    const f = fixture(t, {
      ...(boundary === 'early publication' ? { publish: () => { throw cause; } } : {}),
      ...(boundary === 'final publication' ? { applied: () => { throw cause; } } : {}),
      ...(boundary === 'failure policy' ? { failed: () => { throw cause; } } : {}),
      ...(boundary === 'final status' ? { note: (_complete, _show, pending) => { if (!pending) throw cause; } } : {}),
    });
    if (boundary === 'early publication') await assert.rejects(f.early, error => error === cause);
    else {
      await f.early; await f.reread.promise;
      if (boundary === 'failure policy') f.release.reject(Error('original read failure'));
      else f.release.resolve({ root: '/work/a' });
      await assert.rejects(f.observation.displaySettled, error => error === cause);
    }
    await f.observation.whenSettled();
    assert.equal(f.observation.pending, false);
    assert.equal(f.clock.size, ['early publication', 'failure policy'].includes(boundary) ? 1 : 0, 'read failures alone retain a bounded retry');
  });
}


test('the final read result carries validated bytes without waiting for its display scan', async t => {
  const scan = deferred(), entered = deferred();
  t.after(() => scan.resolve({ status: 'succeeded' }));
  const f = fixture(t, { retain: false, scan: () => { entered.resolve(); return scan.promise; } });
  await f.early; await f.reread.promise;
  const validated = { root: '/work/a', manifestText: 'validated bytes' };
  f.release.resolve(validated);
  assert.equal(await f.observation.readSettled, validated);
  await entered.promise;
  let displayed = false;
  const display = f.observation.displaySettled.then(outcome => { displayed = true; return outcome; });
  await Promise.resolve();
  assert.equal(displayed, false, 'network display work has a separate completion');
  scan.resolve({ status: 'succeeded' });
  assert.deepEqual(await display, { status: 'succeeded' });
});


test('synchronous supersession during status delivery preserves the newer display owner', async t => {
  const f = fixture(t);
  await f.early; await f.reread.promise;
  f.release.resolve({ root: '/work/a' });
  await f.observation.displaySettled;
  let newest, readOwner, displayOwner, reentered = false;
  f.observation.options.note = (_complete, _show, pending) => {
    if (!pending || reentered) return;
    reentered = true;
    newest = displayBeforeObservation(f.options);
    readOwner = f.observation.readSettled;
    displayOwner = f.observation.displaySettled;
  };
  const superseded = displayBeforeObservation(f.options);
  assert.equal(f.observation.readSettled, readOwner);
  assert.equal(f.observation.displaySettled, displayOwner);
  assert.equal(await superseded, undefined);
  assert.equal((await newest).root, '/work/a');
  assert.equal((await readOwner).root, '/work/a');
  await displayOwner;
  assert.equal(f.observation.pending, false);
});
