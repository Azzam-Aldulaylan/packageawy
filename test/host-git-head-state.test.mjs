import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { deepestContainingRepository, readGitHeadIdentity, stableGitHeadIdentity } from '../out/host/gitHeadState.js';

test('stable HEAD identity ignores status-only changes', () => {
  const head = { commit: 'abc', name: 'feature', upstream: { remote: 'origin', name: 'feature' } };
  assert.equal(stableGitHeadIdentity(head), stableGitHeadIdentity({ ...head }));
});

test('stable HEAD identity changes for commit and branch/ref changes', () => {
  assert.notEqual(stableGitHeadIdentity({ commit: 'abc', name: 'one' }), stableGitHeadIdentity({ commit: 'def', name: 'one' }));
  assert.notEqual(stableGitHeadIdentity({ commit: 'abc', name: 'one' }), stableGitHeadIdentity({ commit: 'abc', name: 'two' }));
});

test('the deepest containing repository owns a nested project', () => {
  const repositories = [
    { rootPath: '/work', value: 'outer' },
    { rootPath: '/work/packages/nested', value: 'nested' },
    { rootPath: '/elsewhere', value: 'other' },
  ];
  assert.equal(deepestContainingRepository(repositories, '/work/packages/nested/app/package.json'), 'nested');
  assert.equal(deepestContainingRepository(repositories, '/not-work/package.json'), undefined);
});

test('Git unavailable or a non-Git project cleanly yields no repository', () => {
  assert.equal(deepestContainingRepository([], '/work/package.json'), undefined);
  assert.equal(stableGitHeadIdentity(undefined), null);
});

test('disk HEAD identity follows a linked worktree and its packed branch refs', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'packageawy-git-head-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const project = path.join(root, 'checkout');
  const gitDir = path.join(root, 'repo/worktrees/checkout');
  const first = 'a'.repeat(40), second = 'b'.repeat(40);
  await mkdir(path.join(project, 'member'), { recursive: true });
  await mkdir(gitDir, { recursive: true });
  await writeFile(path.join(project, '.git'), 'gitdir: ../repo/worktrees/checkout\n');
  await writeFile(path.join(gitDir, 'commondir'), '../..\n');
  await writeFile(path.join(root, 'repo/packed-refs'), `${first} refs/heads/one\n${first} refs/heads/two\n`);
  await writeFile(path.join(gitDir, 'HEAD'), 'ref: refs/heads/one\n');
  const read = async () => JSON.parse(await readGitHeadIdentity(path.join(project, 'member')));
  assert.deepEqual(await read(), [project, 'refs/heads/one', first]);
  await writeFile(path.join(gitDir, 'HEAD'), 'ref: refs/heads/two\n');
  assert.deepEqual(await read(), [project, 'refs/heads/two', first]);
  await writeFile(path.join(root, 'repo/packed-refs'), `${second} refs/heads/two\n`);
  assert.deepEqual(await read(), [project, 'refs/heads/two', second]);
});
