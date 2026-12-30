import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import io, { appendFile, mkdir, mkdtemp, readFile, rm, stat, symlink, truncate, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { OBSERVATION_ACTION_WAIT_MS } from '../out/host/dashboardObservation.js';
import { readInstallWorkspaceFingerprint, readPnpmWorkspaceLayout } from '../out/host/pnpmWorkspaceLayout.js';
import { JsonRpcConnection } from '../out/host/platform/rpc/jsonRpc.js';
import { RpcPlatform } from '../out/host/platform/rpc/rpcPlatform.js';
import { collectProjectCompatibilityEvidence } from '../out/host/projectCompatibility/projectEvidenceCollector.js';
import { canonicalProjectRoot, ProjectMutationLocks } from '../out/host/projectMutationLock.js';
import { inspectRecovery } from '../out/host/recovery/inspection.js';
import { RecoveryJournal } from '../out/host/recovery/journal.js';
import { choices } from './helpers/recovery.mjs';
import { appHarness } from './helpers/app-harness.mjs';
import { deferred, panel, until } from './helpers/dashboard-startup.mjs';
import { makeCoordinator } from './helpers/removal-project.mjs';
import { init } from './helpers/rpc-client.mjs';
import { withoutFsync } from './helpers/without-fsync.mjs';

withoutFsync();

const reconciliationMessage = (changed, manager = 'pnpm') =>
  `${changed} The lockfile may no longer match your dependency files. The backup was kept. Review the current files, then run ${manager} install from the workspace root.`;
const savedManifest = 'a/package.json still contains the staged change. Select Start recovery on the dashboard to review the saved manifest. The backup was kept.';
const savedFiles = 'Select Start recovery on the dashboard to review the saved dependency files. The backup was kept.';
const eligibility = { packageName: 'clean-pkg', currentVersion: '1.0.0', targetVersion: '1.0.1', classification: 'prod' };
const memberManifest = range => JSON.stringify({ name: 'a', dependencies: { 'clean-pkg': range }, scripts: { test: 'node test.js', build: 'node build.js' } });
const siblingManifest = version => JSON.stringify({ name: 'b', dependencies: { 'is-number': version } });
const oversizedSibling = `${siblingManifest('7.0.0')}${' '.repeat(1024 * 1024)}`;
const workspaceYaml = 'packages:\n  - "*"\n';

function lockfile(manager, specifier, version, { a, b, workspaces }) {
  if (manager === 'pnpm') {
    return JSON.stringify({ lockfileVersion: '9.0', importers: {
      '.': {}, [a]: { dependencies: { 'clean-pkg': { specifier, version } } },
      [b]: { dependencies: { 'is-number': { specifier: '6.0.0', version: '6.0.0' } } },
    }, packages: { [`clean-pkg@${version}`]: {}, 'is-number@6.0.0': {} },
    snapshots: { [`clean-pkg@${version}`]: {}, 'is-number@6.0.0': {} } });
  }
  const upgraded = JSON.parse(memberManifest(specifier));
  return JSON.stringify({ lockfileVersion: 3, packages: {
    '': { ...(a === '.' ? upgraded : {}), name: 'workspace', workspaces },
    ...(a === '.' ? {} : { [a]: upgraded, 'node_modules/a': { resolved: a, link: true } }),
    [b]: JSON.parse(siblingManifest('6.0.0')), 'node_modules/b': { resolved: b, link: true },
    'node_modules/clean-pkg': { version }, 'node_modules/is-number': { version: '6.0.0' },
  } });
}

async function heldUpgrade(t, {
  manager = 'pnpm', hold = 'install', verify = false, useGit = false, remediation = false,
  siblingFormat = 'json', siblingText = siblingManifest('6.0.0'), workspaceNpmrc,
  configureCoordinator, writeInstallLock = true, start = true, memberParent = '', prepareWorkspace,
  rootWorkspacePattern, onInstall,
} = {}) {
  const a = rootWorkspacePattern === undefined ? path.posix.join(memberParent, 'a') : '.';
  const b = path.posix.join(memberParent, 'b');
  const workspaces = [rootWorkspacePattern ?? path.posix.join(memberParent, '*')];
  const workspace = { a, b, workspaces };
  const held = deferred(), release = deferred();
  let headChanged;
  const logs = [];
  const s = await panel(t, { projects: [a, b], target: a, early: false, configurePlatform(platform) {
    platform.log = line => logs.push(line);
    platform.watchGitHead = async (_project, listener) => {
      headChanged = listener;
      return { dispose() {} };
    };
  } });
  const manifestPath = path.join(s.root, a, 'package.json');
  const siblingPath = path.join(s.root, b, `package.${siblingFormat}`);
  const workspacePath = path.join(s.root, 'pnpm-workspace.yaml');
  const lockfilePath = path.join(s.root, manager === 'pnpm' ? 'pnpm-lock.yaml' : 'package-lock.json');
  const beforeLock = lockfile(manager, '^1.0.0', '1.0.0', workspace);
  const exactLock = lockfile(manager, '1.0.1', '1.0.1', workspace);
  const styledLock = lockfile(manager, '^1.0.1', '1.0.1', workspace);
  await writeFile(path.join(s.root, 'package.json'), JSON.stringify({
    ...(a === '.' ? JSON.parse(memberManifest('^1.0.0')) : {}), name: 'workspace', private: true,
    ...(manager === 'npm' ? { workspaces } : { packageManager: 'pnpm@10.0.0' }) }));
  for (const dir of [a, b]) await rm(path.join(s.root, dir, 'package-lock.json'));
  if (a !== '.') await writeFile(manifestPath, memberManifest('^1.0.0'));
  if (siblingFormat !== 'json') await rm(path.join(s.root, b, 'package.json'));
  await writeFile(siblingPath, siblingText);
  await writeFile(lockfilePath, beforeLock);
  if (workspaceNpmrc !== undefined) await writeFile(path.join(s.root, '.npmrc'), workspaceNpmrc);
  if (manager === 'pnpm') await writeFile(workspacePath, `packages:\n  - "${workspaces[0]}"\n`);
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
    await writeFile(path.join(s.root, a, '.git'), `gitdir: ${path.relative(path.join(s.root, a), gitDir)}\n`);
    await writeFile(path.join(gitDir, 'HEAD'), 'c'.repeat(40));
    await writeFile(headPath, 'ref: refs/heads/main\n');
  }

  await prepareWorkspace?.(s.root);
  s.gate.resolve();
  await s.ready();
  const controller = s.current.controller;
  const snapshot = { root: controller.root, ...controller.upgradeSource };
  assert.equal(snapshot.importerId, a);
  assert.equal(snapshot.lockfilePath, lockfilePath);
  const layout = manager === 'pnpm' ? await readPnpmWorkspaceLayout({
    lockfileRoot: s.root, importerId: a, manifestText: snapshot.manifestText,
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
      await onInstall?.(s.root, request);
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
  ['sibling manifest that grows beyond the review limit', 'b/package.json', f => writeFile(f.siblingPath, oversizedSibling), { manager: 'npm' }],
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

for (const [manager, policy] of [
  ['npm', 'legacy-peer-deps'],
  ['npm', 'strict-peer-deps'],
  ['pnpm', 'strict-peer-dependencies'],
]) test(`${manager} stops before range restyling when ${policy} changes`, async t => {
  const defaults = 'legacy-peer-deps=false\nstrict-peer-deps=false\nstrict-peer-dependencies=false\n';
  const f = await heldUpgrade(t, { manager, workspaceNpmrc: defaults });
  const configPath = path.join(f.root, manager === 'pnpm' ? 'a/.npmrc' : '.npmrc');
  await writeFile(configPath, defaults.replace(`${policy}=false`, `${policy}=true # changed`));
  const result = await f.finish();
  assert.equal(result?.application, 'unconfirmed');
  assert.equal(result.rollbackMessage, reconciliationMessage('Peer dependency settings changed during the install.', manager));
  assert.equal(result.undoId, undefined);
  assert.deepEqual(f.commands, ['install']);
  assert.equal(await readFile(f.lockfilePath, 'utf8'), f.exactLock);
  assert.equal(f.coordinator.reservation.held.journal.data.outcome, 'rollback-incomplete');
});

test('npm keeps the upgrade when legacy peer resolution masks a strict peer edit', async t => {
  const f = await heldUpgrade(t, { manager: 'npm', workspaceNpmrc: 'legacy-peer-deps=true\nstrict-peer-deps=false\n' });
  await writeFile(path.join(f.root, '.npmrc'), 'legacy-peer-deps=true\nstrict-peer-deps=true\n');
  const result = await f.finish();
  assert.equal(result?.application, 'applied');
  assert.ok(result.undoId);
  assert.deepEqual(f.commands, ['install', 'restyle']);
});

for (const name of ['b', 'c']) test(`an oversized sibling does not hide an edit to ${name}/package.json`, async t => {
  const siblingText = `${siblingManifest('6.0.0')}${' '.repeat(17 * 1024 * 1024)}`;
  const f = await heldUpgrade(t, { siblingText, async prepareWorkspace(root) {
    await mkdir(path.join(root, 'c'));
    await writeFile(path.join(root, 'c/package.json'), '{"name":"c"}');
  } });
  const relative = `${name}/package.json`;
  const updated = name === 'b' ? `${siblingText.slice(0, -1)}\t` : '{"name":"c","version":"1.0.1"}';
  await writeFile(path.join(f.root, relative), updated);
  const result = await f.finish();
  assert.equal(result?.application, 'unconfirmed');
  assert.equal(result.rollbackMessage, reconciliationMessage(`${relative} changed during the install.`));
  assert.equal(result.undoId, undefined);
  assert.deepEqual(f.commands, ['install']);
});

for (const name of ['workspace', '1234']) test(`pnpm install fingerprint follows case variants in a root named ${name}`, async t => {
  const parent = await mkdtemp(path.join(tmpdir(), 'packageawy-workspace-'));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const root = path.join(parent, name);
  await mkdir(path.join(root, 'packages/app'), { recursive: true });
  await writeFile(path.join(root, 'pnpm-workspace.yaml'), 'packages: ["PACKAGES/*"]\n');
  const relative = 'packages/app/package.json';
  await writeFile(path.join(root, relative), siblingManifest('6.0.0'));
  const fingerprint = () => readInstallWorkspaceFingerprint(
    { root, packageManager: 'pnpm', workspaceMember: false, importerId: '.' }, '{}'
  );
  const before = await fingerprint();
  assert.ok(before.files.has(relative));
  await writeFile(path.join(root, relative), siblingManifest('7.0.0'));
  assert.notEqual((await fingerprint()).digest, before.digest);
});

for (const { parent, alias, patterns, caseSensitive } of [
  { parent: 'PACKAGES', alias: 'packages', patterns: ['PACKAGES/*'], caseSensitive: true },
  { parent: 'packages', alias: 'alias', patterns: ['alias/*', 'packages/*'], caseSensitive: false },
]) test(`pnpm detects edits in ${parent}/app with a directory link named ${alias}`, async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'packageawy-workspace-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const member = path.join(root, parent, 'app');
  await mkdir(member, { recursive: true });
  const link = path.join(root, alias);
  if (caseSensitive && await stat(link).then(() => true, error => {
    if (error.code !== 'ENOENT') throw error;
    return false;
  })) return t.skip('This volume is case-insensitive');
  await symlink(member, link, 'junction');
  await writeFile(path.join(root, 'pnpm-workspace.yaml'), JSON.stringify({ packages: patterns }));
  const relative = `${parent}/app/package.json`;
  const manifestPath = path.join(root, relative);
  await writeFile(manifestPath, siblingManifest('6.0.0'));
  const fingerprint = () => readInstallWorkspaceFingerprint(
    { root, packageManager: 'pnpm', workspaceMember: false, importerId: '.' }, '{}'
  );
  const before = await fingerprint();
  assert.ok(before.files.has(relative));
  await writeFile(manifestPath, siblingManifest('7.0.0'));
  assert.notEqual((await fingerprint()).digest, before.digest);
});

test('npm walks past 5000 directory reads only with supported patterns', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'packageawy-workspace-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const packages = path.join(root, 'packages');
  await mkdir(packages);
  for (let index = 0; index < 4999; index += 100) {
    await Promise.all(Array.from({ length: Math.min(100, 4999 - index) }, (_, offset) =>
      mkdir(path.join(packages, String(index + offset).padStart(4, '0')))
    ));
  }
  const last = 'packages/4997/package.json';
  const later = 'packages/4998/package.json';
  await writeFile(path.join(root, last), '{}');
  await writeFile(path.join(root, later), '{}');
  const fingerprint = pattern => readInstallWorkspaceFingerprint(
    { root, packageManager: 'npm', workspaceMember: false, importerId: '.' }, JSON.stringify({ workspaces: [pattern] })
  );
  const fallback = await fingerprint('packages/[0-9]*');
  assert.ok(fallback.files.has(last));
  assert.ok(!fallback.files.has(later));
  assert.ok((await fingerprint('./packages/*')).files.has(later));
});

test('npm captures both case variants when both directory names exist', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'packageawy-workspace-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, 'PACKAGES'));
  const caseInsensitive = await stat(path.join(root, 'packages')).then(() => true, error => {
    if (error.code !== 'ENOENT') throw error;
    return false;
  });
  if (caseInsensitive) return t.skip('This volume is case-insensitive');
  for (let index = 0; index < 1000; index++) {
    const directory = path.join(root, 'PACKAGES', String(index).padStart(4, '0'));
    await mkdir(directory);
    await writeFile(path.join(directory, 'package.json'), siblingManifest('6.0.0'));
  }
  const lastMember = 'PACKAGES/0999/package.json';
  const fingerprint = () => readInstallWorkspaceFingerprint(
    { root, packageManager: 'npm', workspaceMember: false, importerId: '.' }, '{"workspaces":["PACKAGES/*"]}'
  );
  const before = await fingerprint();
  assert.equal(before.files.size, 1000);
  await mkdir(path.join(root, 'packages/artifact'), { recursive: true });
  await writeFile(path.join(root, 'packages/artifact/package.json'), '{}');
  const after = await fingerprint();
  assert.ok(after.files.has('packages/artifact/package.json'));
  assert.equal(after.files.size, before.files.size + 1);
  assert.equal(after.files.get(lastMember), before.files.get(lastMember));
  await writeFile(path.join(root, lastMember), siblingManifest('7.0.0'));
  assert.notEqual((await fingerprint()).files.get(lastMember), after.files.get(lastMember));
});

test('pnpm captures 10000 existing manifests when root manifest files are absent', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'packageawy-workspace-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const packages = path.join(root, 'packages');
  await mkdir(packages);
  await writeFile(path.join(root, 'pnpm-workspace.yaml'), 'packages: ["packages/*"]\n');
  await writeFile(path.join(root, 'package.json'), '{}');
  for (let index = 0; index < 3333; index += 50) {
    await Promise.all(Array.from({ length: Math.min(50, 3333 - index) }, async (_, offset) => {
      const dir = path.join(packages, String(index + offset).padStart(4, '0'));
      await mkdir(dir);
      await Promise.all(['package.json', 'package.json5', 'package.yaml'].map(name => writeFile(path.join(dir, name), '{}')));
    }));
  }
  for (const name of ['last', 'later']) {
    const dir = path.join(packages, name);
    await mkdir(dir);
    await writeFile(path.join(dir, 'package.json'), '{}');
  }
  const fingerprint = await readInstallWorkspaceFingerprint(
    { root, packageManager: 'pnpm', workspaceMember: false, importerId: '.' }, '{}'
  );
  assert.equal(fingerprint.files.size, 10001);
  assert.ok(fingerprint.files.has('packages/last/package.json'));
  assert.ok(!fingerprint.files.has('packages/later/package.json'));
});

for (const configured of [true, undefined]) test(`pnpm stops before range restyling when ${configured === undefined ? 'default' : 'explicit'} automatic peer installation is disabled`, async t => {
  const f = await heldUpgrade(t, { workspaceNpmrc: configured === undefined ? '' : 'auto-install-peers=true\n' });
  await writeFile(path.join(f.root, 'a/.npmrc'), 'auto-install-peers=false\n');
  const result = await f.finish();
  assert.equal(result?.application, 'unconfirmed');
  assert.equal(result.rollbackMessage, reconciliationMessage('Peer dependency settings changed during the install.'));
  assert.equal(result.undoId, undefined);
  assert.deepEqual(f.commands, ['install']);
  assert.equal(await readFile(f.lockfilePath, 'utf8'), f.exactLock);
});

test('a missing release reply frees the project lock and requests a fresh observation', async t => {
  const f = await heldUpgrade(t, { hold: 'refresh' });
  const input = new PassThrough(), output = new PassThrough();
  const connection = new JsonRpcConnection(input, output), peer = new JsonRpcConnection(output, input);
  const requested = deferred(), cancelled = deferred(), retry = deferred();
  peer.onRequest('files/releaseObservation', (_params, token) => {
    token.onCancellationRequested(cancelled.resolve);
    requested.resolve();
    return new Promise(() => {});
  });
  peer.onNotification('files/retryObservation', retry.resolve);
  connection.listen(); peer.listen();
  const rpc = new RpcPlatform(connection, init());
  t.after(() => { rpc.dispose(); connection.close(); peer.close(); });
  f.current.observation.subscribe(rpc);
  peer.sendNotification('files/observationPending', { pending: true, generation: 7, terminal: true });
  const finishing = f.finish();
  await Promise.race([requested.promise, finishing.then(() => assert.fail('The final read must request release'))]);
  assert.equal(f.current.observation.pending, true);
  assert.equal(f.coordinator.reservation.isMutationBusy, true);
  const result = await finishing;
  await retry.promise;
  assert.equal(result?.install, 'succeeded');
  assert.equal(f.current.observation.pending, true);
  assert.equal(f.controller.isEligible(), false);
  assert.equal(f.coordinator.reservation.held, undefined);
  assert.equal(f.coordinator.reservation.locks.holderOf(canonicalProjectRoot(f.root)), undefined);
  peer.sendNotification('files/observationPending', { pending: true, generation: 8 });
  peer.sendNotification('files/observationPending', { pending: false, generation: 8 });
  await cancelled.promise;
  assert.equal(connection.pending.size, 0);
  await until(() => !f.current.observation.pending && f.controller.isEligible());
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

test('npm upgrade finishes with Undo when prepare rewrites a generated manifest under a workspace member', async t => {
  const generated = 'packages/a/dist/package.json';
  const f = await heldUpgrade(t, {
    manager: 'npm',
    memberParent: 'packages',
    rootWorkspacePattern: './packages/*',
    async prepareWorkspace(root) {
      const manifestPath = path.join(root, 'package.json');
      const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
      manifest.scripts.prepare = 'node prepare.cjs';
      await writeFile(manifestPath, JSON.stringify(manifest));
      await mkdir(path.join(root, 'packages/a/dist'), { recursive: true });
      await writeFile(path.join(root, 'packages/a/package.json'), '{"name":"a"}');
      await writeFile(path.join(root, generated), '{"name":"old-output"}');
      await writeFile(path.join(root, 'prepare.cjs'),
        `require('node:fs').writeFileSync('${generated}', '{"name":"new-output"}')\n`);
    },
    configureCoordinator(coordinator) {
      coordinator.analysis.ignoreScripts = false;
    },
    onInstall(root, request) {
      assert.ok(!request.args.includes('--ignore-scripts'));
      const npm = process.env.npm_execpath;
      execFileSync(process.execPath, npm === undefined ? ['prepare.cjs'] : [npm, 'run', 'prepare'], { cwd: root });
    },
  });
  const result = await f.finish();
  assert.equal(result?.application, 'applied');
  assert.ok(result.undoId);
  assert.deepEqual(f.commands, ['install', 'restyle']);
  assert.equal(await readFile(path.join(f.root, generated), 'utf8'), '{"name":"new-output"}');
  assert.equal(JSON.parse(await readFile(f.manifestPath, 'utf8')).dependencies['clean-pkg'], '^1.0.1');
});

for (const manager of ['pnpm', 'npm']) {
  test(`${manager} upgrade finishes with Undo when a sibling manifest is already oversized`, async t => {
    const siblingText = `${siblingManifest('6.0.0')}${' '.repeat(1024 * 1024)}`;
    const f = await heldUpgrade(t, { manager, siblingText });
    const result = await f.finish();
    assert.equal(result?.application, 'applied');
    assert.ok(result.undoId);
    assert.deepEqual(f.commands, ['install', 'restyle']);
    assert.equal(await readFile(f.siblingPath, 'utf8'), siblingText);
  });

  test(`${manager} upgrade finishes with Undo with 6000 unrelated source directories`, async t => {
    const f = await heldUpgrade(t, { manager, memberParent: 'packages', async prepareWorkspace(root) {
      const source = path.join(root, 'src');
      await mkdir(source);
      for (let index = 0; index < 6000; index += 100) {
        await Promise.all(Array.from({ length: 100 }, (_, offset) => mkdir(path.join(source, String(index + offset)))));
      }
    } });
    const result = await f.finish();
    assert.equal(result?.application, 'applied');
    assert.ok(result.undoId);
    assert.deepEqual(f.commands, ['install', 'restyle']);

    const readdir = io.readdir;
    t.mock.method(io, 'readdir', async (dir, ...args) => {
      assert.notEqual(dir, path.join(f.root, 'src'));
      return readdir(dir, ...args);
    });
    syncBuiltinESMExports();
    t.after(() => {
      io.readdir = readdir;
      syncBuiltinESMExports();
    });
    const fingerprint = await readInstallWorkspaceFingerprint(
      { root: f.root, packageManager: manager, workspaceMember: true, importerId: 'packages/a' }, memberManifest('^1.0.1')
    );
    assert.ok(fingerprint.files.has('packages/b/package.json'));
  });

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
    const workspaces = ['packages/*/', 'tools/b', 'apps/**', 'plugins/**/plugin'];
    await writeFile(path.join(root, 'pnpm-workspace.yaml'), JSON.stringify({ packages: workspaces }));
    for (const dir of ['packages/a', 'tools/b', 'tools/c', 'packages/a/dist', 'apps/a/nested', 'plugins/a/plugin', 'plugins/plugin']) {
      await mkdir(path.join(root, dir), { recursive: true });
      await writeFile(path.join(root, dir, 'package.json'), JSON.stringify({ name: path.basename(dir) }));
    }
    const fingerprint = () => readInstallWorkspaceFingerprint(
      { root, packageManager: manager, workspaceMember: false, importerId: '.' }, JSON.stringify({ workspaces })
    );
    const before = await fingerprint();
    for (const relative of ['apps/a/nested', 'plugins/a/plugin', 'plugins/plugin']) {
      assert.ok(before.files.has(`${relative}/package.json`));
    }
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
    const workspaces = ['packages/*', 'packages/a*'];
    await writeFile(path.join(root, 'pnpm-workspace.yaml'), JSON.stringify({ packages: workspaces }));
    await mkdir(path.join(root, 'tools'));
    const outsideManifest = path.join(root, 'tools', manager === 'pnpm' ? 'package.yaml' : 'package.json');
    const fingerprint = () => readInstallWorkspaceFingerprint(
      { root, packageManager: manager, workspaceMember: false, importerId: '.' }, JSON.stringify({ workspaces })
    );
    const before = await fingerprint();
    await mkdir(path.join(root, 'tools', ...Array(18).fill('nested')), { recursive: true });
    assert.deepEqual(await fingerprint(), before);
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

function interceptSiblingReads(t, siblingPath, intercept) {
  const open = io.open;
  t.mock.method(io, 'open', async (file, ...args) => {
    const handle = await open(file, ...args);
    if (file === siblingPath) {
      const read = handle.read.bind(handle);
      handle.read = (...args) => intercept(handle, args[2], () => read(...args));
    }
    return handle;
  });
  syncBuiltinESMExports();
  t.after(() => {
    io.open = open;
    syncBuiltinESMExports();
  });
}

for (const change of ['growth', 'truncation']) test(`workspace file ${change} during hashing refuses to stage a fix`, async t => {
  const f = await heldUpgrade(t, { manager: 'npm', remediation: true, start: false, siblingText: oversizedSibling });
  let file, bytes = 0;
  interceptSiblingReads(t, f.siblingPath, async (handle, length, read) => {
    assert.ok(length <= Buffer.byteLength(oversizedSibling) - bytes);
    const result = await read();
    if (file === undefined) {
      file = handle;
      if (change === 'growth') await appendFile(f.siblingPath, ' ');
      else await truncate(f.siblingPath, result.bytesRead);
    }
    bytes += result.bytesRead;
    return result;
  });
  await f.current.handle({ type: 'confirm-remediation', analysisId: 'fix' });
  assert.equal(file?.fd, -1);
  if (change === 'growth') assert.equal(bytes, Buffer.byteLength(oversizedSibling));
  assert.equal(f.posted.findLast(event => event.status === 'remediation-error')?.error.code, 'INSTALL_INPUTS_UNREADABLE');
  assert.deepEqual(f.commands, []);
  assert.equal(await readFile(f.lockfilePath, 'utf8'), f.beforeLock);
  assert.equal(f.coordinator.reservation.locks.holderOf(canonicalProjectRoot(f.root)), undefined);
});

test('cancelling a fix during workspace hashing closes the file and releases the project lock', async t => {
  const f = await heldUpgrade(t, { manager: 'npm', remediation: true, start: false, siblingText: oversizedSibling });
  let file, reads = 0;
  interceptSiblingReads(t, f.siblingPath, async (handle, _length, read) => {
    const result = await read();
    if (++reads === 1) {
      file = handle;
      await f.current.handle({ type: 'cancel-remediation', analysisId: 'fix' });
    }
    return result;
  });
  await f.current.handle({ type: 'confirm-remediation', analysisId: 'fix' });
  assert.equal(reads, 1);
  assert.equal(file?.fd, -1);
  const result = f.posted.findLast(event => event.status === 'remediation-apply-result')?.result;
  assert.equal(result?.outcome, 'cancelled');
  assert.equal(result.rollback, 'not-needed');
  assert.deepEqual(f.commands, []);
  assert.equal(await readFile(f.lockfilePath, 'utf8'), f.beforeLock);
  assert.equal(f.coordinator.reservation.locks.holderOf(canonicalProjectRoot(f.root)), undefined);
});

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
