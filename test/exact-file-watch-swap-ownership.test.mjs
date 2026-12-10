import assert from 'node:assert/strict';
import test from 'node:test';
import path from 'node:path';
import { ExactFileWatchPool } from '../out/host/exactFileWatchPool.js';
import { EXACT_WATCH_REGISTRATION_LIMIT } from '../out/host/exactFileWatchSwap.js';
import { fixture, until, change, planFor, ready } from './helpers/exact-watch-swap-fixtures.mjs';

test('retiring callback disposal releases shared committed and candidate ownership permanently', async () => {
  const f = fixture();
  await f.commit();
  f.onState = state => { if (state === 'retiring') f.swapper.dispose(); };
  await f.commit({ context: 'same-project' });
  assert.equal(f.live.length, 0);
  assert.ok(f.registrations.every(registration => registration.disposals === 1));
  assert.equal(f.clock.size, 0);
});

test('cancelled factories for the same parent have a separate reservation bound and recover after cleanup', async () => {
  const f = fixture();
  f.lateFactory = true;
  for (let i = 0; i < EXACT_WATCH_REGISTRATION_LIMIT; i++) {
    const run = f.start();
    await until(() => f.registrations.length === i + 1);
    run.cancel();
    assert.equal((await run.result).status, 'cancelled');
  }
  const blocked = f.start();
  // Old code invokes another factory and then stalls. The fake deadline makes that failure deterministic.
  await until(() => f.registrations.length > EXACT_WATCH_REGISTRATION_LIMIT || f.states.at(-1)?.state === 'incomplete');
  if (f.registrations.length > EXACT_WATCH_REGISTRATION_LIMIT) f.clock.advance(60_000);
  assert.equal((await blocked.result).reason, 'registration-limit');
  assert.equal(f.registrations.length, EXACT_WATCH_REGISTRATION_LIMIT);
  for (const registration of f.registrations) registration.factory.resolve(registration.watcher);
  await until(() => f.registrations.every(registration => registration.disposals === 1));
  f.lateFactory = false;
  await f.commit();
  f.swapper.dispose();
});

test('disjoint exact identities reuse the parent and retain old coverage until publication', async () => {
  const f = fixture();
  await f.commit();
  const original = f.registrations[0];
  f.values = ['/work/b'];
  let sent = false;
  f.onState = state => {
    if (state === 'awaiting-readiness' && !sent) {
      sent = true;
      f.emit(change('/work/a'));
      f.emit(change('/work/b'));
    }
  };
  f.onPublish = () => assert.equal(original.disposals, 0);
  assert.equal((await f.commit({ context: 'same-project' })).rounds, 2);
  assert.equal(f.registrations.length, 1);
  assert.equal(original.disposals, 0);
  assert.deepEqual(original.request.files, ['/work/b']);
  f.emit(change('/work/a'));
  assert.equal(f.refreshes.length, 0);
  f.emit(change('/work/b'));
  assert.equal(f.refreshes.length, 1);
  f.swapper.dispose();
});

test('a fake sole owner invalidates synchronously and unions kinds through a held self-draining refresh', async () => {
  const pending = new Set(), accepted = [], order = [], drains = [];
  let scheduled = false;
  const f = fixture({
    onAcceptedEvent({ selection, event, preparing }) {
      accepted.push({ selection, event, preparing });
      order.push(`invalidate:${event.path}`);
      pending.add([event.path, event.oldPath].some(file => file?.endsWith('package-lock.json')) ? 'lockfile' : 'manifest');
    },
    requestRefresh() { scheduled = true; order.push('schedule'); },
  });
  f.values = ['/work/package.json', '/work/package-lock.json'];
  let injected = false;
  f.onState = state => {
    if (state === 'awaiting-readiness' && !injected) {
      injected = true;
      f.emit(change('/work/package.json'));
    }
  };
  assert.equal((await f.commit()).rounds, 2);
  assert.equal(accepted[0]?.preparing, true);
  assert.deepEqual([...pending], ['manifest']);
  pending.clear(); order.length = 0;
  f.emit(change('/work/package.json'));
  f.emit({ kind: 'delete', path: '/work/package-lock.json' });
  assert.equal(scheduled, true);
  assert.deepEqual([...pending], ['manifest', 'lockfile']);
  assert.deepEqual(order, ['invalidate:/work/package.json', 'schedule', 'invalidate:/work/package-lock.json']);
  assert.equal(accepted.at(-1).event.kind, 'delete');
  // Fake owner captures each batch before eviction and drains again after its held reload.
  while (pending.size) {
    const kinds = new Set(pending);
    pending.clear();
    order.push(kinds.has('lockfile') ? 'evict-lockfile' : 'keep-lockfile');
    drains.push(kinds);
    if (drains.length === 1) {
      for (let i = 0; i < 300; i++) f.emit(change('/work/package.json'));
      f.emit({ kind: 'rename', oldPath: '/work/package-lock.json', path: '/away/retired-lock' });
    }
    await Promise.resolve();
  }
  assert.deepEqual(drains.map(kinds => [...kinds]), [['manifest', 'lockfile'], ['manifest', 'lockfile']]);
  assert.equal(order.filter(item => item === 'schedule').length, 1);
  f.swapper.dispose();
});

for (const cause of [Object.assign(Error('missing manifest'), { code: 'ENOENT' }), new SyntaxError('invalid JSON'), Error('unexpected')]) {
  test(`discovery failure preserves the original ${cause.message} cause without rejecting`, async () => {
    const f = fixture();
    const result = await f.start({ discover: async () => { throw cause; } }).result;
    assert.equal(result.status, 'incomplete');
    assert.equal(result.reason, 'read');
    assert.equal(result.cause, cause);
    assert.equal(f.live.length, 0);
    f.swapper.dispose();
  });
}

for (const outcome of ['ready', 'rejected', 'cancelled']) {
  test(`shared-parent filter update ${outcome} waits for acknowledgement and preserves old ownership`, async () => {
    const f = fixture();
    await f.commit();
    const updates = [];
    f.onUpdate = () => new Promise(resolve => updates.push(resolve));
    f.values = ['/work/b'];
    const run = f.start({ context: 'same-project' });
    await until(() => updates.length === 1);
    assert.equal(f.publications.length, 1);
    assert.equal(f.reads, 4);
    assert.deepEqual(f.registrations[0].request.files, ['/work/a', '/work/b']);
    if (outcome === 'cancelled') run.cancel();
    updates[0](outcome === 'rejected' ? { ready: false, reason: 'rejected' } : { ready: true, stage: 'parents-loaded' });
    if (outcome === 'ready') {
      // Retiring the previous owner narrows the mutable filter after publication.
      await until(() => updates.length === 2);
      updates[1]({ ready: true, stage: 'parents-loaded' });
    }
    const result = await run.result;
    assert.equal(result.status, { ready: 'complete', rejected: 'incomplete', cancelled: 'cancelled' }[outcome]);
    if (outcome === 'rejected') assert.equal(result.retainedPrevious, true);
    assert.equal(f.registrations.length, 1);
    assert.equal(f.registrations[0].disposals, 0);
    f.swapper.dispose();
    assert.equal(f.live.length, 0);
  });
}

test('retirement can synchronously start the next swap without losing the published shared watch', async () => {
  const f = fixture();
  await f.commit();
  let next;
  f.onState = state => {
    if (state !== 'retiring' || next !== undefined) return;
    next = f.start({ context: 'same-project' });
  };
  await f.commit({ context: 'same-project' });
  assert.equal(f.registrations[0].disposals, 0);
  assert.equal((await next.result).status, 'complete');
  assert.equal(f.registrations.length, 1);
  f.swapper.dispose();
});


test('pool commit cannot restore a released owner on another committed owner registration', async () => {
  let disposals = 0;
  const pool = new ExactFileWatchPool(() => ({ ready: Promise.resolve(ready), dispose() { disposals++; } }), () => {}, path.posix);
  const plan = planFor(['/work/a']), identities = new Set(['/work/a']);
  const committed = Symbol('committed'), candidate = Symbol('candidate');
  pool.check(plan, committed, identities);
  await pool.ready(pool.acquire(plan, committed));
  pool.check(plan, candidate, identities);
  const lease = pool.acquire(plan, candidate);
  await pool.ready(lease);
  pool.release(candidate);
  pool.commit(candidate, lease, identities);
  pool.release(committed);
  assert.equal(disposals, 1);
});

test('a failed shared-parent update can recover on the next acknowledged replacement', async () => {
  const f = fixture();
  await f.commit();
  f.values = ['/work/b'];
  f.onUpdate = () => ({ ready: false, reason: 'rejected' });
  const failed = await f.start({ context: 'same-project' }).result;
  assert.equal(failed.reason, 'rejected');
  assert.equal(failed.retainedPrevious, true);
  f.onUpdate = undefined;
  await f.commit({ context: 'same-project' });
  assert.equal(f.registrations.length, 1);
  assert.deepEqual(f.registrations[0].request.files, ['/work/b']);
  f.swapper.dispose();
});


test('an unchanged filter retries after retirement times out and preserves committed coverage', async () => {
  const f = fixture();
  f.values = ['/work/a', '/work/b'];
  await f.commit();
  let updates = 0;
  f.onUpdate = () => { updates++; return { ready: false, reason: 'timeout' }; };
  f.values = ['/work/b'];
  await f.commit({ context: 'same-project' });
  await until(() => updates === 1);
  // Let the failed retirement finish before acquiring the identical filter again.
  for (let i = 0; i < 20; i++) await Promise.resolve();
  f.emit(change('/work/b'));
  assert.equal(f.refreshes.length, 1);
  const failed = await f.start({ context: 'same-project' }).result;
  assert.equal(failed.reason, 'timeout');
  assert.equal(failed.retainedPrevious, true);
  assert.equal(updates, 2, 'the identical failed retirement must be retried');
  f.emit(change('/work/b'));
  assert.equal(f.refreshes.length, 2);
  f.onUpdate = () => { updates++; return ready; };
  await f.commit({ context: 'same-project' });
  assert.equal(updates, 3);
  assert.equal(f.registrations.length, 1);
  assert.equal(f.registrations[0].disposals, 0);
  f.swapper.dispose();
});

test('one shared worker coalesces wanted filters while an uncancellable update finishes', async () => {
  const f = fixture();
  await f.commit();
  const updates = [];
  f.onUpdate = registration => new Promise(resolve => updates.push({ files: registration.request.files, resolve }));
  f.values = ['/work/obsolete'];
  const obsolete = f.start({ context: 'same-project' });
  await until(() => updates.length === 1);
  obsolete.cancel();
  await obsolete.result;
  f.values = ['/work/latest'];
  const latest = f.start({ context: 'same-project' });
  await until(() => f.states.at(-1)?.state === 'awaiting-readiness');
  assert.equal(updates.length, 1, 'later owners must share the existing worker');
  assert.equal(f.publications.length, 1);
  f.emit(change('/work/a'));
  updates[0].resolve(ready);
  await until(() => updates.length === 2);
  assert.deepEqual(updates[1].files, ['/work/a', '/work/latest']);
  assert.equal(f.publications.length, 1, 'an obsolete acknowledgement cannot authorize rereading');
  updates[1].resolve(ready);
  assert.equal((await latest.result).status, 'complete');
  await until(() => updates.length === 3);
  assert.deepEqual(updates[2].files, ['/work/latest']);
  updates[2].resolve(ready);
  f.swapper.dispose();
});
