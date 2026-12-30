import assert from 'node:assert/strict';
import test from 'node:test';
import { writeFile, rm, mkdir, rename } from 'node:fs/promises';
import path from 'node:path';
import { panel, deferred, until } from './helpers/dashboard-startup.mjs';
import { USAGE_FILE_WATCH_GLOB } from '../out/host/usage/workspaceFiles.js';

async function fixture(t, options = {}) {
  const s = await panel(t, options);
  const files = new Set();
  const find = s.platform.findFiles;
  s.platform.findFiles = search => search.include.startsWith('**/*.{js')
    ? Promise.resolve([...files]) : find(search);
  await s.prepared(); s.gate.resolve(); await s.ready();
  await until(() => s.posted.some(m => m.status === 'cleanup-result'));
  s.source = async names => {
    for (const file of files) await rm(file);
    files.clear();
    for (const name of names) {
      const file = path.join(s.root, 'a', name);
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, "import 'clean-pkg';\n"); files.add(file);
    }
  };
  s.emitSource = () => s.watchers.findLast(w => !w.disposed && w.glob === USAGE_FILE_WATCH_GLOB)
    .listener(path.join(s.root, 'a/index.ts'));
  await s.source(['initial.ts']);
  await s.current.usageCoordinator.handleWhereUsed({ package: 'clean-pkg', sessionId: 'manage', attemptId: 'initial' });
  s.start = s.posted.length;
  s.latest = () => s.posted.slice(s.start).findLast(m => m.status === 'usage-superseded');
  s.result = () => s.posted.slice(s.start).findLast(m => m.status === 'usage-result');
  s.settled = async names => {
    await until(() => s.result()?.attemptId === s.latest()?.attemptId && s.result() !== undefined);
    assert.deepEqual(s.result().analysis.result.references.map(r => path.basename(r.filePath)).sort(), [...names].sort());
    assert.equal(s.posted.slice(s.start).some(m => m.status === 'usage-error'), false,
      'stale work must hand off to Checking usage, never Usage check failed');
    assert.equal(s.current.usageCoordinator.pendingSourceReloads.size, 0);
    assert.equal(s.current.usageCoordinator.replacements.size, 0);
  };
  return s;
}

test('folder rename events replace visible references for ordinary and dotted directories', async t => {
  const s = await fixture(t);
  await s.source(['src/initial.ts']);
  s.current.usageCoordinator.invalidateProjectSource();
  await s.current.usageCoordinator.handleWhereUsed({ package: 'clean-pkg', sessionId: 'manage', attemptId: 'folder' });
  let previous = 'src';
  for (const next of ['src.v2', 'moved']) {
    s.start = s.posted.length;
    const oldPath = path.join(s.root, 'a', previous);
    const newPath = path.join(s.root, 'a', next);
    await rename(oldPath, newPath);
    const find = s.platform.findFiles;
    s.platform.findFiles = async search => (await find(search)).map(file =>
      file.startsWith(oldPath + path.sep) ? newPath + file.slice(oldPath.length) : file);
    const watcher = s.watchers.findLast(w => !w.disposed && w.glob === USAGE_FILE_WATCH_GLOB);
    watcher.listener(oldPath);
    watcher.listener(newPath);
    assert.ok(s.latest(), 'a directory event must supersede visible usage synchronously');
    await s.settled(['initial.ts']);
    assert.equal(s.result().analysis.result.references[0].filePath, `a/${next}/initial.ts`);
    // The visible replacement finishes before the separately queued cleanup
    // scan. That scan also reads initial.ts and can block a Windows rename.
    await until(() => s.posted.slice(s.start).some(m => m.status === 'cleanup-result' &&
      Date.parse(m.cacheExpiresAt) > Date.now()) && !s.current.usageCoordinator.isBusy());
    previous = next;
  }
});

for (const order of ['HEAD first', 'source first', 'HEAD only']) {
  test(`unchanged manifests: ${order} rechecks visible usage after the accepted branch reload, repeatedly`, async t => {
    const s = await fixture(t);
    const load = s.current.loadProjectMeasured.bind(s.current);
    for (let branch = 0; branch < 3; branch++) {
      s.start = s.posted.length;
      const gate = deferred(); t.after(() => gate.resolve());
      let reading = false;
      s.current.loadProjectMeasured = async (...args) => { reading = true; await gate.promise; return load(...args); };
      const names = [`branch-${branch}.ts`];
      await s.source(names);
      if (order === 'source first') s.emitSource();
      s.current.onGitHeadChanged();
      if (order === 'HEAD first') s.emitSource();
      assert.ok(s.latest(), 'HEAD must retain visible request ownership through Checking usage');
      await until(() => reading);
      await s.current.usageCoordinator.runPendingUsageReplacements();
      assert.equal(s.result(), undefined, 'replacement cannot publish before branch reload acceptance');
      gate.resolve();
      await s.settled(names);
      assert.ok(s.posted.slice(s.start).some(m => 'data' in m && m.status !== 'stale'), 'dashboard reloads unchanged manifests');
    }
  });
}

test('rapid A to B to C switches reject the held B reload and publish only C references', async t => {
  const s = await fixture(t);
  const load = s.current.loadProjectMeasured.bind(s.current);
  const gate = deferred(); t.after(() => gate.resolve());
  let reads = 0;
  s.current.loadProjectMeasured = async (...args) => { reads++; if (reads === 1) await gate.promise; return load(...args); };
  await s.source(['b.ts']); s.current.onGitHeadChanged(); s.emitSource();
  await until(() => reads === 1);
  await s.source(['c.ts']); s.emitSource(); s.current.onGitHeadChanged();
  gate.resolve();
  await s.settled(['c.ts']);
  assert.equal(s.posted.slice(s.start).filter(m => m.status === 'usage-result').length, 1);
  assert.ok(reads >= 2);
});

test('a HEAD change during an already running usage scan transfers ownership to the branch replacement', async t => {
  const s = await fixture(t);
  const read = s.platform.readFile;
  const gate = deferred(); t.after(() => gate.resolve());
  let held = false;
  s.platform.readFile = async file => {
    const bytes = await read(file);
    if (file.endsWith('initial.ts') && !held) { held = true; await gate.promise; }
    return bytes;
  };
  const running = s.current.usageCoordinator.handleWhereUsed({ package: 'clean-pkg', sessionId: 'manage', attemptId: 'running' }, true);
  await until(() => held);
  await s.source(['current.ts']); s.current.onGitHeadChanged(); s.emitSource();
  gate.resolve(); await running;
  await s.settled(['current.ts']);
  assert.equal(s.posted.slice(s.start).some(m => m.status === 'usage-result' && m.attemptId === 'running'), false);
});

for (const end of ['load failure', 'discovery failure', 'project disappearance', 'selection change']) {
  test(`branch replacement explicitly settles ${end}`, async t => {
    const projects = ['a', 'b'];
    const s = await fixture(t, { projects });
    s.current.onGitHeadChanged();
    assert.ok(s.latest());
    const replacement = s.latest();
    if (end === 'load failure') await writeFile(path.join(s.root, 'a/package.json'), '{');
    if (end === 'discovery failure') {
      const find = s.platform.findFiles;
      s.platform.findFiles = search => {
        if (search.include === '**/package.json') throw new Error('discovery failed');
        return find(search);
      };
    }
    if (end === 'project disappearance') { projects.length = 0; await rm(path.join(s.root, 'a'), { recursive: true }); }
    if (end === 'selection change') await s.current.openManifest(path.join(s.root, 'b/package.json'));
    await until(() => s.posted.slice(s.start).some(m => m.status === 'usage-error' && m.attemptId === replacement.attemptId));
    assert.equal(s.current.usageCoordinator.replacements.size, 0);
    assert.equal(s.current.usageCoordinator.pendingSourceReloads.size, 0);
    await until(() => !s.current.branchChangeCoordinator.hasPending);
  });
}

test('a source burst retains one replacement owner and waits for the bounded collection window', async t => {
  const s = await fixture(t);
  await s.source(['current.ts']);
  s.emitSource();
  const deadline = s.current.projectCompatibilityInvalidationTimer;
  for (let index = 0; index < 100; index++) s.emitSource();
  assert.equal(s.current.projectCompatibilityInvalidationTimer, deadline, 'burst events must not postpone refresh');
  assert.equal(s.posted.slice(s.start).filter(m => m.status === 'usage-superseded').length, 1);
  await s.current.usageCoordinator.runPendingUsageReplacements();
  assert.equal(s.result(), undefined, 'source batch holds replacements until the debounce boundary');
  await s.settled(['current.ts']);
  assert.equal(s.posted.slice(s.start).filter(m => m.status === 'usage-superseded').length, 1);
});

test('continuous excluded output cannot cancel an in-flight visible usage check', async t => {
  const s = await fixture(t);
  const read = s.platform.readFile;
  const gate = deferred(); t.after(() => gate.resolve());
  let held = false;
  s.platform.readFile = async file => {
    const bytes = await read(file);
    if (file.endsWith('initial.ts')) { held = true; await gate.promise; }
    return bytes;
  };
  const running = s.current.usageCoordinator.handleWhereUsed({ package: 'clean-pkg', sessionId: 'manage', attemptId: 'noisy' }, true);
  await until(() => held);
  const watcher = s.watchers.findLast(w => !w.disposed && w.glob === USAGE_FILE_WATCH_GLOB);
  const generation = s.current.projectCompatibilitySourceGeneration;
  for (let index = 0; index < 100; index++) {
    for (const file of ['dist/debug.log', 'dist/README.md', 'dist/generated/report.json', 'node_modules/pkg/index.ts']) {
      watcher.listener(path.join(s.root, 'a', file));
    }
  }
  assert.equal(s.current.projectCompatibilitySourceGeneration, generation);
  assert.equal(s.latest(), undefined);
  gate.resolve(); await running;
  assert.equal(s.result()?.attemptId, 'noisy');
  assert.equal(s.posted.slice(s.start).filter(m => m.status === 'usage-error').length, 0);
});

test('excluded build churn stays quiet above the usage file cap', async t => {
  const s = await fixture(t);
  const projectRoot = path.join(s.root, 'a');
  const discovered = [path.join(projectRoot, 'initial.ts'), ...Array.from({ length: 6000 },
    (_, index) => path.join(projectRoot, `source-${index}.ts`))];
  const find = s.platform.findFiles;
  s.platform.findFiles = search => search.include.startsWith('**/*.{js')
    ? Promise.resolve(discovered.slice(0, search.maxResults)) : find(search);

  await s.current.usageCoordinator.handleWhereUsed({ package: 'clean-pkg', sessionId: 'manage', attemptId: 'capped' }, true);
  assert.equal(s.result()?.analysis.result.truncated, true);
  const watcher = s.watchers.findLast(w => !w.disposed && w.glob === USAGE_FILE_WATCH_GLOB);
  const generation = s.current.projectCompatibilitySourceGeneration;
  const dist = path.join(projectRoot, 'dist');
  await mkdir(dist);
  for (let index = 0; index < 15; index++) {
    const file = path.join(dist, `bundle-${index}.js`);
    await writeFile(file, 'export {};');
    watcher.listener(file);
  }
  assert.equal(s.current.projectCompatibilitySourceGeneration, generation);
  assert.equal(s.latest(), undefined);
  watcher.listener(discovered[0]);
  assert.ok(s.latest());
});
