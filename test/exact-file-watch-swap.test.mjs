import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { ExactFileWatchSwap, EXACT_WATCH_ROUND_LIMIT } from '../out/host/exactFileWatchSwap.js';
import { directory, fake } from './helpers/exact-watch-fixtures.mjs';
import { fixture, deferred, until, ready, scope, change, planFor, readInputs, fakeClock } from './helpers/exact-watch-swap-fixtures.mjs';

test('stable first round records actual reads and publishes before retiring', async () => {
  const f = fixture();
  f.values = ['/obsolete/config'];
  await f.commit();
  const obsolete = f.registrations[0];
  f.values = ['/work/a'];
  f.states.length = 0;
  f.onPublish = () => assert.equal(obsolete.disposals, 0);
  const captured = [];
  f.makePlan = inputs => { captured.push(inputs); return planFor(inputs.map(input => input.path)); };
  const result = await f.commit({ context: 'same-project' });
  assert.equal(result.rounds, 1);
  assert.equal(f.reads, 6);
  assert.equal(f.registrations.length, 2);
  assert.equal(f.publications.at(-1).snapshot.number, 6);
  assert.equal(obsolete.disposals, 1);
  assert.deepEqual(f.order.slice(-2), ['publish', 'dispose:/obsolete']);
  assert.equal(captured.length, 3);
  assert.ok(captured.every(inputs => inputs[0].status === 'read' && /^[a-f0-9]{64}$/.test(inputs[0].signature)));
  assert.deepEqual(f.states.map(entry => entry.state), [
    'discovering', 'planning', 'registering', 'awaiting-readiness', 'rereading', 'planning',
    'registering', 'awaiting-readiness', 'revalidating', 'planning', 'publishing', 'retiring', 'complete',
  ]);
  assert.equal(f.clock.size, 0);
  f.swapper.dispose();
  assert.equal(f.live.length, 0);
});

test('default planner and A recorder work together without real filesystem operations', async () => {
  const clock = fakeClock(), watches = [], seen = [];
  const swap = new ExactFileWatchSwap({ clock,
    fileSystem: fake(path.posix, { '/work': directory, '/home': directory }),
    watch(request) { watches.push(request); return { ready: Promise.resolve(ready), dispose() {} }; },
    requestRefresh() { assert.fail('quiet preparation requested refresh'); },
  });
  const result = await swap.swap({ selection: 'project', context: 'startup', scope,
    async discover() { await readInputs([['/home/.npmrc', '', 'absent']]); return 'snapshot'; },
    publish(snapshot) { seen.push(snapshot); } }).result;
  assert.equal(result.status, 'complete');
  assert.deepEqual(watches.map(request => request.files), [['/home/.npmrc']]);
  assert.deepEqual(seen, ['snapshot']);
  swap.dispose();
});

test('an input appearing on reread is registered and ready before revalidation', async () => {
  const f = fixture();
  f.autoReady = false;
  f.onRead = number => { if (number === 2) f.values = ['/work/a', '/outside/b']; };
  const run = f.start();
  await until(() => f.registrations.length === 1);
  assert.equal(f.reads, 1);
  f.registrations[0].completion.resolve(ready);
  await until(() => f.registrations.length === 2);
  assert.equal(f.reads, 2);
  assert.equal(f.publications.length, 0);
  f.registrations[1].completion.resolve(ready);
  assert.equal((await run.result).status, 'complete');
  assert.equal(f.reads, 3);
  assert.equal(f.live.length, 2);
  f.swapper.dispose();
});

for (const phase of ['discovering', 'planning', 'registering', 'awaiting-readiness', 'rereading', 'revalidating', 'publishing']) {
  test(`relevant event during ${phase} forces another round`, async () => {
    const f = fixture();
    await f.commit();
    let injected = false;
    f.onState = state => {
      if (!injected && state === phase) { injected = true; f.emit(change()); }
    };
    const result = await f.commit({ context: 'same-project' });
    assert.equal(injected, true);
    assert.equal(result.rounds, 2);
    assert.equal(f.refreshes.length, 0);
    assert.equal(f.registrations.length, 1);
    f.swapper.dispose();
  });
}

for (const phase of ['read', 'plan', 'first readiness', 'second readiness']) {
  test(`event inside pending ${phase} is retained`, async () => {
    const f = fixture(), gate = deferred();
    await f.commit();
    const initialReads = f.reads, initialPlans = f.plans;
    let entered = false;
    if (phase === 'read') f.onRead = async () => { if (!entered) { entered = true; await gate.promise; } };
    if (phase === 'plan') f.onPlan = async () => { if (!entered) { entered = true; await gate.promise; } };
    if (phase.includes('readiness')) {
      f.autoReady = false;
      if (phase === 'first readiness') f.values = ['/work/a', '/outside/b'];
      else f.onRead = number => { if (number === initialReads + 2) f.values = ['/work/a', '/outside/b']; };
    }
    const run = f.start({ context: 'same-project' });
    await until(() => phase.includes('readiness') ? f.registrations.length === 2 : entered);
    f.emit(change());
    gate.resolve();
    f.registrations[1]?.completion.resolve(ready);
    const result = await run.result;
    assert.equal(result.status, 'complete');
    assert.equal(result.rounds, 2);
    assert.ok(f.reads > initialReads && f.plans > initialPlans);
    f.swapper.dispose();
  });
}

test('event emitted synchronously by the new registration also dirties the round', async () => {
  const f = fixture();
  f.onRegister = registration => registration.listener(change());
  const result = await f.commit();
  assert.equal(result.rounds, 2);
  f.swapper.dispose();
});

test('ordinary sibling churn is ignored before overflow accounting', async () => {
  const f = fixture();
  f.onState = state => {
    if (state === 'awaiting-readiness') {
      for (let i = 0; i < 10_000; i++) f.emit(change(`/work/sibling${i}`), true);
    }
  };
  assert.equal((await f.commit()).rounds, 1);
  assert.deepEqual(f.refreshes, []);
  f.swapper.dispose();
});

test('structural protections use A matching including old rename paths', async () => {
  const f = fixture();
  f.makePlan = () => planFor(['/work/a'], { structural: ['/work/folder'] });
  let injected = false;
  f.onState = state => {
    if (state !== 'awaiting-readiness' || injected) return;
    injected = true;
    f.emit(change('/work/folder'), true);
    f.emit({ kind: 'rename', oldPath: '/work/folder', path: '/away' }, true);
  };
  assert.equal((await f.commit()).rounds, 2);
  f.emit(change('/work/folder'), true);
  assert.equal(f.refreshes.length, 0);
  f.emit({ kind: 'delete', path: '/work/folder' });
  assert.deepEqual(f.refreshes, [{ selection: 'project', reason: 'change' }]);
  f.swapper.dispose();
});

for (const changeKind of ['signature', 'input set', 'status', 'physical plan']) {
  test(`revalidation changing ${changeKind} repeats until stable`, async () => {
    const f = fixture();
    f.onRead = number => {
      if (number < 3) return;
      if (changeKind === 'signature') f.values = [['/work/a', 'changed']];
      if (changeKind === 'input set') f.values = ['/work/a', '/outside/b'];
      if (changeKind === 'status') f.values = [['/work/a', '', 'absent']];
    };
    if (changeKind === 'physical plan') {
      f.makePlan = (_inputs, number) => planFor([number >= 3 ? '/target/b' : '/work/a']);
    }
    const result = await f.commit();
    assert.equal(result.rounds, 2);
    assert.equal(f.publications.length, 1);
    f.swapper.dispose();
  });
}

test('input discovery order has no effect on stability', async () => {
  const f = fixture();
  f.values = ['/work/a', '/work/b'];
  f.onRead = number => { if (number % 2) f.values.reverse(); };
  assert.equal((await f.commit()).rounds, 1);
  f.swapper.dispose();
});

test('dirty rounds stop at the named bound', async () => {
  const f = fixture();
  f.onState = state => { if (state === 'awaiting-readiness') f.emit(change()); };
  const result = await f.start().result;
  assert.equal(result.status, 'incomplete');
  assert.equal(result.reason, 'round-limit');
  assert.equal(result.rounds, EXACT_WATCH_ROUND_LIMIT);
  assert.equal(f.publications.length, 0);
  assert.equal(f.live.length, 0);
  assert.equal(f.clock.size, 0);
});

test('shared inputs and old/new ownership retain parent registrations until their last use', async () => {
  const f = fixture();
  f.values = ['/work/a', '/work/b', '/retired/x'];
  await f.commit();
  const shared = f.registrations[0], retired = f.registrations[1];
  f.values = ['/work/b', '/work/c'];
  f.onPublish = () => {
    assert.equal(shared.disposals, 0);
    assert.equal(retired.disposals, 0);
    assert.equal(f.live.length, 2);
  };
  await f.commit({ context: 'same-project' });
  assert.equal(shared.disposals, 0);
  assert.equal(retired.disposals, 1);
  assert.deepEqual(shared.request.files, ['/work/b', '/work/c']);
  assert.deepEqual(f.order.slice(-2), ['publish', 'dispose:/retired']);
  f.onPublish = undefined;
  f.values = ['/work/c'];
  await f.commit({ context: 'same-project' });
  assert.equal(shared.disposals, 0);
  assert.equal(f.registrations.length, 2);
  assert.deepEqual(shared.request.files, ['/work/c']);
  f.emit(change('/work/b'), true);
  assert.equal(f.refreshes.length, 0);
  f.swapper.dispose();
  assert.ok(f.registrations.every(registration => registration.disposals === 1));
});

test('project switch ignores old selection callbacks but shares useful coverage', async () => {
  const f = fixture();
  await f.commit();
  f.onRead = () => f.emit(change(), true);
  f.values = ['/work/b'];
  const result = await f.commit({ selection: 'other', context: 'project-switch' });
  assert.equal(result.rounds, 1);
  assert.deepEqual(f.refreshes, []);
  assert.equal(f.registrations[0].disposals, 0);
  f.onRead = undefined;
  await f.commit({ selection: 'third', context: 'project-switch' });
  assert.equal(f.registrations.length, 1);
  f.swapper.dispose();
});

for (const phase of ['publish callback', 'retiring']) {
  test(`events at ${phase} reach the refresh owner after the publication boundary`, async () => {
    const f = fixture();
    if (phase === 'publish callback') f.onPublish = () => f.emit(change());
    else f.onState = state => { if (state === 'retiring') f.emit(change()); };
    await f.commit();
    await f.commit({ context: 'same-project' });
    assert.deepEqual(f.refreshes, [
      { selection: 'project', reason: 'change' },
      { selection: 'project', reason: 'change' },
    ]);
    f.swapper.dispose();
  });
}

test('inputs retired by a reread still dirty preparation but stop matching after commit', async () => {
  const f = fixture();
  f.values = ['/work/a', '/work/b'];
  f.onRead = number => { if (number === 2) f.values = ['/work/b']; };
  let phases = 0;
  f.onState = state => {
    if (state === 'awaiting-readiness' && ++phases === 2) f.emit(change('/work/a'));
  };
  assert.equal((await f.commit()).rounds, 2);
  assert.equal(f.registrations.length, 1);
  f.emit(change('/work/a'), true);
  assert.deepEqual(f.refreshes, []);
  f.swapper.dispose();
});

test('discovery retains traversal spellings across symlink dot segments', async () => {
  const f = fixture();
  f.values = ['/work/link/../config'];
  f.makePlan = () => planFor(['/target/config']);
  f.onRead = number => { if (number >= 3) f.values = ['/work/config']; };
  assert.equal((await f.commit()).rounds, 2);
  f.swapper.dispose();
});

test('retargeting a home link requests a reload and replaces its physical config watch', async () => {
  const entries = { '/work': directory, '/users': directory, '/users/me': '/homes/first',
    '/homes': directory, '/homes/first': directory, '/homes/second': directory };
  const watchScope = { ...scope, homeDir: '/users/me' };
  const system = fake(path.posix, entries);
  system.realpath = async name => name.replace('/users/me', entries['/users/me']);
  const f = fixture({ plan: undefined, fileSystem: system });
  f.values = ['/users/me/.npmrc'];
  await f.commit({ scope: watchScope });
  assert.ok(f.live.some(watch => watch.request.files.includes('/homes/first/.npmrc')));
  entries['/users/me'] = '/homes/second';
  f.emit({ kind: 'change', path: '/users/me' });
  assert.equal(f.refreshes.length, 1);
  await f.commit({ scope: watchScope, context: 'same-project' });
  assert.ok(f.live.some(watch => watch.request.files.includes('/homes/second/.npmrc')));
  assert.ok(!f.live.some(watch => watch.request.files.includes('/homes/first/.npmrc')));
  f.swapper.dispose();
});
