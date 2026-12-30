import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import {
  EXACT_WATCH_COMMITTED_PARENT_LIMIT, EXACT_WATCH_SWAP_PARENT_LIMIT, EXACT_WATCH_IDENTITY_LIMIT,
  EXACT_WATCH_EVENTS_PER_ROUND, EXACT_WATCH_REGISTRATION_LIMIT,
} from '../out/host/exactFileWatchSwap.js';
import { fixture, planFor, change, until } from './helpers/exact-watch-swap-fixtures.mjs';
import { fake, insensitive } from './helpers/exact-watch-fixtures.mjs';

const parentFiles = (prefix, count) => Array.from({ length: count }, (_, i) => `/${prefix}/p${i}/config`);
const identities = (prefix, count) => Array.from({ length: count }, (_, i) => `/${prefix}/file${i}`);

test('the named limits match the plan defaults', () => {
  assert.equal(EXACT_WATCH_COMMITTED_PARENT_LIMIT, 128);
  assert.equal(EXACT_WATCH_SWAP_PARENT_LIMIT, 256);
  assert.equal(EXACT_WATCH_IDENTITY_LIMIT, 2_048);
  assert.equal(EXACT_WATCH_EVENTS_PER_ROUND, 256);
  assert.equal(EXACT_WATCH_REGISTRATION_LIMIT, 256);
});

for (const count of [EXACT_WATCH_COMMITTED_PARENT_LIMIT, EXACT_WATCH_COMMITTED_PARENT_LIMIT + 1]) {
  test(`${count} committed parents enforce the inclusive limit before registration`, async () => {
    const f = fixture();
    f.makePlan = () => planFor(parentFiles('parents', count));
    const result = await f.start().result;
    assert.equal(result.status, count === EXACT_WATCH_COMMITTED_PARENT_LIMIT ? 'complete' : 'incomplete');
    if (result.status === 'incomplete') {
      assert.equal(result.reason, 'committed-parent-limit');
      assert.equal(f.registrations.length, 0);
      assert.equal(result.evidenceFreshness, false);
    } else assert.equal(f.live.length, count);
    f.swapper.dispose();
  });
}

test('128 old and 128 new parents can overlap at exactly 256', async () => {
  const f = fixture();
  f.makePlan = () => planFor(parentFiles('old', EXACT_WATCH_COMMITTED_PARENT_LIMIT));
  await f.commit();
  f.makePlan = () => planFor(parentFiles('new', EXACT_WATCH_COMMITTED_PARENT_LIMIT));
  let peak = 0;
  f.onRegister = () => { peak = Math.max(peak, f.live.length); };
  f.onPublish = () => assert.equal(f.live.length, EXACT_WATCH_SWAP_PARENT_LIMIT);
  await f.commit({ context: 'same-project' });
  assert.equal(peak, EXACT_WATCH_SWAP_PARENT_LIMIT);
  assert.equal(f.live.length, EXACT_WATCH_COMMITTED_PARENT_LIMIT);
  f.swapper.dispose();
});

for (const context of ['startup', 'same-project', 'project-switch']) {
  test(`${context} exceeding transient parents retains only useful previous ownership`, async () => {
    const f = fixture();
    if (context !== 'startup') {
      f.makePlan = () => planFor(parentFiles('old', 128));
      await f.commit();
    }
    const old = [...f.live], baseline = f.plans;
    // Startup takes three different 128-parent plans. Other contexts need two.
    f.makePlan = (_inputs, number) => planFor(parentFiles(`round${number - baseline}`, 128));
    const result = await f.start({ context, selection: context === 'project-switch' ? 'other' : 'project' }).result;
    assert.equal(result.status, 'incomplete');
    assert.equal(result.reason, 'swap-parent-limit');
    assert.equal(result.retainedPrevious, context === 'same-project');
    assert.equal(result.evidenceFreshness, false);
    assert.equal(f.live.length, context === 'same-project' ? old.length : 0);
    assert.ok(f.registrations.length <= EXACT_WATCH_SWAP_PARENT_LIMIT);
    f.swapper.dispose();
  });
}

for (const count of [EXACT_WATCH_IDENTITY_LIMIT, EXACT_WATCH_IDENTITY_LIMIT + 1]) {
  test(`${count} identities enforce the inclusive limit before registration`, async () => {
    const f = fixture();
    f.makePlan = () => planFor(['/work/a'], { extraIdentities: identities('target', count - 1) });
    const result = await f.start().result;
    assert.equal(result.status, count === EXACT_WATCH_IDENTITY_LIMIT ? 'complete' : 'incomplete');
    if (result.status === 'incomplete') {
      assert.equal(result.reason, 'identity-limit');
      assert.equal(f.registrations.length, 0);
    }
    f.swapper.dispose();
  });
}

for (const context of ['same-project', 'project-switch']) {
  test(`${context} identity limit includes old and candidate sets`, async () => {
    const f = fixture();
    f.makePlan = () => planFor(['/work/a'], { extraIdentities: identities('old', 1_024) });
    await f.commit();
    f.makePlan = () => planFor(['/new/b'], { extraIdentities: identities('new', 1_024) });
    const result = await f.start({ context, selection: context === 'project-switch' ? 'other' : 'project' }).result;
    assert.equal(result.reason, 'identity-limit');
    assert.equal(result.retainedPrevious, context === 'same-project');
    assert.equal(f.live.length, context === 'same-project' ? 1 : 0);
    f.swapper.dispose();
  });
}

test('transient identity accounting includes intermediate rounds', async () => {
  const f = fixture();
  f.makePlan = (_inputs, number) => planFor(['/work/a'], {
    extraIdentities: identities(number <= 3 ? 'first-round' : 'second-round', 1_024),
  });
  let dirtied = false;
  f.onState = state => {
    if (state === 'awaiting-readiness' && !dirtied) { dirtied = true; f.emit(change()); }
  };
  const result = await f.start().result;
  assert.equal(result.reason, 'identity-limit');
  assert.equal(result.rounds, 2);
  assert.equal(f.publications.length, 0);
  assert.equal(f.live.length, 0);
});

test('mutable filters release retired identity budgets after publication', async () => {
  const f = fixture();
  const large = identities('work', EXACT_WATCH_IDENTITY_LIMIT);
  f.makePlan = () => planFor(large);
  await f.commit();
  f.makePlan = () => planFor([large[0]]);
  await f.commit({ context: 'same-project' });
  assert.equal(f.registrations.length, 1);
  f.makePlan = () => planFor([large[0], '/work/extra']);
  const result = await f.start({ context: 'same-project' }).result;
  assert.equal(result.status, 'complete');
  assert.deepEqual(f.registrations[0].request.files, [large[0], '/work/extra']);
  assert.equal(f.registrations.length, 1);
  f.swapper.dispose();
});

test('shared lexical, physical and match paths consume one path identity', async () => {
  const f = fixture();
  f.makePlan = () => {
    const plan = planFor(['/work/a']);
    plan.identities.push({ path: '/work/a', kind: 'target' }, { path: '/work/a', kind: 'symlink' });
    plan.identities.push(...identities('target', EXACT_WATCH_IDENTITY_LIMIT - 1).map(file => ({ path: file, kind: 'target' })));
    return plan;
  };
  await f.commit();
  f.swapper.dispose();
});

test('Windows absolute path spellings share the inclusive identity budget', async () => {
  const f = fixture({ fileSystem: fake(path.win32, {}) });
  const parent = 'C:\\work';
  const first = `${parent}\\file`;
  f.makePlan = () => ({
    requests: [{ parent, pattern: '*', recursive: false, caseSensitivity: 'insensitive', files: [first], structuralPaths: [first] }],
    identities: [{ path: first, kind: 'lexical' }, { path: 'c:/WORK/FILE', kind: 'target' },
      ...identities('target', EXACT_WATCH_IDENTITY_LIMIT - 1).map(file => ({ path: `D:${file}`, kind: 'target' }))],
    complete: true,
    incomplete: [],
  });
  await f.commit({ scope: { folderPath: parent, homeDir: 'C:\\home', casePolicy: insensitive } });
  assert.equal(f.registrations.length, 1);
  f.swapper.dispose();
});

test('more than the per-round event bound becomes exactly one conservative refresh', async () => {
  const f = fixture();
  let sent = false;
  f.onState = state => {
    if (state !== 'awaiting-readiness' || sent) return;
    sent = true;
    for (let i = 0; i < EXACT_WATCH_EVENTS_PER_ROUND; i++) f.emit(change());
    assert.equal(f.refreshes.length, 0);
    for (let i = 0; i < 10_000; i++) f.emit(change());
    assert.deepEqual(f.refreshes, [{ selection: 'project', reason: 'overflow' }]);
  };
  const result = await f.commit();
  assert.equal(result.rounds, 2);
  assert.deepEqual(f.refreshes, [{ selection: 'project', reason: 'overflow' }]);
  f.swapper.dispose();
});

test('events after commitment are coalesced until the sole refresh owner starts its next swap', async () => {
  const f = fixture();
  await f.commit();
  for (let i = 0; i < 10_000; i++) f.emit(change());
  assert.deepEqual(f.refreshes, [{ selection: 'project', reason: 'change' }]);
  await f.commit({ context: 'same-project' });
  f.emit(change());
  assert.equal(f.refreshes.length, 2);
  f.swapper.dispose();
});

test('cancelled late factories keep resource reservations until their handles are released', async () => {
  const f = fixture();
  f.lateFactory = true;
  f.makePlan = () => planFor(parentFiles('first', 128));
  const first = f.start();
  await until(() => f.registrations.length === 128);
  f.makePlan = () => planFor(parentFiles('second', 128));
  const second = f.start();
  await until(() => f.registrations.length === 256);
  f.makePlan = () => planFor(['/third/config']);
  const third = f.start();
  assert.equal((await first.result).status, 'superseded');
  assert.equal((await second.result).status, 'superseded');
  assert.equal((await third.result).reason, 'swap-parent-limit');
  assert.equal(f.registrations.length, 256);
  for (const registration of f.registrations) registration.factory.resolve(registration.watcher);
  await until(() => f.registrations.every(registration => registration.disposals === 1));
  f.lateFactory = false;
  await f.commit();
  f.swapper.dispose();
});

test('remote identities stay in the budget until a pending filter retirement is acknowledged', async () => {
  const f = fixture();
  const large = identities('work', EXACT_WATCH_IDENTITY_LIMIT);
  f.makePlan = () => planFor(large);
  await f.commit();
  let acknowledge, acknowledged = false;
  f.onUpdate = () => new Promise(resolve => { acknowledge = resolve; }).then(result => { acknowledged = true; return result; });
  f.makePlan = () => planFor([large[0]]);
  await f.commit({ context: 'same-project' });
  f.makePlan = () => planFor([large[0], '/work/extra']);
  assert.equal((await f.start({ context: 'same-project' }).result).reason, 'identity-limit');
  f.onUpdate = undefined;
  acknowledge({ ready: true, stage: 'parents-loaded' });
  await until(() => acknowledged);
  await f.commit({ context: 'same-project' });
  assert.equal(f.registrations.length, 1);
  f.swapper.dispose();
});
