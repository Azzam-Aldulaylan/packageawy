import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { planExactFileWatches } from '../out/host/exactFileWatchPlan.js';
import { exactWatchInputMatch, retainedWatchInputIdentities } from '../out/host/exactWatchInputMatch.js';
import { directory, file, fake, scope } from './helpers/exact-watch-fixtures.mjs';

for (const [label, p, base, volume] of [
  ['POSIX', path.posix, '/work', '/volume'],
  ['Windows', path.win32, 'C:\\work', 'D:\\volume'],
]) {
  for (const policy of ['sensitive', 'insensitive']) {
    test(`${label} recorder reasons follow resolved targets with their own ${policy} naming policy`, async () => {
      const lexical = p.join(base, 'package-lock.json');
      const target = p.join(volume, 'shared-lock-content');
      const manifest = p.join(base, 'package.json');
      const manifestTarget = p.join(volume, 'manifest-content');
      const config = p.join(base, '.npmrc');
      const misleadingTarget = p.join(volume, 'package-lock.json');
      const casePolicy = directory => directory === volume ? policy : 'sensitive';
      const system = fake(p, { [base]: directory, [volume]: directory,
        [lexical]: target, [target]: file, [manifest]: manifestTarget, [manifestTarget]: file,
        [config]: misleadingTarget, [misleadingTarget]: file }, casePolicy);
      system.realpath = async name => ({ [lexical]: target, [manifest]: manifestTarget, [config]: misleadingTarget })[name] ?? name;
      const inputs = [{ path: lexical, reason: 'lockfile' }, { path: manifest, reason: 'manifest' },
        { path: config, reason: 'registry' }];
      const plan = await planExactFileWatches(inputs, scope(base, base, casePolicy), system);
      // Serialization proves matching retains the resolved per-identity policy.
      const match = exactWatchInputMatch(JSON.parse(JSON.stringify(plan)), p);
      assert.deepEqual(match({ kind: 'change', path: target }), [inputs[0]]);
      assert.deepEqual(match({ kind: 'change', path: manifestTarget }), [inputs[1]]);
      assert.deepEqual(match({ kind: 'change', path: misleadingTarget }), [inputs[2]], 'basename must not override the recorded registry reason');
      const variant = p.join(volume, 'SHARED-LOCK-CONTENT');
      assert.deepEqual(match({ kind: 'change', path: variant }), policy === 'insensitive' ? [inputs[0]] : false);
      assert.equal(match({ kind: 'change', path: p.join(base, 'PACKAGE-LOCK.JSON') }), false, 'lexical volume stays sensitive');
      assert.equal(match({ kind: 'rename', oldPath: lexical, path: p.join(base, 'away') }), undefined);
    });
  }
}

test('missing provenance accepts conservatively and repeated partial plans bound retained metadata', () => {
  const request = { parent: '/work', files: ['/work/shared-lock-content'], structuralPaths: [],
    caseSensitivity: 'sensitive' };
  const plan = { requests: [request], identities: [], complete: true, incomplete: [] };
  const event = { kind: 'change', path: '/work/shared-lock-content' };
  assert.equal(exactWatchInputMatch(plan, path.posix)(event), undefined);
  const recorded = { ...plan, inputIdentities: [{ input: { path: '/work/package-lock.json', reason: 'lockfile' },
    paths: [{ path: event.path, caseSensitivityBySegment: ['sensitive'] }] }] };
  let retained = recorded;
  for (let i = 0; i < 20; i++) retained = { ...plan, ...retainedWatchInputIdentities(recorded, retained) };
  assert.equal(retained.inputIdentities.length, 1);
  assert.deepEqual(exactWatchInputMatch(retained, path.posix)(event), [recorded.inputIdentities[0].input]);
  const unknown = { ...plan, ...retainedWatchInputIdentities(recorded, plan) };
  assert.equal(exactWatchInputMatch(unknown, path.posix)(event), undefined);
});
