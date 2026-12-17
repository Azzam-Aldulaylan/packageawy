import assert from 'node:assert/strict';
import io, { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { readInstallWorkspaceFingerprint, readPnpmWorkspaceLayout } from '../out/host/pnpmWorkspaceLayout.js';
import { canonicalProjectRoot, ProjectMutationLocks } from '../out/host/projectMutationLock.js';
import { inspectRecovery } from '../out/host/recovery/inspection.js';
import { appHarness } from './helpers/app-harness.mjs';
import { deferred, panel } from './helpers/dashboard-startup.mjs';
import { makeCoordinator } from './helpers/removal-project.mjs';
import { withoutFsync } from './helpers/without-fsync.mjs';

withoutFsync();

const message = 'Project files changed while Packageawy was updating dependencies, so the result was not confirmed. Your files were left as they are and the backup was kept. Check the lockfile before you continue.';
const eligibility = { packageName: 'clean-pkg', currentVersion: '1.0.0', targetVersion: '1.0.1', classification: 'prod' };
const memberManifest = range => JSON.stringify({ name: 'a', dependencies: { 'clean-pkg': range }, scripts: { test: 'node test.js' } });
const siblingManifest = version => JSON.stringify({ name: 'b', dependencies: { 'is-number': version } });
const workspaceYaml = 'packages:\n  - "*"\n';

function lockfile(manager, specifier, version) {
  if (manager === 'pnpm') {
    return JSON.stringify({ lockfileVersion: '9.0', importers: {
      '.': {}, a: { dependencies: { 'clean-pkg': { specifier, version } } },
      b: { dependencies: { 'is-number': { specifier: '6.0.0', version: '6.0.0' } } },
    }, packages: { [`clean-pkg@${version}`]: {}, 'is-number@6.0.0': {} },
    snapshots: { [`clean-pkg@${version}`]: {}, 'is-number@6.0.0': {} } });
  }
  return JSON.stringify({ lockfileVersion: 3, packages: {
    '': { name: 'workspace', workspaces: ['*'] },
    a: JSON.parse(memberManifest(specifier)), b: JSON.parse(siblingManifest('6.0.0')),
    'node_modules/a': { resolved: 'a', link: true }, 'node_modules/b': { resolved: 'b', link: true },
    'node_modules/clean-pkg': { version }, 'node_modules/is-number': { version: '6.0.0' },
  } });
}

async function heldUpgrade(t, {
  manager = 'pnpm', hold = 'install', verify = false, useGit = false, remediation = false,
  siblingFormat = 'json', configureCoordinator,
} = {}) {
  const held = deferred(), release = deferred();
  let headChanged;
  const s = await panel(t, { projects: ['a', 'b'], early: false, configurePlatform(platform) {
    platform.watchGitHead = async (_project, listener) => {
      headChanged = listener;
      return { dispose() {} };
    };
  } });
  const manifestPath = path.join(s.root, 'a/package.json');
  const siblingPath = path.join(s.root, `b/package.${siblingFormat}`);
  const workspacePath = path.join(s.root, 'pnpm-workspace.yaml');
  const lockfilePath = path.join(s.root, manager === 'pnpm' ? 'pnpm-lock.yaml' : 'package-lock.json');
  const beforeLock = lockfile(manager, '^1.0.0', '1.0.0');
  const exactLock = lockfile(manager, '1.0.1', '1.0.1');
  const styledLock = lockfile(manager, '^1.0.1', '1.0.1');
  await writeFile(path.join(s.root, 'package.json'), JSON.stringify({ name: 'workspace', private: true,
    ...(manager === 'npm' ? { workspaces: ['*'] } : { packageManager: 'pnpm@10.0.0' }) }));
  for (const dir of ['a', 'b']) await rm(path.join(s.root, dir, 'package-lock.json'));
  await writeFile(manifestPath, memberManifest('^1.0.0'));
  if (siblingFormat !== 'json') await rm(path.join(s.root, 'b/package.json'));
  await writeFile(siblingPath, siblingManifest('6.0.0'));
  await writeFile(lockfilePath, beforeLock);
  if (manager === 'pnpm') await writeFile(workspacePath, workspaceYaml);
  const headPath = path.join(s.root, '.git/HEAD');
  if (useGit) {
    await mkdir(path.dirname(headPath));
    await writeFile(headPath, 'a'.repeat(40));
  }
  if (useGit === 'nested') {
    const gitDir = path.join(s.root, '.git/modules/a');
    await mkdir(gitDir, { recursive: true });
    await writeFile(path.join(s.root, 'a/.git'), 'gitdir: ../.git/modules/a\n');
    await writeFile(path.join(gitDir, 'HEAD'), 'c'.repeat(40));
    await writeFile(headPath, 'ref: refs/heads/main\n');
  }

  s.gate.resolve();
  await s.ready();
  const controller = s.current.controller;
  const snapshot = { root: controller.root, ...controller.upgradeSource };
  assert.equal(snapshot.importerId, 'a');
  assert.equal(snapshot.lockfilePath, lockfilePath);
  const layout = manager === 'pnpm' ? await readPnpmWorkspaceLayout({
    lockfileRoot: s.root, importerId: 'a', manifestText: snapshot.manifestText,
  }) : undefined;
  const coordinator = s.current.upgradeCoordinator;
  controller.validateBulkUpgradeRequest = () => ({ ok: true, upgrades: [eligibility] });
  coordinator.analysis = { id: 'upgrade', requests: [{ package: 'clean-pkg', target: '1.0.1' }],
    eligibility, snapshot, proposal: { changes: [eligibility] }, workspaceLayoutFingerprint: layout?.fingerprint ?? null,
    compatibilityStatus: 'compatible', smartPlanProposal: null, security: null, ignoreScripts: true,
    verificationScripts: verify ? [{ id: 'package-script:test', scriptName: 'test' }] : [], suggestedScriptNames: [],
    projectCompatibilityEvidenceFingerprint: null, expiresAt: Date.now() + 60_000 };
  if (remediation) coordinator.remediationPlans.set('fix', {
    id: 'fix', packageName: 'clean-pkg', snapshot, before: {}, targetAdvisories: [],
    proposedLockfileText: exactLock, packageManagerVersion: null, ignoreScripts: true,
    verificationScripts: [], suggestedScriptNames: [], plan: { automaticApplyAllowed: true, target: { resolved: [] } },
    presentation: { resolvedAdvisories: [], remainingAdvisories: [], verification: {} }, expiresAt: Date.now() + 60_000, stale: false,
  });
  coordinator.session.invocationResolver = () => ({ executable: 'node', prefixArgs: [`${manager}.js`], version: '10.0.0' });
  const commands = [], prompts = [];
  s.platform.showModalWarning = async (...args) => { prompts.push(args); return undefined; };
  s.platform.runProcess = async request => {
    const command = request.args.includes('test') ? 'verify' : request.args.includes('--lockfile-only') || request.args.includes('--package-lock-only') ? 'restyle' : 'install';
    commands.push(command);
    let exitCode = 0;
    if (command === hold) {
      held.resolve();
      exitCode = await release.promise;
    }
    if (command === 'install') {
      await mkdir(path.join(s.root, 'node_modules/clean-pkg'), { recursive: true });
      await writeFile(path.join(s.root, 'node_modules/clean-pkg/package.json'), '{"version":"1.0.1"}');
      await writeFile(lockfilePath, exactLock);
    } else if (command === 'restyle') {
      await writeFile(lockfilePath, styledLock);
    }
    return { onDidExit: listener => { setImmediate(() => listener(exitCode)); return { dispose() {} }; } };
  };

  if (hold === 'refresh') {
    const read = coordinator.options.readAndApplyMutationLocalState;
    coordinator.options.readAndApplyMutationLocalState = async () => {
      held.resolve();
      await release.promise;
      return read();
    };
  }
  configureCoordinator?.(coordinator, siblingPath);
  const running = s.current.handle(remediation ? { type: 'confirm-remediation', analysisId: 'fix' } : { type: 'confirm-upgrade', analysisId: 'upgrade' });
  t.after(async () => { release.resolve(1); await running; });
  if (hold !== 'none') await Promise.race([held.promise, running.then(() => assert.fail(JSON.stringify(s.posted.slice(-8))))]);
  return { ...s, coordinator, running, commands, prompts, manifestPath, siblingPath, workspacePath, lockfilePath,
    beforeLock, exactLock, styledLock, headPath, headChanged,
    async finish(exitCode = 0) {
      release.resolve(exitCode);
      await running;
      return s.posted.findLast(event => event.status === (remediation ? 'remediation-apply-result' : 'upgrade-result'))?.result;
    } };
}

for (const [name, change, options] of [
  ['pnpm sibling manifest', f => writeFile(f.siblingPath, siblingManifest('7.0.0')), {}],
  ['npm sibling manifest', f => writeFile(f.siblingPath, siblingManifest('7.0.0')), { manager: 'npm' }],
  ['sibling package.yaml', f => writeFile(f.siblingPath, 'name: b\ndependencies:\n  is-number: 7.0.0\n'), { siblingFormat: 'yaml' }],
  ['sibling package.json5', f => writeFile(f.siblingPath, "{name: 'b', dependencies: {'is-number': '7.0.0'}}"), { siblingFormat: 'json5' }],
  ['root pnpmfile', f => writeFile(path.join(f.root, '.pnpmfile.cjs'), 'module.exports = {};'), {}],
  ['member pnpmfile', f => writeFile(path.join(f.root, 'a/.pnpmfile.mjs'), 'export default {};'), {}],
  ['workspace configuration', f => writeFile(f.workspacePath, `${workspaceYaml}# changed\n`), {}],
  ['selected manifest', f => writeFile(f.manifestPath, `${memberManifest('1.0.1')}\n`), {}],
  ['HEAD before the watcher delivers the event', f => writeFile(f.headPath, 'b'.repeat(40)), { useGit: true }],
  ['HEAD that changed back', async f => {
    await writeFile(f.headPath, 'b'.repeat(40));
    f.headChanged(true);
    await writeFile(f.headPath, 'a'.repeat(40));
    f.headChanged(true);
  }, { useGit: true }],
  ['sibling manifest during range restyling', f => writeFile(f.siblingPath, siblingManifest('7.0.0')), { hold: 'restyle' }],
  ['workspace configuration during verification', f => writeFile(f.workspacePath, `${workspaceYaml}# changed\n`), { hold: 'verify', verify: true }],
  ['sibling manifest during the final project read', f => writeFile(f.siblingPath, siblingManifest('7.0.0')), { hold: 'refresh' }],
]) test(`upgrade retains the backup when a held command sees a changed ${name}`, async t => {
  const f = await heldUpgrade(t, options);
  await change(f);
  const manifest = await readFile(f.manifestPath);
  const result = await f.finish();
  assert.equal(result?.application, 'unconfirmed', JSON.stringify(f.posted.slice(-8)));
  assert.equal(result.rollbackMessage, message);
  assert.equal(result.undoId, undefined);
  assert.deepEqual(f.prompts, []);
  assert.deepEqual(f.commands, options.hold === 'verify' ? ['install', 'restyle', 'verify'] : options.hold === undefined ? ['install'] : ['install', 'restyle']);
  assert.deepEqual(await readFile(f.manifestPath), manifest);
  assert.equal(await readFile(f.lockfilePath, 'utf8'), options.hold === undefined ? f.exactLock : f.styledLock);
  assert.equal(f.coordinator.reservation.held.journal.data.outcome, 'rollback-incomplete');
});

test('ordinary upgrade keeps version ranges and Undo after byte-identical saves and install writes', async t => {
  const f = await heldUpgrade(t);
  for (const file of [f.manifestPath, f.siblingPath, f.workspacePath]) await writeFile(file, await readFile(file));
  f.current.onWatchedFileEvent('manifest');
  f.headChanged(false);
  const result = await f.finish();
  assert.equal(result?.application, 'applied', JSON.stringify(f.posted.slice(-8)));
  assert.equal(result.rollbackMessage, undefined);
  assert.ok(result.undoId);
  assert.deepEqual(f.commands, ['install', 'restyle']);
  assert.equal(await readFile(f.manifestPath, 'utf8'), memberManifest('^1.0.1'));
  assert.equal(await readFile(f.lockfilePath, 'utf8'), f.styledLock);
});

for (const manager of ['pnpm', 'npm']) {
  test(`${manager} upgrade is applied after root and member registry edits during install`, async t => {
    const f = await heldUpgrade(t, { manager });
    await writeFile(path.join(f.root, '.npmrc'), 'registry=https://root.example/\n');
    await writeFile(path.join(f.root, 'a/.npmrc'), 'registry=https://member.example/\n');
    f.current.onWatchedFileEvent('configuration');
    const result = await f.finish();
    assert.equal(result?.application, 'applied');
    assert.ok(result.undoId);
  });

  test(`${manager} upgrade is applied when verification creates a manifest outside the workspace patterns`, async t => {
    const f = await heldUpgrade(t, { manager, hold: 'verify', verify: true });
    await mkdir(path.join(f.root, 'a/dist'));
    await writeFile(path.join(f.root, 'a/dist/package.json'), '{"name":"build-output"}');
    const result = await f.finish();
    assert.equal(result?.application, 'applied');
    assert.equal(result.verification, 'passed');
    assert.ok(result.undoId);
  });

  test(`${manager} fingerprints manifests selected by literal and wildcard patterns`, async t => {
    const root = await mkdtemp(path.join(tmpdir(), 'packageawy-workspace-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const workspaces = ['packages/*', 'tools/b'];
    await writeFile(path.join(root, 'pnpm-workspace.yaml'), JSON.stringify({ packages: workspaces }));
    for (const dir of ['packages/a', 'tools/b', 'tools/c', 'packages/a/dist']) {
      await mkdir(path.join(root, dir), { recursive: true });
      await writeFile(path.join(root, dir, 'package.json'), JSON.stringify({ name: path.basename(dir) }));
    }
    const fingerprint = () => readInstallWorkspaceFingerprint(
      { root, packageManager: manager, workspaceMember: false, importerId: '.' }, JSON.stringify({ workspaces })
    );
    const before = await fingerprint();
    await writeFile(path.join(root, 'tools/c/package.json'), siblingManifest('7.0.0'));
    await writeFile(path.join(root, 'packages/a/dist/package.json'), siblingManifest('7.0.0'));
    if (manager === 'pnpm') await writeFile(path.join(root, 'tools/c/package.yaml'), 'name: c\n');
    assert.equal(await fingerprint(), before);
    await writeFile(path.join(root, 'tools/b/package.json'), siblingManifest('7.0.0'));
    const afterB = await fingerprint();
    assert.notEqual(afterB, before);
    await writeFile(path.join(root, 'packages/a/package.json'), memberManifest('^1.0.1'));
    assert.notEqual(await fingerprint(), afterB);
  });

  test(`${manager} fingerprints every discovered manifest when a workspace pattern is unsupported`, async t => {
    const root = await mkdtemp(path.join(tmpdir(), 'packageawy-workspace-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const workspaces = ['packages/a*'];
    await writeFile(path.join(root, 'pnpm-workspace.yaml'), JSON.stringify({ packages: workspaces }));
    await mkdir(path.join(root, 'tools'));
    const outsideManifest = path.join(root, 'tools', manager === 'pnpm' ? 'package.yaml' : 'package.json');
    const fingerprint = () => readInstallWorkspaceFingerprint(
      { root, packageManager: manager, workspaceMember: false, importerId: '.' }, JSON.stringify({ workspaces })
    );
    const before = await fingerprint();
    await writeFile(outsideManifest, manager === 'pnpm' ? 'name: tools\n' : '{"name":"tools"}');
    assert.notEqual(await fingerprint(), before);
  });
}

test('a sibling edit during the restore guard stops a failed install from rolling back', async t => {
  const f = await heldUpgrade(t, { configureCoordinator(coordinator, siblingPath) {
    const createGuard = coordinator.restoreGuard.bind(coordinator);
    coordinator.restoreGuard = (...args) => {
      const guard = createGuard(...args);
      return async () => {
        const refusal = await guard();
        assert.equal(refusal, null);
        await writeFile(siblingPath, siblingManifest('7.0.0'));
        return refusal;
      };
    };
  } });
  const result = await f.finish(1);
  assert.equal(result?.application, 'unconfirmed');
  assert.equal(result.rollbackMessage, message);
  assert.equal(result.undoId, undefined);
  assert.deepEqual(f.prompts, []);
  assert.equal(await readFile(f.manifestPath, 'utf8'), memberManifest('1.0.1'));
  assert.equal(await readFile(f.lockfilePath, 'utf8'), f.exactLock);
  assert.equal(f.coordinator.reservation.held.journal.data.outcome, 'rollback-incomplete');
});

test('a branch switch at the lockfile root stops rollback when the member has its own HEAD', async t => {
  const f = await heldUpgrade(t, { useGit: 'nested' });
  await writeFile(f.headPath, 'ref: refs/heads/other\n');
  const result = await f.finish(1);
  assert.equal(result?.application, 'unconfirmed');
  assert.equal(result.rollbackMessage, message);
  assert.equal(result.undoId, undefined);
  assert.equal(await readFile(f.lockfilePath, 'utf8'), f.exactLock);
  assert.equal(f.coordinator.reservation.held.journal.data.outcome, 'rollback-incomplete');
});

function failSiblingRead(t, siblingPath, when = () => true) {
  const open = io.open;
  t.mock.method(io, 'open', async (file, ...args) => {
    if (file === siblingPath && when()) throw Object.assign(new Error('Injected read error'), { code: 'EIO' });
    return open(file, ...args);
  });
  syncBuiltinESMExports();
  t.after(() => {
    io.open = open;
    syncBuiltinESMExports();
  });
}

for (const remediation of [false, true]) {
  test(`${remediation ? 'transitive fix' : 'upgrade'} refuses a baseline read error and releases the project lock`, async t => {
    let capturing = false;
    const f = await heldUpgrade(t, { remediation, hold: 'none', configureCoordinator(coordinator, siblingPath) {
      const capture = coordinator.captureInstallInputs.bind(coordinator);
      coordinator.captureInstallInputs = async (...args) => {
        capturing = true;
        try { return await capture(...args); }
        finally { capturing = false; }
      };
      failSiblingRead(t, siblingPath, () => capturing);
    } });
    await f.finish();
    const failure = f.posted.findLast(event => event.status === (remediation ? 'remediation-error' : 'upgrade-error'));
    assert.deepEqual(failure?.error, {
      code: 'INSTALL_INPUTS_UNREADABLE',
      message: 'Packageawy could not read the project files needed to update dependencies. The update did not start.',
    });
    assert.deepEqual(f.commands, []);
    assert.equal(await readFile(f.manifestPath, 'utf8'), memberManifest('^1.0.0'));
    assert.equal(await readFile(f.lockfilePath, 'utf8'), f.beforeLock);
    assert.equal(f.coordinator.reservation.held, undefined);
    assert.equal(f.coordinator.reservation.locks.holderOf(canonicalProjectRoot(f.root)), undefined);
    await assert.rejects(readFile(path.join(f.root, '.packageawy-recovery/journal.json')), { code: 'ENOENT' });
  });
}

test('a fingerprint read error after the final project read keeps the backup without Undo', async t => {
  const f = await heldUpgrade(t, { hold: 'refresh' });
  failSiblingRead(t, f.siblingPath);
  const result = await f.finish();
  assert.equal(result?.application, 'unconfirmed');
  assert.equal(result.rollbackMessage, message);
  assert.equal(result.undoId, undefined);
  assert.equal(await readFile(f.lockfilePath, 'utf8'), f.styledLock);
  assert.equal(f.coordinator.reservation.held.journal.data.outcome, 'rollback-incomplete');
});

test('stopping the held process still restores the dependency files when the inputs match', async t => {
  const f = await heldUpgrade(t);
  const result = await f.finish(130);
  assert.equal(result?.application, 'rolled-back', JSON.stringify(f.posted.slice(-8)));
  assert.equal(result.undoId, undefined);
  assert.deepEqual(f.commands, ['install']);
  assert.equal(await readFile(f.manifestPath, 'utf8'), memberManifest('^1.0.0'));
  assert.equal(await readFile(f.lockfilePath, 'utf8'), f.beforeLock);
  assert.equal(f.prompts.length, 1);
});

test('stopping the held process leaves the files alone if a workspace sibling changed', async t => {
  const f = await heldUpgrade(t);
  await writeFile(f.siblingPath, siblingManifest('7.0.0'));
  const result = await f.finish(130);
  assert.equal(result?.application, 'unconfirmed');
  assert.equal(result.rollbackMessage, message);
  assert.equal(result.undoId, undefined);
  assert.deepEqual(f.commands, ['install']);
  assert.deepEqual(f.prompts, []);
  assert.equal(await readFile(f.manifestPath, 'utf8'), memberManifest('1.0.1'));
  assert.equal(await readFile(f.lockfilePath, 'utf8'), f.exactLock);
});

test('a held transitive fix keeps the changed workspace and requires recovery', async t => {
  const f = await heldUpgrade(t, { remediation: true });
  await writeFile(f.siblingPath, siblingManifest('7.0.0'));
  const result = await f.finish();
  assert.equal(result?.outcome, 'recovery-required', JSON.stringify(f.posted.slice(-8)));
  assert.equal(result.message, message);
  assert.equal(result.undoId, undefined);
  assert.deepEqual(f.prompts, []);
  assert.equal(await readFile(f.manifestPath, 'utf8'), memberManifest('^1.0.0'));
  assert.equal(await readFile(f.lockfilePath, 'utf8'), f.exactLock);
  assert.equal(f.coordinator.reservation.held.journal.data.outcome, 'rollback-incomplete');
});

test('reopening a changed upgrade loads the recovery backup without an Undo upgrade action', async t => {
  const f = await heldUpgrade(t);
  await writeFile(f.siblingPath, siblingManifest('7.0.0'));
  const result = await f.finish();
  const target = f.coordinator.reservation.held.journal.storage.target;
  f.close();
  const read = await inspectRecovery(target);
  assert.equal(read.view.state, 'incomplete');
  assert.equal(read.view.files.length, 2);
  const view = appHarness(t);
  const reopened = makeCoordinator({ root: f.root, manifestPath: f.manifestPath, lockfilePath: f.lockfilePath }, {
    mutationRoot: () => f.root, mutationLocks: new ProjectMutationLocks(),
  });
  t.after(() => reopened.coordinator.disposeWhenIdle());
  const recovery = reopened.coordinator.recovery;
  reopened.coordinator.options.platform.workspaceFolders = () => [{ id: 'project', name: 'workspace', path: f.root }];
  const post = reopened.coordinator.options.sink.postMessage;
  reopened.coordinator.options.sink.postMessage = event => { post(event); view.event(event); };
  view.event(f.posted.findLast(event => event.status === 'ready' && 'data' in event));
  await recovery.inspect();
  assert.equal(reopened.messages.findLast(event => event.status === 'recovery')?.recovery.state, 'incomplete');
  assert.equal(view.elements().some(element => element.props['data-undo-location'] === 'dashboard'), false);
  assert.equal(result.undoId, undefined);
  assert.equal(reopened.coordinator.cleanupBackups.size, 0);
});
