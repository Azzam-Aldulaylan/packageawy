import assert from 'node:assert/strict';
import { test } from 'node:test';
import { appHarness } from './helpers/app-harness.mjs';

const ready = generatedAt => ({ status: 'ready', data: {
  rows: [], generatedAt,
  availability: { updates: 'complete', advisories: 'complete', unavailableUpdatePackages: [] },
  project: { id: 'app', label: 'app', manifestPath: 'package.json' }, canChangeProject: false,
  extensionVersion: 'test', builtAt: 'test', hygieneFindings: [],
} });

function fixture(t) {
  let now = 0, timerId = 0;
  const timers = new Map(), attempts = [];
  const view = appHarness(t, {
    performance: { now: () => now },
    setTimeout(callback, delayMs) { const id = ++timerId; timers.set(id, { callback, at: now + delayMs }); return id; },
    clearTimeout: id => timers.delete(id),
    postMessage(message) {
      if (message.type !== 'rendered') return;
      attempts.push(message.generatedAt);
      if (attempts.length === 1) throw new Error('post failed');
    },
  });
  return {
    view, attempts,
    advance(ms) {
      now += ms;
      for (const [id, timer] of [...timers]) {
        if (timer.at > now) continue;
        timers.delete(id); timer.callback();
      }
    },
    get timerCount() { return timers.size; },
  };
}

test('the App snapshot effect retries a throwing acknowledgement without a new React commit', t => {
  const { view, attempts, advance } = fixture(t);
  view.event(ready('current')); view.paint();
  assert.deepEqual(attempts, ['current']);
  view.visibility('hidden'); view.visibility('visible');
  advance(99);
  assert.deepEqual(attempts, ['current']);
  advance(1);
  assert.deepEqual(attempts, ['current', 'current']);
  assert.equal(view.sent.filter(message => message.type === 'rendered').length, 1);
});

test('the App snapshot effect cancels a superseded acknowledgement retry', t => {
  const { view, attempts, advance } = fixture(t);
  view.event(ready('old')); view.paint();
  view.event(ready('new')); advance(1000);
  assert.deepEqual(attempts, ['old']);
  view.visibility('visible');
  assert.deepEqual(attempts, ['old']);
  view.paint(); advance(1000);
  assert.deepEqual(attempts, ['old', 'new']);
  assert.equal(view.sent.filter(message => message.type === 'rendered').length, 1);
});

test('unmounting the App snapshot effect removes the retry timer and visibility callback', t => {
  const f = fixture(t);
  f.view.event(ready('unmounted')); f.view.paint();
  assert.equal(f.timerCount, 1);
  f.view.unmount();
  assert.equal(f.timerCount, 0);
  f.view.visibility('visible'); f.advance(1000);
  assert.deepEqual(f.attempts, ['unmounted']);
  assert.equal(f.view.sent.filter(message => message.type === 'rendered').length, 0);
});
