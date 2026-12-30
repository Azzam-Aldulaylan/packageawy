import test from 'node:test';
import assert from 'node:assert/strict';
import { EXACT_WATCH_SWAP_TIMEOUT_MS } from '../out/host/exactFileWatchSwap.js';
import { panel, until, deferred } from './helpers/dashboard-startup.mjs';
import { fakeClock } from './helpers/exact-watch-swap-fixtures.mjs';

const wireReady = (s, id) => s.current.handleRequest({ type: 'ready', request: { id, epoch: 'awaiting-ready' } });

test('the preparation deadline settles initial ready and a fresh ready dispatches independently', async t => {
  const clock = fakeClock(), never = new Promise(() => {});
  const s = await panel(t, { early: false, clock, configurePlatform(platform) {
    const watch = platform.watchExactFiles;
    platform.watchExactFiles = (...args) => ({ ...watch(...args), ready: never });
  } });
  s.gate.resolve();
  let finished = false;
  const initial = wireReady(s, 'watch-initial').then(() => { finished = true; });
  await until(() => s.watchers.length > 0 && s.current.controller !== undefined);
  const observation = s.current.observation.whenSettled(), read = s.current.observation.readSettled;
  assert.equal(finished, false);
  clock.advance(EXACT_WATCH_SWAP_TIMEOUT_MS);
  await observation;
  assert.ok(await read);
  await initial;
  assert.equal(finished, true);
  const epoch = s.current.requests.epoch;
  await wireReady(s, 'watch-fresh');
  assert.notEqual(s.current.requests.epoch, epoch);
  assert.ok(s.posted.some(m => m.delivery?.context?.id === 'watch-fresh' && 'data' in m));
});

test('ready replays independently while a finishing display scan remains held', async t => {
  const clock = fakeClock(), readiness = deferred(), display = deferred(), entered = deferred();
  t.after(() => { readiness.resolve({ ready: true, stage: 'subscriptions-installed' }); display.resolve(); });
  const s = await panel(t, { early: false, clock, configurePlatform(platform) {
    const watch = platform.watchExactFiles;
    platform.watchExactFiles = (...args) => ({ ...watch(...args), ready: readiness.promise });
  } });
  s.gate.resolve();
  const initial = wireReady(s, 'display-initial');
  await until(() => s.snapshots().length > 0);
  const controller = s.current.controller;
  const finish = controller.finishObservationDisplay.bind(controller);
  controller.finishObservationDisplay = async (...args) => { entered.resolve(); await display.promise; return finish(...args); };
  readiness.resolve({ ready: true, stage: 'subscriptions-installed' });
  await entered.promise;
  let displayed = false;
  const finishing = s.current.observation.displaySettled.then(() => { displayed = true; });
  assert.ok(await s.current.observation.readSettled);
  await initial;
  await wireReady(s, 'display-fresh');
  assert.equal(displayed, false);
  assert.ok(s.posted.some(m => m.delivery?.context?.id === 'display-fresh' && 'data' in m));
  display.resolve(); await finishing;
});

test('refresh waits for display settlement after its local read has settled', async t => {
  const s = await panel(t, { early: false, clock: fakeClock() });
  s.gate.resolve(); await wireReady(s, 'refresh-initial');
  await s.current.observation.displaySettled;
  const display = deferred(), entered = deferred();
  t.after(() => display.resolve());
  const controller = s.current.controller, finish = controller.finishObservationDisplay.bind(controller);
  controller.finishObservationDisplay = async (...args) => { entered.resolve(); await display.promise; return finish(...args); };
  let refreshed = false;
  const refresh = s.current.handleRequest({ type: 'refresh', request: { id: 'refresh-display', epoch: s.current.requests.epoch } })
    .then(() => { refreshed = true; });
  await entered.promise;
  assert.ok(await s.current.observation.readSettled);
  assert.equal(refreshed, false);
  display.resolve(); await refresh;
  assert.equal(refreshed, true);
});
