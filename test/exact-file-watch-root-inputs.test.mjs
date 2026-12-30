import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { planExactFileWatches } from '../out/host/exactFileWatchPlan.js';
import { exactFileWatchMatcher } from '../out/host/platform/exactFileWatchMatcher.js';
import { fake, file, directory, input, scope, requestAt } from './helpers/exact-watch-fixtures.mjs';

for (const [p, root] of [[path.posix, '/'], [path.win32, 'C:\\']]) {
  for (const present of [true, false]) test(`${root} shares only recorded immediate file inputs, present=${present}`, async () => {
    const names = ['package.json', 'pnpm-workspace.yaml', 'pnpm-workspace.yml', '.npmrc'];
    const paths = names.map(name => p.join(root, name));
    const plan = await planExactFileWatches(input(...paths, ...paths), scope(p.join(root, 'Users/dev/app')),
      fake(p, present ? Object.fromEntries(paths.map(filePath => [filePath, file])) : {}));
    assert.equal(plan.complete, true);
    assert.equal(plan.requests.length, 1);
    const request = requestAt(plan, root);
    assert.deepEqual(request.files, paths);
    assert.deepEqual(request.structuralPaths, paths);
    assert.equal(request.recursive, false);
    const matches = exactFileWatchMatcher(request, p);
    for (const kind of ['change', 'create', 'delete', 'move', 'rename']) {
      for (const target of paths) assert.equal(matches({ kind, path: target }), true);
      assert.equal(matches({ kind, path: p.join(root, 'somewhere/package.json') }), false);
      assert.equal(matches({ kind, path: p.join(root, 'unrecorded') }), false);
    }
  });
}

test('an ordinary npm project under the home folder plans complete coverage including absent root probes', async () => {
  const inputs = input('/home/dev/app/package.json', '/home/dev/app/package-lock.json',
    '/home/dev/app/.npmrc', '/home/dev/.npmrc', '/home/dev/package.json', '/home/package.json', '/package.json',
    '/home/dev/pnpm-workspace.yaml', '/home/pnpm-workspace.yaml', '/pnpm-workspace.yaml',
    '/home/dev/pnpm-workspace.yml', '/home/pnpm-workspace.yml', '/pnpm-workspace.yml');
  const plan = await planExactFileWatches(inputs, scope('/home/dev/app', '/home/dev'), fake(path.posix, {
    '/home': directory, '/home/dev': directory, '/home/dev/app': directory,
    '/home/dev/app/package.json': file, '/home/dev/app/package-lock.json': file,
  }));
  assert.equal(plan.complete, true);
  assert.deepEqual(plan.incomplete, []);
  assert.deepEqual(requestAt(plan, '/').files, ['/package.json', '/pnpm-workspace.yaml', '/pnpm-workspace.yml']);
});

test('share roots, structural root frontiers and ancestor node_modules stay refused', async () => {
  const share = '\\\\server\\share\\';
  const unc = await planExactFileWatches(input(path.win32.join(share, 'package.json')),
    scope(path.win32.join(share, 'home/app')), fake(path.win32, {}));
  assert.equal(unc.complete, false);
  assert.deepEqual(unc.requests, []);
  const local = await planExactFileWatches(input('/missing/deep/config', '/node_modules/config'),
    scope('/home/app', '/home'), fake(path.posix, {}));
  assert.equal(local.complete, false);
  assert.deepEqual(local.requests, []);
  assert.ok(local.incomplete.some(entry => entry.reason === 'node_modules'));
});
