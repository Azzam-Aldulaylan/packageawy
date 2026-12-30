import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { writeFile } from 'node:fs/promises';
import { panel, lockfile, deferred } from './helpers/dashboard-startup.mjs';
import { fakeClock } from './helpers/exact-watch-swap-fixtures.mjs';
import { observedWatchPlan } from '../out/host/observedWatchPlan.js';
import { FetchError } from '../out/core/registry/http.js';

for (const entry of ['startup', 'initial controller']) {
  test(`cold ${entry} rereads bytes changed before the first exact registration`, async t => {
    const planning = deferred(), resume = deferred();
    let held = false;
    const s = await panel(t, { early: entry === 'startup', clock: fakeClock(),
      watchPlan: async (...args) => {
        if (!held) { held = true; planning.resolve(); await resume.promise; }
        return observedWatchPlan(...args);
      } });
    t.after(() => resume.resolve());
    s.gate.resolve();
    const ready = s.ready();
    await planning.promise;
    await s.waitMessage(message => 'data' in message);
    assert.equal(s.controllers.length, 1, 'this is the first controller, with no warm setup');
    assert.equal(s.watchers.filter(watch => watch.request).length, 0, 'no exact watch has ever been registered');
    assert.equal(s.snapshots().at(-1).data.rows[0].current, '1.0.0', 'startup data is displayed before watches');
    assert.equal(s.current.controller.isEligible(), false, 'actions wait for watch setup');
    assert.equal(s.current.observation.pending, true);
    await writeFile(path.join(s.root, 'a/package-lock.json'), lockfile.replaceAll('1.0.0', '1.0.1'));
    // There is deliberately no event to deliver: the first registration is still ahead.
    resume.resolve();
    await ready;
    await s.current.observation.whenSettled();
    await s.current.observation.displaySettled;
    assert.ok(s.watchers.some(watch => watch.request && !watch.disposed));
    assert.equal(s.current.observation.complete, true);
    assert.equal(s.current.observation.pending, false);
    assert.equal(s.snapshots().at(-1).data.rows[0].current, '1.0.1');
    assert.equal(s.current.controller.isEligible(), true);
    assert.equal(s.current.runtimeFailed, false);
  });
}

test('startup displays registry errors after watch validation finishes', async t => {
  const planning = deferred(), resume = deferred();
  const s = await panel(t, { early: true, async watchPlan(...args) {
    planning.resolve();
    await resume.promise;
    return observedWatchPlan(...args);
  } });
  t.after(() => resume.resolve());
  s.current.httpClient.get = async () => {
    await s.gate.promise;
    throw new FetchError('REGISTRY_AUTH_REQUIRED', 'The registry requires authentication.');
  };
  s.gate.resolve();
  const ready = s.ready();
  await planning.promise;
  await s.waitMessage(message => message.status === 'stale' && message.data.rows[0].latest === null);
  assert.equal(s.current.observation.pending, true);
  resume.resolve();
  await ready;
  await s.current.observation.displaySettled;
  const final = s.snapshots().at(-1);
  assert.equal(s.current.observation.pending, false);
  assert.equal(final.status, 'partial-error');
  assert.equal(final.data.rows[0].latest, null);
  assert.equal(s.current.controller.isEligible(), false);
});
