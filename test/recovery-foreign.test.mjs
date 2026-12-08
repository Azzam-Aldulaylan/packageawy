import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { constants } from 'node:fs';
import { createRequire } from 'node:module';
import { recoveryFixture, choices } from './helpers/recovery.mjs';
import { makeCoordinator, review, MANIFEST, lockfile } from './helpers/removal-project.mjs';
import { prepareJournal } from '../out/host/recovery/journal.js';
import { inspectRecovery } from '../out/host/recovery/inspection.js';
import { RecoverySession } from '../out/host/recovery/session.js';
import { targetFromRecoveryFolder, findRecoveryTargets } from '../out/host/recovery/targetDiscovery.js';
import { RECOVERY_MESSAGES } from '../out/host/recovery/model.js';
import { ProjectMutationLocks } from '../out/host/projectMutationLock.js';
import { RecoveryCoordinator } from '../out/host/recovery/coordinator.js';
import { isHostToWebviewMessage } from '../out/host/webviewProtocol.js';
import { appHarness } from './helpers/app-harness.mjs';
import { renderToStaticMarkup } from 'react-dom/server';

const require = createRequire(import.meta.url);

async function snapshot(folder) {
  const result = {};
  for (const name of (await fs.readdir(folder)).sort()) {
    const full = path.join(folder, name), info = await fs.lstat(full);
    result[name] = { mode: info.mode, modified: info.mtimeMs,
      contents: info.isSymbolicLink() ? await fs.readlink(full) : info.isDirectory() ? await snapshot(full) : (await fs.readFile(full)).toString('base64') };
  }
  return result;
}

async function copied(t, { hostKind = 'vscode', manager = 'npm', importer = '.', kept = true } = {}) {
  const original = await recoveryFixture(t);
  const lock = path.join(original.root, manager === 'npm' ? 'package-lock.json' : 'pnpm-lock.yaml');
  const manifest = path.join(original.root, importer, 'package.json');
  await fs.mkdir(path.dirname(manifest), { recursive: true });
  await fs.writeFile(manifest, MANIFEST);
  await fs.writeFile(lock, manager === 'npm' ? lockfile(true) : 'lockfileVersion: 9\n');
  const journal = await prepareJournal({ ...original.target, hostKind, identity: JSON.stringify(['target', manager, original.root, lock, importer]), allowlistedPaths: [manifest, lock] });
  if (kept) await journal.finish('kept');
  const copy = await recoveryFixture(t);
  await fs.cp(original.root, copy.root, { recursive: true });
  const target = { ...copy.target, hostKind, identity: JSON.stringify(['target', manager, copy.root, path.join(copy.root, path.basename(lock)), importer]),
    allowlistedPaths: [path.join(copy.root, importer, 'package.json'), path.join(copy.root, path.basename(lock))] };
  const folder = { id: 'copy', name: 'copy', path: copy.root };
  return { original, copy, target, folder, journal };
}

test('mixed recovery targets show foreign backups as manual instructions while local recovery remains actionable', async t => {
  const f = await copied(t);
  const local = await recoveryFixture(t);
  await local.prepare();
  const before = await snapshot(f.copy.root);
  const localBefore = await snapshot(local.root);
  const messages = [];
  const view = appHarness(t);
  const coordinator = new RecoveryCoordinator({
    platform: { workspaceFolders: () => [f.folder, { id: 'local', name: 'local', path: local.root }], showWarningMessage() {} },
    locks: new ProjectMutationLocks(), target: async () => f.target, mutationRoot: () => f.target.root,
    post: message => { messages.push(message); view.event(message); }, removed: async () => {},
  });
  await coordinator.inspect();
  const entries = messages.findLast(message => message.status === 'recovery-entries');
  assert.equal(isHostToWebviewMessage(entries), true);
  assert.equal(entries.entries.length, 2);
  const banners = view.elements().filter(element => element.type?.name === 'StatusBanner');
  const foreign = banners.find(element => element.props.children.includes(path.basename(f.copy.root)));
  const recoverable = banners.find(element => element.props.children.includes(path.basename(local.root)));
  assert.ok(foreign);
  assert.ok(recoverable);
  const html = renderToStaticMarkup(foreign);
  assert.match(html, /made for another location/);
  assert.match(html, /Nothing was restored/);
  assert.match(html, /by hand/);
  assert.doesNotMatch(html, /<button|Start recovery|Restore backup|Delete backup|View backup|Retry discovery/);
  assert.equal(foreign.props.action, undefined);
  const foreignEntry = entries.entries.find(entry => entry.label === path.basename(f.copy.root));
  const localEntry = entries.entries.find(entry => entry.label === path.basename(local.root));
  assert.equal(foreignEntry.classification, 'foreign');
  assert.equal(localEntry.classification, 'recoverable');
  assert.equal(recoverable.props.action.label, 'Start recovery');
  recoverable.props.action.onClick();
  assert.equal(view.sent.at(-1).type, 'inspect-recovery');
  assert.equal(view.sent.at(-1).id, localEntry.id);
  await coordinator.inspect(localEntry.id);
  assert.equal(messages.at(-1).recovery.state, 'blocked');
  assert.deepEqual(await snapshot(f.copy.root), before);
  assert.deepEqual(await snapshot(local.root), localBefore, 'listing and selecting recovery targets are read-only');
});

for (const hostKind of ['vscode', 'jetbrains']) for (const manager of ['npm', 'pnpm']) for (const importer of ['.', 'packages/app']) {
  test(`${hostKind} discovers a copied ${manager} backup (${importer}) without reading recorded dependency paths or writing`, async t => {
    const f = await copied(t, { hostKind, manager, importer });
    const before = await snapshot(f.copy.folder), originalBefore = await snapshot(f.original.folder);
    const hooks = { fs: { ...fs, async open(candidate, flags, ...args) {
      assert.ok(candidate.startsWith(f.copy.folder + path.sep), `only local backup metadata may be opened: ${candidate}`);
      assert.equal(flags, constants.O_RDONLY | constants.O_NOFOLLOW);
      return fs.open(candidate, flags, ...args);
    } } };
    const discovered = await targetFromRecoveryFolder(f.folder, f.copy.root, { hostKind }, hooks);
    assert.equal(discovered.identity, f.target.identity, 'the original identity is never adopted');
    const inspected = await inspectRecovery(discovered, hooks);
    assert.deepEqual(inspected.view, { state: 'foreign', message: RECOVERY_MESSAGES.foreign, claim: null, files: [], canApply: false, canDismiss: false });
    assert.equal(inspected.owner, undefined);
    assert.equal(inspected.journal, undefined);
    await assert.rejects(RecoverySession.open(discovered, true, null, hooks), { message: RECOVERY_MESSAGES.foreign });
    await assert.rejects(prepareJournal(f.target), { message: RECOVERY_MESSAGES.foreign });
    assert.deepEqual(await snapshot(f.copy.folder), before);
    assert.deepEqual(await snapshot(f.original.folder), originalBefore);
  });
}

test('a copied interrupted backup is foreign even if the original location no longer exists', async t => {
  const f = await copied(t, { kept: false });
  await fs.rm(f.original.root, { recursive: true });
  assert.equal((await inspectRecovery(f.target)).view.state, 'foreign');
});

test('case-only recorded root mismatches retain strict refusal without probing the recorded spelling', async t => {
  const f = await copied(t);
  const recordedRoot = path.join(path.dirname(f.copy.root), path.basename(f.copy.root).toUpperCase());
  assert.notEqual(recordedRoot, f.copy.root);
  const owner = { ...f.journal.owner, targetIdentity: JSON.stringify(['target', 'npm', recordedRoot, path.join(recordedRoot, 'package-lock.json'), '.']) };
  await fs.writeFile(path.join(f.copy.folder, 'owner.json'), JSON.stringify(owner));
  const before = await snapshot(f.copy.folder);
  const assertLocal = candidate => assert.ok(candidate !== recordedRoot && !candidate.startsWith(recordedRoot + path.sep), `recorded spelling must never be probed: ${candidate}`);
  const realpath = require('node:fs').realpath;
  const native = realpath.native;
  t.mock.method(realpath, 'native', (candidate, ...args) => { assertLocal(candidate); return native(candidate, ...args); });
  const hooks = { fs: { ...fs,
    async lstat(candidate, ...args) { assertLocal(candidate); return fs.lstat(candidate, ...args); },
    async open(candidate, ...args) { assertLocal(candidate); return fs.open(candidate, ...args); },
  } };
  assert.equal(await targetFromRecoveryFolder(f.folder, f.copy.root, {}, hooks), undefined);
  await assert.rejects(inspectRecovery(f.target, hooks), { message: RECOVERY_MESSAGES.unsafe });
  await assert.rejects(RecoverySession.open(f.target, true, null, hooks), { message: RECOVERY_MESSAGES.unsafe });
  await assert.rejects(prepareJournal(f.target, hooks), { message: RECOVERY_MESSAGES.blocked });
  assert.deepEqual(await snapshot(f.copy.folder), before);
});

for (const selection of ['discovered-target', 'mutation-root', 'fallback']) {
  test(`foreign ${selection} selection distinguishes canonical Project and project paths`, async t => {
    const f = await copied(t);
    const healthy = await recoveryFixture(t);
    const canonical = candidate => {
      for (const [root, name] of [[f.copy.root, 'Project'], [healthy.root, 'project']]) {
        if (candidate === root || candidate.startsWith(root + path.sep)) return path.join(f.original.root, name) + candidate.slice(root.length);
      }
      return candidate;
    };
    // Model a case-sensitive volume even when the test host ignores case.
    // Keep real discovery, inspection and storage I/O; change only the native
    // canonical spellings returned for these two independent fixture roots.
    const { realpath, realpathSync } = require('node:fs');
    const native = realpath.native;
    t.mock.method(realpath, 'native', (candidate, ...args) => {
      const callback = args.pop();
      return native(candidate, ...args, (error, resolved) => callback(error, error ? undefined : canonical(resolved)));
    });
    const nativeSync = realpathSync.native;
    t.mock.method(realpathSync, 'native', (...args) => canonical(nativeSync(...args)));
    const localTarget = target => ({ ...target, identity: JSON.stringify(['target', 'npm', canonical(target.root), canonical(target.allowlistedPaths[1]), '.']) });
    const foreign = localTarget(f.target), unrelated = localTarget(healthy.target);
    const before = await snapshot(f.copy.folder);
    const messages = [];
    const coordinator = new RecoveryCoordinator({
      platform: { workspaceFolders: () => selection === 'fallback' ? [] : [f.folder], showWarningMessage() {} }, locks: new ProjectMutationLocks(),
      target: async () => selection === 'discovered-target' ? unrelated : foreign,
      ...(selection === 'discovered-target' ? {} : { mutationRoot: () => unrelated.root }),
      post: message => messages.push(message), removed: async () => {},
    });
    await coordinator.inspect();
    assert.equal(coordinator.admissionBlocked, false, 'a different project stays available');
    assert.equal(coordinator.mutationRoot, undefined);
    assert.equal(messages.some(message => message.status === 'recovery' && message.recovery.state === 'foreign'), false);
    assert.equal(messages.some(message => message.status === 'recovery-entries' && message.entries.length > 0), false);
    assert.deepEqual(await snapshot(f.copy.folder), before);
  });
}

for (const code of ['EACCES', 'EPERM']) for (const entry of ['journal.json', 'claim.json', 'backup-json', 'backup-bin', 'inventory']) {
  test(`foreign ${entry} ${code} does not interrupt unrelated discovery and still refuses selected recovery`, async t => {
    const f = await copied(t);
    const healthy = await recoveryFixture(t);
    const before = await snapshot(f.copy.folder), originalBefore = await snapshot(f.original.folder);
    const relative = entry === 'backup-json' || entry === 'backup-bin'
      ? `backups/${f.journal.data.files[0].backup.id}.${entry === 'backup-json' ? 'json' : 'bin'}` : entry;
    const candidate = entry === 'inventory' ? f.copy.folder : path.join(f.copy.folder, relative);
    const filesystem = require('node:fs/promises');
    const method = entry === 'inventory' ? 'readdir' : 'open';
    const original = filesystem[method];
    let failures = 0;
    const fault = t.mock.method(filesystem, method, async (name, ...args) => {
      if (name === candidate) { failures++; throw Object.assign(new Error(`unreadable ${entry}`), { code }); }
      return original(name, ...args);
    });
    const platform = { hostKind: 'vscode', workspaceFolders: () => [f.folder, { id: 'healthy', name: 'healthy', path: healthy.root }],
      getSetting: (_key, fallback) => fallback, isWorkspaceTrusted: () => true, showWarningMessage() {}, log() {} };
    assert.equal(await targetFromRecoveryFolder(f.folder, f.copy.root, platform), undefined);
    assert.deepEqual(await findRecoveryTargets(platform), []);
    const coordinator = makeCoordinator({ root: healthy.root, manifestPath: healthy.manifest, lockfilePath: healthy.lockfile }, {
      platform, mutationRoot: () => healthy.root,
    });
    await coordinator.coordinator.recovery.inspect();
    assert.equal(coordinator.coordinator.changeAdmission(), 'allowed');
    assert.equal(coordinator.messages.some(message => message.status === 'recovery' && message.recovery.state !== 'none'), false);
    const refused = error => error.message === RECOVERY_MESSAGES.unsafe || error.code === code;
    await assert.rejects(inspectRecovery(f.target), refused);
    await assert.rejects(RecoverySession.open(f.target, true, null), refused);
    await assert.rejects(prepareJournal(f.target), { message: RECOVERY_MESSAGES.blocked });
    assert.ok(failures > 0, 'the unreadable entry was actually encountered');
    fault.mock.restore();
    assert.deepEqual(await snapshot(f.copy.folder), before);
    assert.deepEqual(await snapshot(f.original.folder), originalBefore);
    assert.deepEqual(coordinator.commands, []);
  });
}

for (const variant of ['bad-owner', 'bad-json', 'bad-identity', 'relative-root', 'unnormalized-root', 'outside-lock', 'wrong-lock', 'unsafe-importer', 'bad-journal', 'journal-owner', 'backup-owner', 'traversal', 'absolute', 'backslash', 'unlisted-path', 'duplicate-path', 'duplicate-id', 'bad-backup', 'corrupt-bytes', 'bad-claim']) {
  test(`copied backup with ${variant} keeps the existing refusal`, async t => {
    const f = await copied(t);
    const owner = { ...f.journal.owner }, data = structuredClone(f.journal.data);
    const identity = JSON.parse(owner.targetIdentity);
    if (variant === 'bad-owner') owner.version = 2;
    if (variant === 'bad-json') owner.targetIdentity = '{';
    if (variant === 'bad-identity') owner.targetIdentity = JSON.stringify(['target', 'npm']);
    if (variant === 'relative-root') identity[2] = 'relative';
    if (variant === 'unnormalized-root') identity[2] += '/nested/..';
    if (variant === 'outside-lock') identity[3] = path.join(path.dirname(f.original.root), 'package-lock.json');
    if (variant === 'wrong-lock') identity[3] = path.join(f.original.root, 'pnpm-lock.yaml');
    if (variant === 'unsafe-importer') identity[4] = '../elsewhere';
    if (['relative-root', 'unnormalized-root', 'outside-lock', 'wrong-lock', 'unsafe-importer'].includes(variant)) owner.targetIdentity = JSON.stringify(identity);
    if (variant === 'bad-journal') data.version = 2;
    if (variant === 'journal-owner') data.ownerToken = '11111111-1111-4111-8111-111111111111';
    if (variant === 'backup-owner') data.files[0].backup.ownerToken = '11111111-1111-4111-8111-111111111111';
    if (variant === 'traversal') data.files[0].backup.path = '../package.json';
    if (variant === 'absolute') data.files[0].backup.path = f.original.manifest;
    if (variant === 'backslash') data.files[0].backup.path = 'nested\\package.json';
    if (variant === 'unlisted-path') data.files[0].backup.path = 'secrets.json';
    if (variant === 'duplicate-path') data.files[1].backup.path = data.files[0].backup.path;
    if (variant === 'duplicate-id') data.files[1].backup.id = data.files[0].backup.id;
    if (variant === 'bad-backup') await fs.writeFile(path.join(f.copy.folder, 'backups', `${data.files[0].backup.id}.json`), '{}');
    if (variant === 'corrupt-bytes') await fs.writeFile(path.join(f.copy.folder, 'backups', `${data.files[0].backup.id}.bin`), 'corrupt');
    if (variant === 'bad-claim') await fs.writeFile(path.join(f.copy.folder, 'claim.json'), '{}');
    await fs.writeFile(path.join(f.copy.folder, 'owner.json'), JSON.stringify(owner));
    await fs.writeFile(path.join(f.copy.folder, 'journal.json'), JSON.stringify(data));
    const before = await snapshot(f.copy.folder);
    const discovered = await targetFromRecoveryFolder(f.folder, f.copy.root, {});
    if (variant === 'bad-owner') {
      assert.equal((await inspectRecovery(discovered ?? f.target)).view.state, 'invalid');
    } else {
      assert.equal(discovered, undefined);
      await assert.rejects(inspectRecovery(f.target), { message: RECOVERY_MESSAGES.unsafe });
    }
    await assert.rejects(prepareJournal(f.target), { message: RECOVERY_MESSAGES.blocked });
    assert.deepEqual(await snapshot(f.copy.folder), before);
  });
}

for (const variant of ['manager', 'importer', 'lockfile', 'same-root']) {
  test(`an identity mismatch in ${variant} is not a foreign backup`, async t => {
    const f = await copied(t);
    const identity = JSON.parse(f.target.identity);
    if (variant === 'manager') { identity[1] = 'pnpm'; identity[3] = path.join(f.copy.root, 'pnpm-lock.yaml'); }
    if (variant === 'importer') identity[4] = 'packages/other';
    if (variant === 'lockfile') identity[3] = path.join(f.copy.root, 'npm-shrinkwrap.json');
    if (variant === 'same-root') { identity[2] = f.original.root; identity[3] = path.join(f.original.root, 'npm-shrinkwrap.json'); }
    await assert.rejects(inspectRecovery({ ...f.target, identity: JSON.stringify(identity) }), { message: RECOVERY_MESSAGES.unsafe });
  });
}

test('a symlink in copied backup storage retains the unsafe refusal', { skip: process.platform === 'win32' }, async t => {
  const f = await copied(t);
  const name = `${f.journal.data.files[0].backup.id}.bin`;
  await fs.unlink(path.join(f.copy.folder, 'backups', name));
  await fs.symlink(path.join(f.original.folder, 'backups', name), path.join(f.copy.folder, 'backups', name));
  const before = await snapshot(f.copy.folder);
  assert.equal(await targetFromRecoveryFolder(f.folder, f.copy.root, {}), undefined);
  await assert.rejects(inspectRecovery(f.target), { message: RECOVERY_MESSAGES.unsafe });
  assert.deepEqual(await snapshot(f.copy.folder), before);
});

for (const hostKind of ['vscode', 'jetbrains']) {
  test(`${hostKind} coordinator shows the foreign state, refuses changes and leaves an unrelated project available`, async t => {
    const f = await copied(t, { hostKind });
    const healthy = await recoveryFixture(t);
    let selected = f.copy;
    const platform = { hostKind, workspaceFolders: () => [f.folder, { id: 'healthy', name: 'healthy', path: healthy.root }],
      getSetting: (_key, fallback) => fallback, isWorkspaceTrusted: () => true, showWarningMessage() {}, log() {} };
    const coordinator = makeCoordinator({ root: f.copy.root, manifestPath: f.copy.manifest, lockfilePath: f.copy.lockfile }, {
      mutationLocks: new ProjectMutationLocks(), platform, mutationRoot: () => selected.root,
      getSelectedProject: () => ({ id: selected.root, dir: '', folder: { id: selected.root, name: 'selected', path: selected.root } }),
    });
    const before = await snapshot(f.copy.folder);
    await coordinator.coordinator.recovery.inspect();
    assert.equal(coordinator.messages.at(-1).recovery.state, 'foreign');
    assert.equal(coordinator.coordinator.changeAdmission(), 'blocked');
    const analysisId = await review(coordinator);
    await coordinator.coordinator.handleConfirmRemove({ analysisId });
    assert.equal(coordinator.messages.findLast(message => message.status === 'remove-error').error.message, RECOVERY_MESSAGES.foreign);
    assert.deepEqual(coordinator.commands, []);
    selected = healthy;
    await coordinator.coordinator.recovery.inspect();
    assert.equal(coordinator.messages.at(-1).recovery.state, 'none');
    assert.equal(coordinator.coordinator.changeAdmission(), 'allowed');
    const nested = path.join(f.copy.root, 'independent-project');
    await fs.mkdir(nested);
    await fs.writeFile(path.join(nested, 'package.json'), MANIFEST);
    await fs.writeFile(path.join(nested, 'package-lock.json'), lockfile(true));
    selected = { root: nested };
    await coordinator.coordinator.recovery.inspect();
    assert.equal(coordinator.messages.findLast(message => message.status === 'recovery').recovery.state, 'none');
    assert.equal(coordinator.coordinator.changeAdmission(), 'allowed', 'an independent nested project has its own mutation root');
    assert.equal(coordinator.messages.some(message => message.status === 'recovery' && message.recovery.state === 'discovery-error'), false);
    const journal = await healthy.prepare();
    await journal.finish('kept');
    assert.equal((await healthy.inspect()).view.state, 'undo-available');
    const discovered = await findRecoveryTargets(platform);
    assert.deepEqual(new Set(discovered.map(target => target.root)), new Set([healthy.root, f.copy.root]));
    assert.deepEqual(await snapshot(f.copy.folder), before);
  });
}

test('an existing version 1 backup remains usable after the extension upgrade', async t => {
  const f = await recoveryFixture(t);
  // The on-disk format used by 1.0.5 has no extension version field. Write
  // its owner, journal and backup metadata directly, without the new writer.
  const transactionId = '11111111-1111-4111-8111-111111111111';
  const ownerToken = '22222222-2222-4222-8222-222222222222';
  const id = '33333333-3333-4333-8333-333333333333';
  const { createHash } = await import('node:crypto');
  const bytes = await fs.readFile(f.manifest), sha256 = createHash('sha256').update(bytes).digest('hex');
  const backup = { id, path: 'package.json', existed: true, mode: 0o644, sha256, transactionId, ownerToken };
  await fs.mkdir(path.join(f.folder, 'backups'), { recursive: true });
  await fs.mkdir(path.join(f.folder, 'displaced'));
  await fs.writeFile(path.join(f.folder, 'owner.json'), JSON.stringify({ version: 1, transactionId, ownerToken, hostKind: 'vscode', createdAt: '2026-01-01T00:00:00.000Z', targetIdentity: f.target.identity }));
  await fs.writeFile(path.join(f.folder, 'journal.json'), JSON.stringify({ version: 1, transactionId, ownerToken, claimToken: null, sequence: 3, operation: 'upgrade', phase: 'finished', step: 'completion', outcome: 'kept', files: [{ backup, expected: { kind: 'present', sha256 }, progress: 'pending', displacedIds: [] }] }));
  await fs.writeFile(path.join(f.folder, 'backups', `${id}.json`), JSON.stringify(backup));
  await fs.writeFile(path.join(f.folder, 'backups', `${id}.bin`), bytes);
  await fs.writeFile(f.manifest, '{"dependencies":{"a":"2.0.0"}}');
  const discovered = await targetFromRecoveryFolder({ id: 'f', name: 'f', path: f.root }, f.root, {});
  assert.equal((await inspectRecovery(discovered)).view.state, 'undo-available');
  const session = await RecoverySession.open(discovered, true, null);
  await session.apply(choices(await session.presentation(), 'restore'));
  assert.deepEqual(await fs.readFile(f.manifest), bytes);
  await session.dismiss(true, false);
  await f.prepare();
  assert.equal((await f.inspect()).view.state, 'blocked', 'new dependency changes can create their own normal backup');
});
