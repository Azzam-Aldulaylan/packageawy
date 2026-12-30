import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { mkdtemp, realpath, stat, unlink, writeFile } from 'node:fs/promises';
import { panel, deferred, manifest, lockfile } from './helpers/dashboard-startup.mjs';
import { checkpoint, gitTransition } from './helpers/observation-checkpoints.mjs';
import { fakeClock } from './helpers/exact-watch-swap-fixtures.mjs';
import { fixtureWatchPlan } from './helpers/panel-exact-watch.mjs';
import { loadProject } from '../out/host/projectResolution.js';
import { deriveProjectCacheKey } from '../out/core/cache/keys.js';

const entries = ['speculative startup', 'initial controller', 'startup restart', 'controller recreation',
  'ordinary reload', 'watcher reload', 'mutation local', 'project switch', 'branch switch'];
const members = ['a', 'b', 'c'];
const npmLock = version => {
  const parsed = JSON.parse(lockfile.replaceAll('1.0.0', version));
  for (const member of members) parsed.packages[member] = JSON.parse(manifest);
  return JSON.stringify(parsed);
};
const pnpmLock = version => JSON.stringify({ lockfileVersion: '9.0',
  importers: Object.fromEntries(members.map(member => [member, {
    dependencies: { 'clean-pkg': { specifier: '^1.0.0', version } },
  }])), packages: { [`clean-pkg@${version}`]: {} }, snapshots: { [`clean-pkg@${version}`]: {} },
});

for (const topology of ['shrinkwrap', 'package manager', 'workspace root']) for (const entry of entries) {
  test(`${entry} keeps final ${topology} state and evicts the validated shared path`, async t => {
    const root = await realpath(await mkdtemp(path.join(tmpdir(), 'packageawy-final-state-')));
    const workspaceManifest = { name: 'workspace', private: true, workspaces: members };
    await writeFile(path.join(root, 'package.json'), JSON.stringify(topology === 'workspace root' ? { name: 'workspace' } : workspaceManifest));
    await writeFile(path.join(root, 'package-lock.json'), npmLock('1.0.0'));
    const planning = deferred(), release = deferred(), clock = fakeClock();
    t.after(() => release.resolve());
    const initial = ['speculative startup', 'initial controller'].includes(entry);
    let hold = initial, held = false;
    const watchPlan = async (...args) => {
      if (hold && !held) { held = true; planning.resolve(); await release.promise; }
      return fixtureWatchPlan(...args);
    };
    const s = await panel(t, { workspace: root, projects: members, early: entry === 'speculative startup', clock,
      watchPlan, configurePlatform: platform => {
        const find = platform.findFiles;
        // Discover real additions instead of the startup helper's fixed package-lock list.
        platform.findFiles = async search => {
          if (!search.include.includes('package-lock.json')) return find(search);
          const candidates = ['', ...members].flatMap(dir => ['package-lock.json', 'npm-shrinkwrap.json', 'pnpm-lock.yaml']
            .map(name => path.join(root, dir, name)));
          const exists = await Promise.all(candidates.map(file => stat(file).then(() => true, error => {
            if (error.code !== 'ENOENT') throw error;
            return false;
          })));
          return candidates.filter((_file, index) => exists[index]);
        };
      } });
    s.gate.resolve();
    if (!initial) await s.ready();
    s.current.requestAutomaticUsageRefresh = () => {};
    const target = entry === 'project switch' ? 'b' : 'a';
    const targetRoot = path.join(root, target);
    const transition = entry === 'branch switch' ? await gitTransition(root) : undefined;
    hold = true;
    let running;
    if (entry === 'speculative startup') running = s.current.startup.preparation;
    else if (entry === 'initial controller') running = s.ready();
    else if (entry === 'startup restart') {
      s.current.requestedManifestPath = path.join(root, 'a/package.json');
      s.current.startStartup(); running = s.current.startup.preparation;
    }
    else if (entry === 'controller recreation') {
      s.current.controller.dispose(); s.current.controller = undefined; s.current.pending = undefined;
      running = s.current.ensureController();
    } else if (entry === 'watcher reload') {
      s.current.onWatchedFileEvent('lockfile'); running = s.current.fileChangeCoordinator.flushAll();
    } else if (entry === 'mutation local') running = s.current.readAndApplyMutationLocalState();
    else if (entry === 'project switch') running = s.open(target);
    else if (entry === 'branch switch') {
      const reconciled = checkpoint(s.current, 'reconcileAfterGitHeadChange');
      await transition(() => s.current.onGitHeadChanged()); clock.advance(300); running = reconciled.settled;
    } else running = s.refresh();
    // Install cleanup before assertions, so a failed regression cannot leave preparation held.
    t.after(async () => { release.resolve(); await running; });
    await planning.promise;
    const c = s.current.controller;
    assert.equal(c.upgradeSource.packageManager, 'npm');
    const earlyRoot = topology === 'workspace root' ? targetRoot : root;
    assert.equal(c.upgradeSource.lockfilePath, path.join(earlyRoot, 'package-lock.json'));
    assert.equal(c.upgradeSource.mutationTarget.target.root, earlyRoot);
    assert.equal(s.current.observation.pending, true);
    const changedLock = path.join(root, topology === 'shrinkwrap' ? 'npm-shrinkwrap.json' : topology === 'package manager' ? 'pnpm-lock.yaml' : 'package-lock.json');
    const lock = topology === 'package manager' ? pnpmLock : npmLock;
    await writeFile(changedLock, lock('1.0.1'));
    if (topology === 'workspace root') await writeFile(path.join(root, 'package.json'), JSON.stringify(workspaceManifest));
    if (topology === 'package manager') {
      await Promise.all(members.flatMap(member => [
        writeFile(path.join(root, member, 'package.json'), JSON.stringify({ ...JSON.parse(manifest), packageManager: 'pnpm@10.0.0' })),
        unlink(path.join(root, member, 'package-lock.json')),
      ]));
      await writeFile(path.join(root, 'pnpm-workspace.yaml'), JSON.stringify({ packages: members }));
    }
    await writeFile(path.join(targetRoot, '.npmrc'), 'registry=https://validated.example/\n@scope:registry=https://scope.example/\nstrict-peer-deps=true');
    release.resolve();
    const local = await running;
    await s.current.observation.whenSettled(); await s.current.observation.displaySettled;
    if (['speculative startup', 'startup restart'].includes(entry)) await s.ready();
    if (entry === 'controller recreation') await s.current.presentDashboard();
    assert.equal(s.current.controller, c);
    const candidate = s.current.selectedProject;
    const final = await loadProject(s.platform, candidate);
    assert.equal(final.lockfilePath, changedLock, 'the fixture really changed lockfile topology');
    assert.equal(final.packageManager, topology === 'package manager' ? 'pnpm' : 'npm');
    assert.equal(final.mutationTarget.ok, true);
    assert.equal(final.mutationTarget.target.root, root);
    assert.equal(final.importerId, target);
    assert.equal(c.root, targetRoot);
    for (const key of Object.keys(c.upgradeSource)) {
      assert.deepEqual(c.upgradeSource[key], final[key] ?? null, `controller ${key} uses validation`);
    }
    assert.equal(candidate.manifestPath, `${target}/package.json`);
    assert.equal(c.options.projectInfo.manifestPath, candidate.manifestPath);
    assert.equal(c.options.cacheKey, deriveProjectCacheKey(candidate.id, final.registry, final.packageManager, final.resolvedRegistry.scoped));
    assert.equal(s.current.selectedLockfilePath, changedLock, 'panel lockfile uses validation after the owner finishes');
    assert.equal(s.current.selectedPackageManager, final.packageManager, 'panel package manager uses validation');
    if (entry === 'mutation local') assert.deepEqual(local.project, final, 'mutation completion returns final workspace and registry facts');
    assert.equal(s.current.observation.complete, true);
    assert.equal(s.current.runtimeFailed, false);
    assert.equal(s.snapshots().at(-1).data.rows[0].current, '1.0.1');
    // c has never been opened, but its persisted rows depend on this same shared lockfile.
    assert.ok(s.controllers.every(controller => controller.root !== path.join(root, 'c')));
    const siblingProject = await loadProject(s.platform, { ...candidate, dir: 'c', manifestPath: 'c/package.json' });
    assert.equal(siblingProject.lockfilePath, changedLock);
    const cache = s.current.projectCacheStore;
    const sibling = { ...cache.get(c.options.cacheKey), lockfilePath: changedLock };
    assert.ok(sibling.rows?.length > 0, 'seed a real persisted snapshot for the unopened sibling');
    const siblingKey = 'unopened-sibling', evictions = [], evict = cache.deleteByLockfilePath.bind(cache);
    cache.deleteByLockfilePath = file => { evictions.push(file); evict(file); };
    cache.set(siblingKey, sibling);
    await writeFile(changedLock, lock('1.0.2'));
    const watcher = s.watchers.find(watch => !watch.disposed && watch.request?.files.includes(changedLock));
    assert.ok(watcher, 'the validated lockfile is watched');
    watcher.listener(changedLock);
    assert.deepEqual(evictions, [changedLock], 'immediate eviction uses the validated path');
    assert.equal(cache.get(siblingKey), undefined);
    cache.set(siblingKey, sibling);
    await s.current.fileChangeCoordinator.flushAll();
    assert.deepEqual(evictions, [changedLock, changedLock], 'drained eviction uses the validated path too');
    assert.equal(cache.get(siblingKey), undefined);
    assert.equal(s.current.selectedLockfilePath, changedLock);
    assert.equal(s.current.selectedPackageManager, final.packageManager);
    assert.equal(c.upgradeSource.lockfilePath, changedLock);
    assert.equal(s.snapshots().at(-1).data.rows[0].current, '1.0.2');
    assert.equal(cache.get(c.options.cacheKey).lockfilePath, changedLock, 'the newly persisted selected entry survives eviction');
  });
}
