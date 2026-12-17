import assert from 'node:assert/strict';
import io, { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { OBSERVATION_ACTION_WAIT_MS } from '../out/host/dashboardObservation.js';
import { readInstallWorkspaceFingerprint, readPnpmWorkspaceLayout } from '../out/host/pnpmWorkspaceLayout.js';
import { collectProjectCompatibilityEvidence } from '../out/host/projectCompatibility/projectEvidenceCollector.js';
import { canonicalProjectRoot, ProjectMutationLocks } from '../out/host/projectMutationLock.js';
import { inspectRecovery } from '../out/host/recovery/inspection.js';
import { RecoveryJournal } from '../out/host/recovery/journal.js';
import { choices } from './helpers/recovery.mjs';
import { appHarness } from './helpers/app-harness.mjs';
import { deferred, panel } from './helpers/dashboard-startup.mjs';
import { makeCoordinator } from './helpers/removal-project.mjs';
import { withoutFsync } from './helpers/without-fsync.mjs';

withoutFsync();

const reconciliationMessage = (changed, manager = 'pnpm') =>
  `${changed} The lockfile may no longer match your dependency files. The backup was kept. Review the current files, then run ${manager} install from the workspace root.`;
const savedManifest = 'a/package.json still contains the staged change. Select Start recovery on the dashboard to review the saved manifest. The backup was kept.';
const savedFiles = 'Select Start recovery on the dashboard to review the saved dependency files. The backup was kept.';
const eligibility = { packageName: 'clean-pkg', currentVersion: '1.0.0', targetVersion: '1.0.1', classification: 'prod' };
const memberManifest = range => JSON.stringify({ name: 'a', dependencies: { 'clean-pkg': range }, scripts: { test: 'node test.js', build: 'node build.js' } });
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
  siblingFormat = 'json', configureCoordinator, writeInstallLock = true, start = true,
} = {}) {
  const held = deferred(), release = deferred();
  let headChanged;
  const logs = [];
  const s = await panel(t, { projects: ['a', 'b'], early: false, configurePlatform(platform) {
    platform.log = line => logs.push(line);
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
    await mkdir(path.join(s.root, '.git/refs/heads'), { recursive: true });
    await writeFile(path.join(s.root, '.git/refs/heads/main'), 'a'.repeat(40));
    await writeFile(headPath, useGit === 'branch' ? 'ref: refs/heads/main\n' : 'a'.repeat(40));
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
  if (start) controller.validateBulkUpgradeRequest = () => ({ ok: true, upgrades: [eligibility] });
  const script = typeof verify === 'string' ? verify : 'test';
  coordinator.analysis = { id: 'upgrade', requests: [{ package: 'clean-pkg', target: '1.0.1' }],
    eligibility, snapshot, proposal: { changes: [eligibility] }, workspaceLayoutFingerprint: layout?.fingerprint ?? null,
    compatibilityStatus: 'compatible', smartPlanProposal: null, security: null, ignoreScripts: true,
    verificationScripts: verify ? [{ id: `package-script:${script}`, scriptName: script }] : [], suggestedScriptNames: [],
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
    const command = request.args.includes(script) ? 'verify' : request.args.includes('--lockfile-only') || request.args.includes('--package-lock-only') ? 'restyle' : 'install';
    commands.push(command);
    let exitCode = 0;
    if (command === hold) {
      held.resolve();
      exitCode = await release.promise;
    }
    if (command === 'install') {
      await mkdir(path.join(s.root, 'node_modules/clean-pkg'), { recursive: true });
      await writeFile(path.join(s.root, 'node_modules/clean-pkg/package.json'), '{"version":"1.0.1"}');
      if (writeInstallLock) await writeFile(lockfilePath, exactLock);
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
  const running = start ? s.current.handle(remediation ? { type: 'confirm-remediation', analysisId: 'fix' } : { type: 'confirm-upgrade', analysisId: 'upgrade' }) : Promise.resolve();
  t.after(async () => { release.resolve(1); await running; });
  if (start && hold !== 'none') await Promise.race([held.promise, running.then(() => assert.fail(JSON.stringify(s.posted.slice(-8))))]);
  return { ...s, controller, coordinator, running, commands, prompts, logs, manifestPath, siblingPath, workspacePath, lockfilePath,
    beforeLock, exactLock, styledLock, headPath, headChanged,
    async finish(exitCode = 0) {
      release.resolve(exitCode);
      await running;
      return s.posted.findLast(event => event.status === (remediation ? 'remediation-apply-result' : 'upgrade-result'))?.result;
    } };
}

function interceptJournalSwap(t, intercept) {
  const adapter = RecoveryJournal.prototype.adapter;
  t.mock.method(RecoveryJournal.prototype, 'adapter', function () {
    const files = adapter.call(this);
    return { ...files, compareAndSwap: (file, expected, replacement) => intercept(file, replacement,
      () => files.compareAndSwap(file, expected, replacement)) };
  });
}

for (const [name, changed, change, setup] of [
  ['pnpm sibling manifest', 'b/package.json', f => writeFile(f.siblingPath, siblingManifest('7.0.0')), {}],
  ['npm sibling manifest', 'b/package.json', f => writeFile(f.siblingPath, siblingManifest('7.0.0')), { manager: 'npm' }],
  ['sibling package.yaml', 'b/package.yaml', f => writeFile(f.siblingPath, 'name: b\ndependencies:\n  is-number: 7.0.0\n'), { siblingFormat: 'yaml' }],
  ['sibling package.json5', 'b/package.json5', f => writeFile(f.siblingPath, "{name: 'b', dependencies: {'is-number': '7.0.0'}}"), { siblingFormat: 'json5' }],
  ['root pnpmfile', '.pnpmfile.cjs', f => writeFile(path.join(f.root, '.pnpmfile.cjs'), 'module.exports = {};'), {}],
  ['member pnpmfile', 'a/.pnpmfile.mjs', f => writeFile(path.join(f.root, 'a/.pnpmfile.mjs'), 'export default {};'), {}],
  ['workspace configuration', 'pnpm-workspace.yaml', f => writeFile(f.workspacePath, `${workspaceYaml}# changed\n`), {}],
  ['selected manifest', 'a/package.json', f => writeFile(f.manifestPath, `${memberManifest('1.0.1')}\n`), {}],
  ['branch ref', 'The Git branch', f => writeFile(f.headPath, 'ref: refs/heads/other\n'), { useGit: 'branch' }],
  ['HEAD before the watcher delivers the event', 'The Git commit', f => writeFile(f.headPath, 'b'.repeat(40)), { useGit: true }],
  ['detached HEAD at the same commit', 'The Git checkout', f => writeFile(f.headPath, 'a'.repeat(40)), { useGit: 'branch' }],
  ['reattached HEAD at the same commit', 'The Git checkout', f => writeFile(f.headPath, 'ref: refs/heads/main\n'), { useGit: true }],
  ['HEAD that changed back', 'Project files', async f => {
    await writeFile(f.headPath, 'b'.repeat(40));
    f.headChanged(true);
    await writeFile(f.headPath, 'a'.repeat(40));
    f.headChanged(true);
  }, { useGit: true }],
  ['sibling manifest during range restyling', 'b/package.json', f => writeFile(f.siblingPath, siblingManifest('7.0.0')), { hold: 'restyle' }],
  ['workspace configuration during verification', 'pnpm-workspace.yaml', f => writeFile(f.workspacePath, `${workspaceYaml}# changed\n`), { hold: 'verify', verify: true }],
  ['sibling manifest during the final project read', 'b/package.json', f => writeFile(f.siblingPath, siblingManifest('7.0.0')), { hold: 'refresh' }],
]) test(`upgrade retains the backup when a held command sees a changed ${name}`, async t => {
  const f = await heldUpgrade(t, setup);
  await change(f);
  const manifest = await readFile(f.manifestPath);
  const result = await f.finish();
  assert.equal(result?.application, 'unconfirmed', JSON.stringify(f.posted.slice(-8)));
  assert.equal(result.rollbackMessage, reconciliationMessage(`${changed} changed during the install.`, setup.manager));
  assert.equal(result.undoId, undefined);
  assert.deepEqual(f.prompts, []);
  assert.deepEqual(f.commands, setup.hold === 'verify' ? ['install', 'restyle', 'verify'] : setup.hold === undefined ? ['install'] : ['install', 'restyle']);
  assert.deepEqual(await readFile(f.manifestPath), manifest);
  assert.equal(await readFile(f.lockfilePath, 'utf8'), setup.hold === undefined ? f.exactLock : f.styledLock);
  assert.equal(f.coordinator.reservation.held.journal.data.outcome, 'rollback-incomplete');
});

for (const sourceChanged of [false, true]) test(`confirm during structural refresh with ${sourceChanged ? 'edited' : 'identical'} inputs`, async t => {
  const f = await heldUpgrade(t, { manager: 'npm', hold: 'none', start: false, verify: 'build' });
  const stored = f.coordinator.analysis;
  const generation = f.controller.beginRevalidation();
  assert.ok(f.controller.updateProjectSnapshot({ ...f.controller.upgradeSource, root: f.controller.root }, generation).structurallyCurrent);
  const entered = deferred(), release = deferred();
  const get = f.current.httpClient.get;
  f.current.httpClient.get = async (...args) => {
    entered.resolve();
    await release.promise;
    return get(...args);
  };
  const refreshing = f.controller.refreshInBackground(f.current.sink);
  t.after(async () => { release.resolve(); await refreshing; });
  await Promise.race([entered.promise, refreshing.then(() => assert.fail('The refresh must wait for the registry'))]);
  const confirm = id => f.current.handleRequest({ type: 'confirm-upgrade', analysisId: stored.id,
    request: { id, epoch: f.current.requests.epoch } });
  if (sourceChanged) await writeFile(f.manifestPath, memberManifest('^2.0.0'));
  const requestId = sourceChanged ? 'edited-while-refreshing' : 'identical-while-refreshing';
  await confirm(requestId);
  const reply = f.posted.find(event => event.delivery?.context?.id === requestId);
  assert.deepEqual(f.commands, []);
  assert.equal(await readFile(f.lockfilePath, 'utf8'), f.beforeLock);
  assert.equal(f.coordinator.reservation.held, undefined);
  if (sourceChanged) {
    assert.equal(reply?.status, 'upgrade-error');
    assert.equal(reply?.error.code, 'STALE_SOURCE');
    assert.equal(f.coordinator.analysis, undefined);
    assert.ok(f.logs.some(line => line.includes('reply-sent reason=upgrade-error code=STALE_SOURCE rejection=source')));
    return;
  }

  assert.equal(reply?.status, 'upgrade-confirm-retry');
  assert.equal(reply.error.code, 'PROJECT_REFRESHING');
  assert.equal(reply.error.message, 'Project data is refreshing. Try again when it finishes.');
  assert.equal(f.coordinator.analysis, stored);
  assert.ok(f.logs.some(line => line.includes('reply-sent reason=upgrade-confirm-retry code=PROJECT_REFRESHING rejection=eligibility')));
  assert.equal(await readFile(f.manifestPath, 'utf8'), memberManifest('^1.0.0'));
  release.resolve();
  await refreshing;
  assert.equal(f.coordinator.analysis, stored);
  await confirm('after-refresh');
  assert.deepEqual(f.commands, ['install', 'restyle', 'verify']);
  const result = f.posted.findLast(event => event.status === 'upgrade-result')?.result;
  assert.equal(result?.application, 'applied');
  assert.equal(result?.verification, 'passed');
  assert.equal(result.checks.find(check => check.kind === 'script' && check.status === 'passed')?.scriptName, 'build');
});

test('the conflict lists three paths and counts added and removed files', async t => {
  const f = await heldUpgrade(t);
  await writeFile(f.manifestPath, `${memberManifest('1.0.1')}\n`);
  await rm(f.siblingPath);
  for (const dir of ['c', 'd', 'e']) {
    await mkdir(path.join(f.root, dir));
    await writeFile(path.join(f.root, dir, 'package.json'), JSON.stringify({ name: dir }));
  }
  const result = await f.finish();
  assert.equal(result?.application, 'unconfirmed');
  assert.equal(result.rollbackMessage, reconciliationMessage('a/package.json, b/package.json, c/package.json and 2 more files changed during the install.'));
  assert.equal(result.undoId, undefined);
});

test('confirmation keeps the review when a replacement observation outlasts the wait', async t => {
  const f = await heldUpgrade(t, { manager: 'npm', hold: 'none', start: false });
  const stored = f.coordinator.analysis;
  const observation = f.current.observation;
  observation.setRefreshPending(true);
  t.after(() => observation.setRefreshPending(false));
  const requestId = 'observation-wait-expired';
  const confirm = f.current.handleRequest({ type: 'confirm-upgrade', analysisId: stored.id,
    request: { id: requestId, epoch: f.current.requests.epoch } });
  observation.cancel();
  observation.clock.advance(OBSERVATION_ACTION_WAIT_MS);
  await confirm;
  const reply = f.posted.find(event => event.delivery?.context?.id === requestId);
  assert.equal(reply?.status, 'upgrade-confirm-retry');
  assert.equal(reply.rejectionStage, 'observation');
  assert.equal(f.coordinator.analysis, stored);
  assert.deepEqual(f.commands, []);
});

for (const type of ['confirm-upgrade', 'use-smart-plan']) {
  for (const changed of [false, true]) test(`${type} rechecks ${changed ? 'edited' : 'identical'} inputs after a replacement observation`, async t => {
    const f = await heldUpgrade(t, { manager: 'npm', hold: 'none', start: false });
    const stored = f.coordinator.analysis;
    if (type === 'use-smart-plan') stored.smartPlanProposal = stored.proposal;
    const observation = f.current.observation;
    const revision = observation.revision;
    observation.setRefreshPending(true);
    t.after(() => observation.setRefreshPending(false));
    const requestId = `${type}-after-${changed ? 'edited' : 'identical'}-replacement`;
    const confirmed = f.current.handleRequest({ type, analysisId: stored.id,
      request: { id: requestId, epoch: f.current.requests.epoch } });
    await writeFile(f.manifestPath, memberManifest(changed ? '^2.0.0' : '^1.0.0'));
    const reloaded = f.current.reloadAndScan();
    assert.ok(observation.revision > revision);
    observation.setRefreshPending(false);
    await Promise.all([reloaded, confirmed]);
    const reply = f.posted.findLast(event => event.delivery?.context?.id === requestId);
    if (changed) {
      assert.equal(reply?.status, 'upgrade-error');
      assert.equal(reply.error.code, 'STALE_SOURCE');
      assert.equal(f.coordinator.analysis, undefined);
      assert.deepEqual(f.commands, []);
    } else {
      assert.equal(reply?.status, 'upgrade-result', JSON.stringify(reply));
      assert.equal(reply.result.application, 'applied');
    }
  });
}

test('a lockfile edit during compatibility evidence collection invalidates a refreshing confirmation', async t => {
  const f = await heldUpgrade(t, { manager: 'npm', hold: 'none', start: false });
  const stored = f.coordinator.analysis;
  const selected = f.current.selectedProject;
  const evidence = await collectProjectCompatibilityEvidence({
    platform: f.platform, folder: selected.folder, dir: selected.dir,
    manifestText: stored.snapshot.manifestText, packageName: stored.eligibility.packageName,
  });
  stored.projectCompatibilityEvidenceFingerprint = evidence.evidenceFingerprint;
  const entered = deferred(), release = deferred();
  const findFiles = f.platform.findFiles;
  f.platform.findFiles = async search => {
    entered.resolve();
    await release.promise;
    return findFiles(search);
  };
  f.controller.validateBulkUpgradeRequest = () => ({ ok: false, reason: 'change-rejected', changeReason: 'revalidating' });
  const requestId = 'confirm-during-evidence';
  const confirming = f.current.handleRequest({ type: 'confirm-upgrade', analysisId: stored.id,
    request: { id: requestId, epoch: f.current.requests.epoch } });
  t.after(async () => { release.resolve(); await confirming; });
  await Promise.race([entered.promise, confirming.then(() => assert.fail('Confirmation must wait for evidence'))]);
  await writeFile(f.lockfilePath, f.styledLock);
  f.current.onWatchedFileEvent('lockfile');
  release.resolve();
  await confirming;
  const reply = f.posted.findLast(event => event.delivery?.context?.id === requestId);
  assert.equal(reply?.status, 'upgrade-error');
  assert.equal(reply.error.code, 'STALE_SOURCE');
  assert.equal(reply.rejectionStage, 'source');
  assert.equal(f.coordinator.analysis, undefined);
  assert.deepEqual(f.commands, []);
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
    assert.deepEqual(await fingerprint(), before);
    await writeFile(path.join(root, 'tools/b/package.json'), siblingManifest('7.0.0'));
    const afterB = await fingerprint();
    assert.notEqual(afterB.digest, before.digest);
    assert.deepEqual([...afterB.files.keys()].sort(), [...before.files.keys()].sort());
    assert.notEqual(afterB.files.get('tools/b/package.json'), before.files.get('tools/b/package.json'));
    await writeFile(path.join(root, 'packages/a/package.json'), memberManifest('^1.0.1'));
    assert.notEqual((await fingerprint()).digest, afterB.digest);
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
    assert.notEqual((await fingerprint()).digest, before.digest);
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
  assert.equal(result.rollbackMessage, `The install failed. b/package.json changed during the install. ${savedManifest}`);
  assert.equal(result.undoId, undefined);
  assert.deepEqual(f.prompts, []);
  assert.equal(await readFile(f.manifestPath, 'utf8'), memberManifest('1.0.1'));
  assert.equal(await readFile(f.lockfilePath, 'utf8'), f.exactLock);
  assert.equal(f.coordinator.reservation.held.journal.data.outcome, 'rollback-incomplete');
});

test('a branch switch at the lockfile root stops rollback when the member has its own HEAD', async t => {
  const f = await heldUpgrade(t, { useGit: 'nested', writeInstallLock: false });
  await writeFile(f.headPath, 'ref: refs/heads/other\n');
  const branchLock = f.beforeLock.replaceAll('6.0.0', '7.0.0');
  await writeFile(f.lockfilePath, branchLock);
  const result = await f.finish(130);
  assert.equal(result?.application, 'unconfirmed');
  assert.equal(result.rollbackMessage, `The install stopped. The Git branch changed during the install. ${savedManifest}`);
  assert.equal(result.undoId, undefined);
  assert.equal(await readFile(f.lockfilePath, 'utf8'), branchLock);
  assert.equal(f.coordinator.reservation.held.journal.data.outcome, 'rollback-incomplete');

  const recovery = f.posted.findLast(event => event.status === 'recovery')?.recovery;
  assert.equal(recovery?.state, 'incomplete');
  assert.equal(recovery?.operation, 'upgrade');
  await f.current.handle({ type: 'start-recovery', stopped: true, claim: recovery.claim });
  const opened = f.posted.findLast(event => event.status === 'recovery')?.recovery;
  assert.equal(opened?.canApply, true);
  assert.equal(opened.undoOperation, undefined);
  const manifest = opened.files.find(file => file.path === 'a/package.json');
  assert.ok(manifest);
  assert.match(manifest.backupPreview, /\^1\.0\.0/);
  assert.match(manifest.currentPreview, /"1\.0\.1"/);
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
  assert.equal(result.rollbackMessage, reconciliationMessage('Project files changed during the install.'));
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
  assert.equal(result.rollbackMessage, `The install stopped. b/package.json changed during the install. ${savedManifest}`);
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
  assert.equal(result.reason, 'install-inputs-changed');
  assert.equal(result.message, reconciliationMessage('b/package.json changed during the install.'));
  assert.equal(result.undoId, undefined);
  assert.deepEqual(f.prompts, []);
  assert.equal(await readFile(f.manifestPath, 'utf8'), memberManifest('^1.0.0'));
  assert.equal(await readFile(f.lockfilePath, 'utf8'), f.exactLock);
  assert.equal(f.coordinator.reservation.held.journal.data.outcome, 'rollback-incomplete');
});

test('a concurrent edit replaces the staged manifest before a failed install', async t => {
  const f = await heldUpgrade(t);
  const edited = memberManifest('2.0.0');
  await writeFile(f.manifestPath, edited);
  const result = await f.finish(1);
  assert.equal(result?.application, 'unconfirmed');
  assert.equal(result.rollbackMessage, `The install failed. a/package.json changed during the install. ${savedFiles}`);
  assert.equal(result.undoId, undefined);
  assert.equal(await readFile(f.manifestPath, 'utf8'), edited);
  assert.equal(await readFile(f.lockfilePath, 'utf8'), f.exactLock);
});

test('a restyle swap conflict reports a branch switch that also changed the manifest', async t => {
  const f = await heldUpgrade(t, { useGit: 'branch', hold: 'none', start: false });
  f.controller.validateBulkUpgradeRequest = () => ({ ok: true, upgrades: [eligibility] });
  const edited = memberManifest('^2.0.0');
  interceptJournalSwap(t, async (file, replacement, swap) => {
    if (file === f.manifestPath && replacement.exists && Buffer.from(replacement.contents).toString() === memberManifest('^1.0.1')) {
      await writeFile(f.headPath, 'ref: refs/heads/other\n');
      await writeFile(f.manifestPath, edited);
    }
    return swap();
  });
  await f.current.handle({ type: 'confirm-upgrade', analysisId: 'upgrade' });
  const result = f.posted.findLast(event => event.status === 'upgrade-result')?.result;
  assert.equal(result?.application, 'unconfirmed');
  assert.equal(result.rollbackMessage, `The install failed. The Git branch changed during the install. ${savedFiles}`);
  assert.deepEqual(f.commands, ['install']);
  assert.equal(await readFile(f.manifestPath, 'utf8'), edited);
  assert.equal(await readFile(f.lockfilePath, 'utf8'), f.exactLock);
});

test('a failed range pass keeps the styled manifest and both install writes for recovery', async t => {
  const f = await heldUpgrade(t, { hold: 'restyle' });
  await writeFile(f.siblingPath, siblingManifest('7.0.0'));
  const result = await f.finish(1);
  assert.equal(result?.application, 'unconfirmed');
  assert.equal(result.rollbackMessage, `The install failed. b/package.json changed during the install. ${savedManifest}`);
  assert.deepEqual(f.commands, ['install', 'restyle']);
  assert.equal(result.undoId, undefined);
  assert.equal(await readFile(f.manifestPath, 'utf8'), memberManifest('^1.0.1'));
  assert.equal(await readFile(f.lockfilePath, 'utf8'), f.styledLock);
});

test('a failed transitive fix keeps its saved files and preserves the manifest', async t => {
  const f = await heldUpgrade(t, { remediation: true });
  await writeFile(f.siblingPath, siblingManifest('7.0.0'));
  const result = await f.finish(1);
  assert.equal(result?.outcome, 'recovery-required');
  assert.equal(result.message, `The install failed. b/package.json changed during the install. ${savedFiles}`);
  assert.equal(result.undoId, undefined);
  assert.equal(await readFile(f.manifestPath, 'utf8'), memberManifest('^1.0.0'));
  assert.equal(await readFile(f.lockfilePath, 'utf8'), f.exactLock);
});

test('a failed frozen install preserves a concurrent lockfile edit and names the file', async t => {
  const f = await heldUpgrade(t, { remediation: true, writeInstallLock: false });
  assert.equal(await readFile(f.lockfilePath, 'utf8'), f.exactLock);
  const edited = `${f.exactLock}\n# Concurrent edit\n`;
  await writeFile(f.lockfilePath, edited);
  const result = await f.finish(1);
  assert.equal(result?.outcome, 'recovery-required');
  assert.equal(result.reason, 'install-inputs-changed');
  assert.equal(result.message, `The install failed. pnpm-lock.yaml changed during the install. ${savedFiles}`);
  assert.equal(result.undoId, undefined);
  assert.equal(await readFile(f.lockfilePath, 'utf8'), edited);
  assert.equal(f.coordinator.reservation.held.journal.data.outcome, 'rollback-incomplete');
});

test('cancelling a staged fix before dispatch reports that the install did not start', async t => {
  const f = await heldUpgrade(t, { remediation: true, useGit: true, start: false });
  interceptJournalSwap(t, async (file, _replacement, swap) => {
    const result = await swap();
    if (file === f.lockfilePath && result === 'restored') {
      await writeFile(f.headPath, 'b'.repeat(40));
      await f.current.handle({ type: 'cancel-remediation', analysisId: 'fix' });
    }
    return result;
  });
  await f.current.handle({ type: 'confirm-remediation', analysisId: 'fix' });
  const result = f.posted.findLast(event => event.status === 'remediation-apply-result')?.result;
  assert.equal(result?.outcome, 'recovery-required');
  assert.equal(result.reason, 'install-inputs-changed');
  assert.equal(result.message, `The install did not start. The Git commit changed before the install. ${savedFiles}`);
  assert.deepEqual(f.commands, []);
  assert.equal(await readFile(f.lockfilePath, 'utf8'), f.exactLock);
});

test('recovery after manual repair waits for file choices and preserves the backup', async t => {
  const f = await heldUpgrade(t);
  await writeFile(f.siblingPath, siblingManifest('7.0.0'));
  const result = await f.finish();
  const target = f.coordinator.reservation.held.journal.storage.target;
  f.close();
  await writeFile(f.manifestPath, memberManifest('^1.0.0'));
  await writeFile(f.siblingPath, siblingManifest('6.0.0'));
  await writeFile(f.lockfilePath, f.beforeLock);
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
  const banner = view.elements().find(element => element.props.value?.blocked === true && element.props.value?.openRecovery)?.props.value;
  assert.match(banner?.message, /^Select Start recovery to review the saved files\. If you already repaired the project, choose Keep current for each file and select Apply file choices\./);
  assert.doesNotMatch(banner.message, /reinstall|pnpm install/i);
  assert.equal(view.elements().some(element => element.props['data-undo-location'] === 'dashboard'), false);
  assert.equal(result.undoId, undefined);
  assert.equal(reopened.coordinator.cleanupBackups.size, 0);
  await recovery.start(true, read.view.claim);
  const opened = reopened.messages.findLast(event => event.status === 'recovery')?.recovery;
  assert.equal(opened.canApply, true);
  await recovery.apply(choices(opened));
  const completed = reopened.messages.findLast(event => event.status === 'recovery')?.recovery;
  assert.equal(completed.state, 'completed');
  assert.equal(completed.files.length, read.view.files.length);
  assert.deepEqual(completed.files.map(file => [file.current, file.backup]), read.view.files.map(file => [file.current, file.backup]));
  assert.ok(completed.files.every(file => file.progress === 'keep'));
  assert.deepEqual(reopened.prompts, []);
  assert.deepEqual(reopened.commands, []);
  assert.equal((await inspectRecovery(target)).view.state, 'completed');
});
