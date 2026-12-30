/**
 * The dashboard with a real project load: a refused mutation target shows
 * its reason, keeps the dashboard usable for viewing, refuses changes as an
 * expected answer (never the internal-error pause), and the watchers cover
 * every file the target is resolved from.
 */

import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { DashboardPanel } from '../out/host/dashboardPanel.js';
import { INFERRED_OUTSIDE_PNPM_WORKSPACE_REASON, OUTSIDE_FOLDER_REASON } from '../out/host/mutationTarget.js';
import { lockfile, manifest, panel, until } from './helpers/dashboard-startup.mjs';

test('a workspace member opened as the folder shows the reason and refuses changes without pausing', async (t) => {
  const repo = await realpath(await mkdtemp(path.join(tmpdir(), 'packageawy-member-folder-')));
  t.after(() => rm(repo, { recursive: true, force: true }));
  await writeFile(path.join(repo, 'package.json'), JSON.stringify({ name: 'repo', private: true, workspaces: ['packages/*'] }));
  await writeFile(path.join(repo, 'package-lock.json'), lockfile);
  const opened = path.join(repo, 'packages');
  await mkdir(opened, { recursive: true });

  const s = await panel(t, { workspace: opened });
  s.gate.resolve();
  await s.ready();
  await until(() => s.snapshots().length > 0);
  const data = s.snapshots().at(-1).data;
  assert.equal(data.readOnlyReason, OUTSIDE_FOLDER_REASON);
  assert.ok(data.rows.length > 0, 'the dashboard still shows the dependencies');

  await DashboardPanel.dispatchIntegrationTestMessage({ type: 'upgrade', requestId: 'r', package: 'clean-pkg', target: '1.0.1' });
  await until(() => s.posted.some((message) => message.status === 'upgrade-error'));
  const refused = s.posted.find((message) => message.status === 'upgrade-error');
  assert.deepEqual(refused.error, { code: 'CHANGES_UNAVAILABLE', message: OUTSIDE_FOLDER_REASON });
  assert.equal(s.posted.some((message) => message.status === 'runtime-error'), false);
  assert.equal(s.current.runtimeFailed, false, 'an expected refusal never pauses changes');
});

for (const manager of ['npm', 'pnpm']) {
  test(`an existing ${manager} member refusal keeps its target identity and cache key`, async t => {
    const repo = await realpath(await mkdtemp(path.join(tmpdir(), 'packageawy-member-cache-')));
    t.after(() => rm(repo, { recursive: true, force: true }));
    const opened = path.join(repo, 'packages/app');
    await writeFile(path.join(repo, 'package.json'), JSON.stringify({
      name: 'repo', private: true, ...(manager === 'npm' ? { workspaces: ['packages/*'] } : {}),
    }));
    if (manager === 'pnpm') await writeFile(path.join(repo, 'pnpm-workspace.yaml'), 'packages: ["packages/*"]\n');
    const s = await panel(t, { workspace: opened, projects: [''], target: '', early: false });
    await rm(path.join(opened, 'package-lock.json'));
    if (manager === 'pnpm') {
      await writeFile(path.join(opened, 'package.json'), JSON.stringify({ ...JSON.parse(manifest), packageManager: 'pnpm@9.15.1' }));
    }
    s.gate.resolve();
    await s.ready();
    await until(() => s.snapshots().length > 0);
    const { controller } = s.current;
    const { mutationTarget } = controller.upgradeSource;
    assert.equal(mutationTarget.refusal.workspacePackageManager, manager);
    assert.equal(mutationTarget.refusal.reason, OUTSIDE_FOLDER_REASON);
    assert.equal(mutationTarget.identity, JSON.stringify([
      'refused', 'OUTSIDE_FOLDER', 'Dependency changes would write outside this opened folder. Open the workspace root to enable changes.',
    ]));
    const projectId = JSON.stringify([`file://${opened}`, 'package.json']);
    assert.equal(controller.options.cacheKey, JSON.stringify([projectId, 'https://registry.npmjs.org/', manager]));
  });
}

test('the host refuses every dependency change for an undeclared pnpm member opened alone', async t => {
  const repo = await realpath(await mkdtemp(path.join(tmpdir(), 'packageawy-pnpm-member-')));
  t.after(() => rm(repo, { recursive: true, force: true }));
  const workspaceFile = path.join(repo, 'pnpm-workspace.yaml');
  const lockfile = path.join(repo, 'pnpm-lock.yaml');
  await writeFile(path.join(repo, 'package.json'), '{"name":"repo","private":true}');
  await writeFile(workspaceFile, 'packages:\n  - packages/*\n');
  const opened = path.join(repo, 'packages/app');
  const processes = [];
  const s = await panel(t, {
    workspace: opened, projects: [''], target: '', early: false,
    configurePlatform(platform) {
      platform.getSetting = (key, fallback) => key === 'security.publicAdvisoryCheck' ? false : fallback;
      platform.runProcess = request => { processes.push(request); throw new Error('Unexpected package manager invocation'); };
    },
  });
  await rm(path.join(opened, 'package-lock.json'));
  s.gate.resolve();
  await s.ready();
  await until(() => s.snapshots().length > 0);
  const cacheKey = s.current.controller.options.cacheKey;
  assert.equal(s.current.controller.upgradeSource.mutationTarget.target.packageManager, 'npm');
  const lockfileWatch = s.watchers.find(watcher => !watcher.disposed && watcher.request?.files.includes(lockfile));
  assert.ok(lockfileWatch, 'creation of the outer pnpm lockfile is watched');
  await writeFile(lockfile, 'lockfileVersion: 9\n');
  lockfileWatch.listener(lockfile);
  await s.current.fileChangeCoordinator.flush();
  await until(() => s.snapshots().at(-1).data.workspaceRootOutsideFolder === 'pnpm');
  const { data } = s.snapshots().at(-1);
  assert.equal(data.packageManager, 'npm');
  assert.equal(s.current.controller.options.cacheKey, cacheKey);
  assert.equal(data.workspaceRootOutsideFolder, 'pnpm');
  assert.equal(data.readOnlyReason, 'This project belongs to a pnpm workspace outside the opened folder. Open the workspace root to check installed versions and which changes are available.');
  const { mutationTarget } = s.current.controller.upgradeSource;
  assert.equal(mutationTarget.refusal.code, 'OUTSIDE_FOLDER');
  assert.equal(mutationTarget.identity, JSON.stringify(['refused', 'OUTSIDE_FOLDER', OUTSIDE_FOLDER_REASON]));

  s.current.upgradeCoordinator.options.smartCleanupRemovalEvidence = () => ({
    isCurrent: () => true, revalidate: async () => true,
  });
  const requests = [
    [{ type: 'bulk-remove', changes: [{ package: 'clean-pkg' }] }, 'remove-error'],
    [{ type: 'bulk-remove', changes: [{ package: 'clean-pkg' }, { package: 'other-pkg' }] }, 'remove-error'],
    [{ type: 'upgrade', requestId: 'upgrade', package: 'clean-pkg', target: '1.0.1' }, 'upgrade-error'],
    [{ type: 'analyze-remediation', package: 'clean-pkg' }, 'remediation-error'],
    [{ type: 'smart-cleanup-remove', requestId: 'cleanup', removalRequestId: 'impact', packages: ['clean-pkg'] }, 'remove-error'],
  ];
  for (const [message, status] of requests) {
    const start = s.posted.length;
    await DashboardPanel.dispatchIntegrationTestMessage(message);
    const refused = await s.waitMessage(message => message.status === status, start);
    assert.deepEqual(refused.error, { code: 'CHANGES_UNAVAILABLE', message: INFERRED_OUTSIDE_PNPM_WORKSPACE_REASON });
  }
  assert.deepEqual(processes, []);
  assert.equal(s.current.runtimeFailed, false);
  await assert.rejects(stat(path.join(opened, 'package-lock.json')), { code: 'ENOENT' });

  const watch = s.watchers.find(watcher => !watcher.disposed && watcher.request?.files.includes(workspaceFile));
  assert.ok(watch, 'the outer pnpm workspace file is watched');
  await writeFile(workspaceFile, 'packages:\n  - other/*\n');
  watch.listener(workspaceFile);
  await s.current.fileChangeCoordinator.flush();
  await until(() => s.snapshots().at(-1).data.workspaceRootOutsideFolder === undefined);
  assert.equal(s.snapshots().at(-1).data.workspaceRootOutsideFolder, undefined);
  assert.equal(s.current.controller.upgradeSource.mutationTarget.target.packageManager, 'npm');
  assert.equal(s.current.controller.options.cacheKey, cacheKey);
});

test('watchers cover every file the mutation target is resolved from inside the folder', async (t) => {
  const s = await panel(t, { projects: ['packages/app'], target: 'packages/app' });
  s.gate.resolve();
  await s.ready();
  await until(() => s.snapshots().length > 0);
  const live = s.watchers.filter((watcher) => !watcher.disposed);
  const globsAt = (dir) => live.filter((watcher) => watcher.base === path.join(s.root, dir)).map((watcher) => watcher.glob).join(' ');
  for (const dir of ['', 'packages']) {
    for (const name of ['package.json', 'package-lock.json', 'pnpm-lock.yaml']) {
      assert.ok(globsAt(dir).includes(name), `${name} is watched at ${dir || 'the folder root'}`);
    }
  }
  for (const name of ['.npmrc', 'package.json', 'package-lock.json']) {
    assert.ok(globsAt('packages/app').includes(name), `${name} is watched in the project`);
  }
});

test('sibling workspace members key the change lock by the workspace root', async (t) => {
  const repo = await realpath(await mkdtemp(path.join(tmpdir(), 'packageawy-lock-root-')));
  t.after(() => rm(repo, { recursive: true, force: true }));
  await writeFile(path.join(repo, 'package.json'), JSON.stringify({ name: 'repo', private: true, workspaces: ['packages/*'] }));
  const s = await panel(t, { workspace: repo, projects: ['packages/app', 'packages/lib'], target: 'packages/app' });
  s.gate.resolve();
  await s.ready();
  await until(() => s.snapshots().length > 0);
  assert.equal(s.current.controller.root, path.join(repo, 'packages/app'));
  assert.equal(s.current.upgradeCoordinator.options.mutationRoot(), repo);
});
