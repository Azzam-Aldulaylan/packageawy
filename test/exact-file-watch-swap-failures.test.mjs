import assert from 'node:assert/strict';
import test from 'node:test';
import { EXACT_WATCH_SWAP_TIMEOUT_MS } from '../out/host/exactFileWatchSwap.js';
import { fixture, deferred, until, ready, change, planFor } from './helpers/exact-watch-swap-fixtures.mjs';

for (const context of ['startup', 'same-project', 'project-switch']) {
  for (const reason of ['rejected', 'malformed-reply', 'timeout', 'disconnected', 'disposed', 'promise rejection']) {
    test(`${context} applies incomplete observation rules to readiness ${reason}`, async () => {
      const f = fixture();
      if (context !== 'startup') await f.commit();
      const previous = [...f.live], publications = f.publications.length;
      f.values = ['/new/b'];
      f.autoReady = false;
      const run = f.start({ context, selection: context === 'project-switch' ? 'other' : 'project' });
      await until(() => f.registrations.length === previous.length + 1);
      const candidate = f.registrations.at(-1);
      if (reason === 'promise rejection') candidate.completion.reject(Error('rejected readiness promise'));
      else candidate.completion.resolve({ ready: false, reason });
      const result = await run.result;
      assert.equal(result.status, 'incomplete');
      assert.equal(result.reason, reason === 'promise rejection' ? 'rejected' : reason);
      assert.equal(result.retainedPrevious, context === 'same-project');
      assert.equal(result.observation, 'incomplete');
      assert.equal(result.evidenceFreshness, false);
      assert.equal(result.reviveRemovalEvidence, false);
      assert.ok(result.snapshot.number > 0);
      assert.equal(f.publications.length, publications);
      assert.equal(candidate.disposals, 1);
      assert.ok(previous.every(registration => registration.disposals === (context === 'same-project' ? 0 : 1)));
      assert.equal(f.clock.size, 0);
      f.emit(change());
      assert.equal(f.refreshes.length, context === 'same-project' ? 1 : 0);
      candidate.completion.resolve(ready);
      f.swapper.dispose();
      assert.ok(f.registrations.every(registration => registration.disposals === 1));
    });
  }
}

for (const context of ['startup', 'same-project', 'project-switch']) {
  for (const failure of ['coverage', 'read', 'plan', 'round-limit', 'publish']) {
    test(`${context} applies the same retention rules to ${failure}`, async () => {
      const f = fixture();
      if (context !== 'startup') await f.commit();
      const old = [...f.live], count = f.publications.length;
      f.values = ['/new/b'];
      if (failure === 'coverage') f.makePlan = inputs => planFor(inputs.map(input => input.path), { complete: false });
      if (failure === 'read') f.onRead = () => { throw Error('read failed'); };
      if (failure === 'plan') f.onPlan = () => { throw Error('plan failed'); };
      if (failure === 'round-limit') f.onState = state => { if (state === 'awaiting-readiness') f.emit(change('/new/b')); };
      const result = await f.start({ context, selection: context === 'project-switch' ? 'other' : 'project',
        ...(failure === 'publish' ? { publish() { throw Error('publish failed before accepting'); } } : {}) }).result;
      assert.equal(result.status, 'incomplete');
      assert.equal(result.reason, failure);
      assert.equal(result.retainedPrevious, context === 'same-project');
      assert.equal(result.evidenceFreshness, false);
      assert.equal(result.reviveRemovalEvidence, false);
      assert.equal(f.publications.length, count);
      assert.ok(old.every(registration => registration.disposals === (context === 'same-project' ? 0 : 1)));
      assert.equal(f.live.length, context === 'same-project' ? old.length : 0);
      f.swapper.dispose();
    });
  }
}

for (const phase of ['read', 'plan', 'registration', 'readiness']) {
  test(`fake deadline bounds a stalled ${phase} and cleans up late completion`, async () => {
    const f = fixture(), gate = deferred();
    if (phase === 'read') f.onRead = () => gate.promise;
    if (phase === 'plan') f.onPlan = () => gate.promise;
    if (phase === 'registration') f.lateFactory = true;
    if (phase === 'readiness') f.autoReady = false;
    const run = f.start();
    await until(() => phase === 'read' ? f.reads > 0 : phase === 'plan' ? f.plans > 0 : f.registrations.length > 0);
    f.clock.advance(EXACT_WATCH_SWAP_TIMEOUT_MS - 1);
    assert.equal(f.publications.length, 0);
    f.clock.advance(1);
    const result = await run.result;
    assert.equal(result.status, 'incomplete');
    assert.equal(result.reason, 'deadline');
    assert.equal(result.evidenceFreshness, false);
    gate.resolve();
    const registration = f.registrations[0];
    if (registration) {
      registration.factory.resolve(registration.watcher);
      registration.completion.resolve(ready);
      await until(() => registration.disposals === 1);
    }
    assert.equal(f.publications.length, 0);
    assert.equal(f.clock.size, 0);
  });
}

for (const operation of ['cancel', 'supersede', 'dispose']) {
  for (const phase of ['registration', 'readiness', 'read', 'plan']) {
    test(`${operation} during ${phase} settles immediately and cleans up late work`, async () => {
      const f = fixture(), gate = deferred();
      if (phase === 'registration') f.lateFactory = true;
      if (phase === 'readiness') f.autoReady = false;
      if (phase === 'read') f.onRead = () => gate.promise;
      if (phase === 'plan') f.onPlan = () => gate.promise;
      const run = f.start();
      await until(() => phase === 'read' ? f.reads > 0 : phase === 'plan' ? f.plans > 0 : f.registrations.length > 0);
      const old = [...f.registrations];
      let replacement;
      if (operation === 'cancel') run.cancel();
      if (operation === 'dispose') f.swapper.dispose();
      if (operation === 'supersede') {
        f.lateFactory = false; f.autoReady = true;
        f.onRead = undefined; f.onPlan = undefined;
        f.values = ['/new/b'];
        replacement = f.start({ selection: 'other', context: 'project-switch' });
      }
      const result = await run.result;
      assert.equal(result.status, { cancel: 'cancelled', supersede: 'superseded', dispose: 'disposed' }[operation]);
      assert.equal(result.evidenceFreshness, false);
      assert.equal(result.reviveRemovalEvidence, false);
      gate.resolve();
      for (const registration of old) {
        registration.factory.resolve(registration.watcher);
        registration.completion.resolve(ready);
      }
      await until(() => old.every(registration => registration.disposals === 1));
      if (replacement) {
        assert.equal((await replacement.result).status, 'complete');
        assert.equal(f.publications.length, 1);
        assert.equal(f.refreshes.length, 0);
      } else assert.equal(f.publications.length, 0);
      run.cancel();
      f.swapper.dispose();
      assert.equal(f.clock.size, 0);
      assert.ok(f.registrations.every(registration => registration.disposals === 1));
    });
  }
}

test('cancel releases candidate references without releasing old shared ownership', async () => {
  const f = fixture();
  await f.commit();
  f.values = ['/work/a', '/new/b'];
  f.autoReady = false;
  const run = f.start({ context: 'same-project' });
  await until(() => f.registrations.length === 2);
  run.dispose();
  assert.equal((await run.result).status, 'cancelled');
  assert.equal(f.registrations[0].disposals, 0);
  assert.equal(f.registrations[1].disposals, 1);
  f.registrations[1].completion.resolve(ready);
  f.swapper.dispose();
});

test('a failing addition does not wait for another pending registration', async () => {
  const f = fixture();
  f.values = ['/one/a', '/two/b']; f.autoReady = false;
  const run = f.start();
  await until(() => f.registrations.length === 2);
  f.registrations[0].completion.resolve({ ready: false, reason: 'disconnected' });
  assert.equal((await run.result).reason, 'disconnected');
  assert.ok(f.registrations.every(registration => registration.disposals === 1));
  f.registrations[1].completion.reject(Error('late rejection'));
});

test('synchronous factory rejection is incomplete observation', async () => {
  const f = fixture({ watch() { throw Error('factory refused'); } });
  assert.equal((await f.start().result).reason, 'rejected');
  assert.equal(f.publications.length, 0);
});

test('a synchronous factory callback can dispose without registering any later parents', async () => {
  const f = fixture();
  f.values = ['/one/a', '/two/b'];
  f.onRegister = () => f.swapper.dispose();
  assert.equal((await f.start().result).status, 'disposed');
  assert.equal(f.registrations.length, 1);
  await until(() => f.registrations[0].disposals === 1);
  assert.equal(f.publications.length, 0);
});

test('cancellation token is observed initially and while awaiting readiness', async () => {
  const f = fixture();
  let cancelled = true, listener, removed = 0;
  const token = { get isCancellationRequested() { return cancelled; },
    onCancellationRequested(callback) { listener = callback; return { dispose() { removed++; } }; } };
  assert.equal((await f.start({ token }).result).status, 'cancelled');
  assert.equal(f.reads, 0);
  cancelled = false; f.autoReady = false;
  const run = f.start({ token });
  await until(() => f.registrations.length === 1);
  cancelled = true; listener();
  assert.equal((await run.result).status, 'cancelled');
  assert.equal(removed, 1);
  assert.equal(f.registrations[0].disposals, 1);
  f.registrations[0].completion.resolve(ready);
});

test('dispose releases both committed watches and pending additions', async () => {
  const f = fixture();
  await f.commit();
  f.values = ['/work/a', '/new/b']; f.autoReady = false;
  const run = f.start({ context: 'same-project' });
  await until(() => f.registrations.length === 2);
  f.swapper.dispose(); f.swapper.dispose();
  assert.equal((await run.result).status, 'disposed');
  assert.ok(f.registrations.every(registration => registration.disposals === 1));
  assert.equal((await f.start().result).status, 'disposed');
  f.registrations[1].completion.resolve(ready);
  f.emit(change(), true);
  assert.equal(f.refreshes.length, 0);
});

test('dispose inside publication cannot leak or revive registrations', async () => {
  const f = fixture();
  f.onPublish = () => f.swapper.dispose();
  assert.equal((await f.start().result).status, 'complete');
  assert.equal(f.live.length, 0);
  assert.equal(f.clock.size, 0);
});

test('repeated failure preserves the previous commit until a later successful swap', async () => {
  const f = fixture();
  await f.commit();
  f.values = ['/new/b'];
  for (let i = 0; i < 3; i++) {
    f.autoReady = false;
    const run = f.start({ context: 'same-project' });
    await until(() => f.registrations.length === i + 2);
    f.registrations.at(-1).completion.resolve({ ready: false, reason: 'timeout' });
    assert.equal((await run.result).retainedPrevious, true);
    assert.equal(f.registrations[0].disposals, 0);
  }
  f.autoReady = true;
  await f.commit({ context: 'same-project' });
  assert.equal(f.registrations[0].disposals, 1);
  assert.equal(f.live.length, 1);
  f.swapper.dispose();
});
