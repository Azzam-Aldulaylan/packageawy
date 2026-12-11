import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture, planFor, change } from './helpers/exact-watch-swap-fixtures.mjs';

test('opt-in partial coverage retains removed inputs, keeps owners bounded and retires only after complete coverage', async () => {
  const f = fixture(); await f.commit();
  f.values = ['/new/b']; f.makePlan = inputs => planFor(inputs.map(i => i.path), { complete: false });
  const partial = [];
  for (let i = 0; i < 12; i++) {
    const result = await f.start({ context: 'same-project', publishIncomplete: snapshot => partial.push(snapshot) }).result;
    assert.equal(result.status, 'incomplete'); assert.equal(result.evidenceFreshness, false);
    assert.equal(result.reviveRemovalEvidence, false); assert.equal(result.retainedPrevious, true);
    assert.equal(f.live.length, 2);
    assert.ok([...f.swapper.pool.registrations].every(r => r.owners.size === 1));
    assert.equal(f.swapper.committed.requests.length, 2);
  }
  f.emit(change('/work/a')); assert.equal(f.refreshes.length, 1);
  f.makePlan = undefined; await f.commit({ context: 'same-project' });
  assert.equal(f.live.length, 1); const before = f.refreshes.length;
  f.emit(change('/work/a')); assert.equal(f.refreshes.length, before);
  f.swapper.dispose(); assert.ok(f.registrations.every(w => w.disposals === 1));
});

test('a completed read is returned as incomplete data when planning fails', async () => {
  const f = fixture(); f.onPlan = () => { throw Error('planning failed'); };
  const result = await f.start().result;
  assert.equal(result.status, 'incomplete'); assert.equal(result.reason, 'plan');
  assert.equal(result.snapshot.number, 1); assert.equal(result.evidenceFreshness, false);
  f.swapper.dispose();
});

test('disposing in partial publication never reports complete coverage', async () => {
  const f = fixture(); f.makePlan = inputs => planFor(inputs.map(i => i.path), { complete: false });
  const result = await f.start({ publishIncomplete() { f.swapper.dispose(); } }).result;
  assert.equal(result.status, 'incomplete'); assert.equal(result.observation, 'incomplete');
  assert.equal(result.evidenceFreshness, false);
  assert.ok(f.registrations.every(w => w.disposals === 1));
});
