import test from 'node:test';
import assert from 'node:assert/strict';
import { DashboardPanel } from '../out/host/dashboardPanel.js';
import { RpcPlatform } from '../out/host/platform/rpc/rpcPlatform.js';
import { fakeClient, init } from './helpers/rpc-client.mjs';
import { panel, deferred, until } from './helpers/dashboard-startup.mjs';
import { dashboardRender } from './helpers/dashboard-render.mjs';
import { fakeClock } from './helpers/exact-watch-swap-fixtures.mjs';

test('host observation pending is retained before subscription and validates its notifications', () => {
  const client = fakeClient(), platform = new RpcPlatform(client, init()), seen = [];
  client.emit('files/observationPending', { pending: true });
  const subscription = platform.onDidChangeObservationPending(value => seen.push(value));
  for (const invalid of [null, [], {}, { pending: 1 }, { pending: false, extra: true }]) {
    client.emit('files/observationPending', invalid);
  }
  assert.deepEqual(seen, [true]);
  client.emit('files/observationPending', { pending: false });
  assert.deepEqual(seen, [true, false]);
  subscription.dispose(); client.emit('files/observationPending', { pending: true });
  assert.deepEqual(seen, [true, false]); platform.dispose();
});

async function fixture(t, onMessage = () => {}) {
  let pending;
  const clock = fakeClock();
  const s = await panel(t, { early: false, clock, onMessage, configurePlatform: platform => {
    platform.releaseObservation = async generation => { pending?.(false, generation); return true; };
    platform.onDidChangeObservationPending = listener => {
      pending = listener;
      return { dispose() { pending = undefined; } };
    };
  } });
  s.gate.resolve(); await s.ready();
  return { ...s, clock, pending(value, failure) { pending?.(value, failure); } };
}

test('show catch up holds existing action admission until refresh and event revalidation settle', async t => {
  const s = await fixture(t), c = s.current.controller;
  s.pending(true);
  assert.equal(c.validateUpgradeRequest({ package: 'clean-pkg', target: '1.0.1' }).reason, 'revalidating');
  assert.ok(s.posted.some(m => m.status === 'watch-observation' && m.pending));
  let admitted = 0;
  s.current.upgradeCoordinator.handleAnalyzeBulkUpgrade = async () => { admitted++; };
  const action = s.current.handleOtherMessage({ type: 'bulk-upgrade', changes: [], requestId: 'waiting' });
  await Promise.resolve(); assert.equal(admitted, 0);
  const read = deferred(), discover = s.platform.readFile;
  s.platform.readFile = async file => { await read.promise; return discover(file); };
  s.current.onWatchedFileEvent('configuration');
  const revalidation = s.current.fileChangeCoordinator.flush();
  await until(() => s.current.observation.pending);
  s.pending(false);
  await Promise.resolve(); assert.equal(admitted, 0);
  assert.equal(c.isEligible(), false);
  read.resolve(); await revalidation; await action;
  await until(() => s.current.controller.isEligible());
  assert.equal(admitted, 0, 'revalidation supersedes an action queued against the previous read');
  await s.current.handleOtherMessage({ type: 'bulk-upgrade', changes: [], requestId: 'current' });
  assert.equal(admitted, 1);
});

test('no change catch up releases the hold without reads scans or invalidations', async t => {
  const s = await fixture(t), c = s.current.controller;
  const scanId = c.scanId, generation = c.readGeneration(), snapshots = s.snapshots().length;
  const notifications = s.posted.filter(message => message.status === 'watch-observation').length;
  s.pending(true); s.pending(false);
  await s.current.observation.whenSettled();
  assert.deepEqual(s.posted.filter(message => message.status === 'watch-observation')
    .slice(notifications).map(message => message.pending), [true, false]);
  assert.equal(c.scanId, scanId); assert.equal(c.readGeneration(), generation);
  assert.equal(s.snapshots().length, snapshots); assert.equal(c.isEligible(), true);
});

test('a read finishing while hidden does not release the host catch up hold', async t => {
  const s = await fixture(t), rendered = dashboardRender(t);
  rendered.replay(s.posted);
  assert.equal(rendered.upgradesDisabled(), false);
  assert.equal(rendered.controlsDisabled(), false);
  s.pending(true);
  await DashboardPanel.refresh();
  await s.current.observation.displaySettled;
  assert.equal(s.current.observation.pending, true);
  assert.equal(s.current.controller.isEligible(), false);
  rendered.replay(s.posted);
  assert.equal(s.snapshots().at(-1).status, 'stale');
  assert.equal(rendered.upgradesDisabled(), true);
  assert.equal(rendered.controlsDisabled(), true);
  let settled = false;
  const wait = s.current.observation.whenSettled().then(() => { settled = true; });
  await Promise.resolve(); assert.equal(settled, false);
  const scanId = s.current.controller.scanId, generation = s.current.controller.readGeneration();
  const requests = s.client.requests.length;
  let reads = 0;
  const readFile = s.platform.readFile;
  s.platform.readFile = (...args) => { reads++; return readFile(...args); };
  s.pending(false); await wait;
  rendered.replay(s.posted);
  assert.equal(s.snapshots().at(-1).status, 'ready');
  assert.equal(rendered.upgradesDisabled(), false);
  assert.equal(rendered.controlsDisabled(), false);
  assert.doesNotMatch(rendered.text(), /Refreshing/);
  assert.equal(s.current.controller.scanId, scanId);
  assert.equal(s.current.controller.readGeneration(), generation);
  assert.equal(s.client.requests.length, requests);
  assert.equal(reads, 0);
  assert.equal(s.current.controller.isEligible(), true);
});

test('disposing a hidden dashboard releases its wait and removes the host listener', async t => {
  const s = await fixture(t); s.pending(true);
  const wait = s.current.observation.whenSettled();
  s.close();
  await wait;
  s.pending(false);
  assert.equal(s.current.observation.disposed, true);
});

test('release while a validated scan is publishing restores the displayed status before its task finishes', async t => {
  let s, releasing = false;
  s = await fixture(t, message => {
    if (releasing && message.status === 'stale' && 'data' in message && s.current.controller.hasCurrentResult()) {
      releasing = false;
      assert.equal(s.current.controller.scanRunning(), true);
      s.pending(false);
    }
  });
  s.pending(true); releasing = true;
  await DashboardPanel.refresh();
  await s.current.observation.displaySettled;
  assert.equal(releasing, false);
  assert.equal(s.snapshots().at(-1).status, 'ready');
  assert.equal(s.current.controller.isEligible(), true);
});


test('terminal refresh failure releases only after a validated reread and retains incomplete observation', async t => {
  const s = await fixture(t), c = s.current.controller;
  const read = deferred(), original = s.platform.readFile;
  s.platform.readFile = async file => { await read.promise; return original(file); };
  s.pending(true, 7);
  s.clock.advance(1_000);
  await until(() => s.current.observation.reading);
  assert.equal(c.isEligible(), false);
  assert.equal(s.current.observation.pending, true);
  read.resolve();
  await until(() => !s.current.observation.pending && c.isEligible());
  assert.equal(s.current.observation.complete, false);
  assert.equal(s.current.observation.showNote, true);
  assert.ok(s.posted.some(message => message.status === 'watch-observation' && !message.complete && !message.pending));
  let retries = 0;
  s.platform.retryObservation = () => { retries++; s.pending(true); };
  await DashboardPanel.refresh();
  assert.equal(retries, 1);
  assert.equal(s.current.observation.pending, true);
  s.pending(false);
  await until(() => c.isEligible());
  assert.equal(s.current.observation.complete, true);
  assert.equal(s.current.observation.showNote, false);
});

test('a newer terminal generation cannot be released by an older validated reread', async t => {
  const s = await fixture(t);
  const first = deferred(), second = deferred(), original = s.platform.readFile;
  let owner;
  s.platform.readFile = async file => {
    await (owner !== undefined && s.current.observation.readOwner !== owner ? second.promise : first.promise);
    return original(file);
  };
  s.pending(true, 7); s.clock.advance(1_000);
  await until(() => s.current.observation.reading);
  owner = s.current.observation.readOwner;
  s.pending(true, 8);
  first.resolve();
  s.clock.advance(1_000);
  await until(() => s.current.observation.readOwner !== owner);
  assert.equal(s.current.observation.pending, true);
  assert.equal(s.current.controller.isEligible(), false);
  assert.equal(s.current.observation.complete, false);
  second.resolve();
  await until(() => !s.current.observation.pending && s.current.controller.isEligible());
});

test('RPC observation generations reject stale release and malformed terminal states', () => {
  const client = fakeClient(), platform = new RpcPlatform(client, init()), seen = [];
  const subscription = platform.onDidChangeObservationPending((pending, failure) => seen.push([pending, failure]));
  client.emit('files/observationPending', { pending: true, generation: 4, terminal: true });
  for (const params of [
    { pending: false, generation: 3, terminal: false },
    { pending: false, generation: 4, terminal: false },
    { pending: true, generation: -1 },
    { pending: false, generation: 5, terminal: 'yes' },
  ]) client.emit('files/observationPending', params);
  assert.deepEqual(seen, [[false, undefined], [true, 4]]);
  client.emit('files/observationPending', { pending: true, generation: 5, terminal: false });
  client.emit('files/observationPending', { pending: false, generation: 5, terminal: false });
  assert.deepEqual(seen.slice(-2), [[true, undefined], [false, undefined]]);
  subscription.dispose(); platform.dispose();
});

test('terminal failure on startup releases after validation without showing a history note', async t => {
  let pending;
  const s = await panel(t, { early: false, clock: fakeClock(), configurePlatform: platform => {
    platform.onDidChangeObservationPending = listener => {
      pending = listener;
      listener(true, 1);
      return { dispose() {} };
    };
    platform.releaseObservation = async generation => { pending(false, generation); return true; };
  } });
  s.gate.resolve(); await s.ready();
  await until(() => !s.current.observation.pending && s.current.controller.isEligible());
  assert.equal(s.current.observation.complete, false);
  assert.equal(s.current.observation.showNote, false);
  assert.ok(s.posted.filter(message => message.status === 'watch-observation').every(message => !message.showNote));
});

test('a failed terminal reread retains the dirty fence and can recover after a later Refresh', async t => {
  const s = await fixture(t), original = s.platform.readFile;
  s.platform.readFile = async () => { throw Object.assign(Error('Read unavailable'), { code: 'EACCES' }); };
  s.pending(true, 7); s.clock.advance(1_000);
  await until(() => s.current.observation.readOwner !== undefined && !s.current.observation.reading);
  assert.equal(s.current.observation.pending, true);
  assert.equal(s.current.controller.isEligible(), false);
  s.platform.readFile = original;
  await DashboardPanel.refresh();
  await until(() => !s.current.observation.pending && s.current.controller.isEligible());
  assert.equal(s.current.observation.complete, false);
});


test('RPC terminal recovery waits for Kotlin release and cannot resurrect that generation', async () => {
  const reply = deferred();
  const client = fakeClient({ 'files/releaseObservation': () => reply.promise });
  const platform = new RpcPlatform(client, init()), seen = [];
  platform.onDidChangeObservationPending((pending, failure) => seen.push([pending, failure]));
  client.emit('files/observationPending', { pending: true, generation: 7, terminal: true });
  const released = platform.releaseObservation(7);
  await Promise.resolve();
  assert.deepEqual(client.requests.at(-1).params, { generation: 7 });
  assert.deepEqual(seen.at(-1), [true, 7], 'Sending a release request cannot clear the hold');
  client.emit('files/observationPending', { pending: false, generation: 7, terminal: false });
  assert.deepEqual(seen.at(-1), [true, 7]);
  reply.resolve(true);
  assert.equal(await released, true);
  assert.deepEqual(seen.at(-1), [false, 7], 'Released terminal failure retains incomplete watching history');
  const count = seen.length;
  client.emit('files/observationPending', { pending: true, generation: 7, terminal: true });
  client.emit('files/observationPending', { pending: true, generation: 7, terminal: false });
  assert.equal(seen.length, count);
  client.emit('files/observationPending', { pending: true, generation: 8, terminal: false });
  assert.deepEqual(seen.at(-1), [true, undefined], 'The next native generation fences immediately');
  assert.equal(await platform.releaseObservation(7), false);
  client.emit('files/observationPending', { pending: false, generation: 7, terminal: false });
  assert.deepEqual(seen.at(-1), [true, undefined]);
  platform.dispose();
});

for (const acknowledgment of ['reply', 'notification']) test(`a late release ${acknowledgment} clears the observation fence once`, async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const reply = deferred();
  const client = fakeClient({ 'files/releaseObservation': () => reply.promise });
  const platform = new RpcPlatform(client, init()), seen = [];
  t.after(() => platform.dispose());
  platform.onDidChangeObservationPending((pending, failure) => seen.push([pending, failure]));
  client.emit('files/observationPending', { pending: true, generation: 7, terminal: true });
  const released = platform.releaseObservation(7);
  t.mock.timers.tick(5_000);
  assert.equal(await released, false);
  assert.deepEqual(seen.at(-1), [true, 7]);
  assert.deepEqual(client.notifications, []);
  assert.equal(client.requests[0].token.isCancellationRequested, false);

  const notify = () => client.emit('files/observationPending', { pending: false, generation: 7 });
  if (acknowledgment === 'notification') notify();
  else {
    reply.resolve(true);
    await new Promise(setImmediate);
  }
  assert.equal(await platform.releaseObservation(7), true);
  notify();
  reply.resolve(true);
  client.emit('files/observationPending', { pending: true, generation: 7, terminal: true });
  assert.deepEqual(seen, [[false, undefined], [true, 7], [false, 7]]);
  assert.equal(client.requests.length, 1);
  t.mock.timers.tick(10_000);
  assert.deepEqual(client.notifications, []);
});

test('an early release notification clears the fence at the deadline if the reply is lost', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const client = fakeClient({ 'files/releaseObservation': () => new Promise(() => {}) });
  const platform = new RpcPlatform(client, init()), seen = [];
  t.after(() => platform.dispose());
  platform.onDidChangeObservationPending((pending, failure) => seen.push([pending, failure]));
  client.emit('files/observationPending', { pending: true, generation: 7, terminal: true });
  const released = platform.releaseObservation(7);
  client.emit('files/observationPending', { pending: false, generation: 7 });
  assert.deepEqual(seen, [[false, undefined], [true, 7]]);
  t.mock.timers.tick(5_000);
  assert.equal(await released, true);
  assert.deepEqual(seen, [[false, undefined], [true, 7], [false, 7]]);
  assert.equal(client.requests[0].token.isCancellationRequested, true);
  t.mock.timers.tick(10_000);
  assert.deepEqual(client.notifications, []);
});

test('a stuck observation worker has a bounded recovery budget across generations', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const client = fakeClient({ 'files/releaseObservation': () => new Promise(() => {}) });
  const platform = new RpcPlatform(client, init()), seen = [];
  t.after(() => platform.dispose());
  let generation = 7;
  const send = client.sendNotification;
  client.sendNotification = (method, params) => {
    send(method, params);
    client.emit('files/observationPending', { pending: true, generation: ++generation, terminal: true });
  };
  let releases;
  platform.onDidChangeObservationPending((pending, failure) => {
    seen.push([pending, failure]);
    if (failure !== undefined) releases = [platform.releaseObservation(failure), platform.releaseObservation(failure)];
  });
  client.emit('files/observationPending', { pending: true, generation, terminal: true });
  for (const delay of [1_000, 2_000]) {
    const requests = client.requests.length;
    const notifications = client.notifications.length;
    t.mock.timers.tick(5_000);
    assert.deepEqual(await Promise.all(releases), [false, false]);
    assert.equal(await platform.releaseObservation(generation), false);
    t.mock.timers.tick(delay - 1);
    assert.equal(client.notifications.length, notifications);
    assert.equal(client.requests.length, requests);
    t.mock.timers.tick(1);
    assert.equal(client.notifications.length, notifications + 1);
    assert.equal(client.requests.length, requests + 1);
  }
  t.mock.timers.tick(5_000);
  assert.deepEqual(await Promise.all(releases), [false, false]);
  t.mock.timers.tick(30_000);
  assert.equal(client.notifications.length, 2);
  assert.equal(client.requests.length, 3);
  assert.deepEqual(seen.at(-1), [true, generation]);
  platform.retryObservation();
  assert.equal(client.notifications.length, 3);
});

test('disposing during release recovery backoff cancels the retry', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const client = fakeClient({ 'files/releaseObservation': () => new Promise(() => {}) });
  const platform = new RpcPlatform(client, init());
  t.after(() => platform.dispose());
  client.emit('files/observationPending', { pending: true, generation: 7, terminal: true });
  const released = platform.releaseObservation(7);
  t.mock.timers.tick(5_000);
  assert.equal(await released, false);
  platform.dispose();
  t.mock.timers.tick(10_000);
  platform.retryObservation();
  assert.deepEqual(client.notifications, []);
  assert.equal(client.requests[0].token.isCancellationRequested, true);
});

test('a failed recovery release RPC keeps action admission fenced', async t => {
  const s = await fixture(t);
  s.platform.releaseObservation = async () => { throw Error('Lost release reply'); };
  s.pending(true, 7); s.clock.advance(1_000);
  await until(() => s.current.observation.readOwner !== undefined && !s.current.observation.reading);
  assert.equal(s.current.observation.pending, true);
  assert.equal(s.current.controller.isEligible(), false);
});
