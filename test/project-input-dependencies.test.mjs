import assert from 'node:assert/strict';
import { constants } from 'node:fs';
import io, { mkdir, rm, symlink } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { homedir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  ProjectInputRecorder, observeProjectInput, observeLockfileSearch, projectInputs, recordProjectInputs,
} from '../out/host/projectInputDependencies.js';
import { loadProject } from '../out/host/projectResolution.js';
import { resolveMutationTarget } from '../out/host/mutationTarget.js';
import { observedWatchPlan } from '../out/host/observedWatchPlan.js';
import { environment, files, manifest, tempDir } from './helpers/mutation-target-fixtures.mjs';

const names = ['package-lock.json', 'npm-shrinkwrap.json', 'pnpm-lock.yaml', 'yarn.lock', 'bun.lock', 'bun.lockb'];

test('records pending status before invoking a read and rethrows the same failure', async () => {
  const recorder = new ProjectInputRecorder();
  let finish;
  const failure = Object.assign(new Error('denied'), { code: 'EACCES' });
  const pending = recorder.run(() => observeProjectInput('/home/dev/.npmrc', 'registry', 'read', () => {
    assert.equal(recorder.snapshot()[0].status, 'pending');
    return new Promise((_resolve, reject) => { finish = reject; });
  }));
  assert.equal(recorder.snapshot()[0].status, 'pending');
  finish(failure);
  await assert.rejects(pending, error => error === failure);
  assert.equal(recorder.snapshot()[0].status, 'unreadable');
  await assert.rejects(recorder.run(() => observeProjectInput('/missing', 'registry', 'read', () => {
    throw Object.assign(new Error('missing'), { code: 'ENOENT' });
  })));
  assert.equal(recorder.snapshot()[1].status, 'absent');
});

test('records content signatures without contents, and snapshots cannot modify the record', async () => {
  const recorder = new ProjectInputRecorder();
  const secret = '//registry.example/:_authToken=private-token';
  assert.equal(await recorder.run(() => observeProjectInput('/user/.npmrc', 'registry', 'read', async () => secret)), secret);
  const snapshot = recorder.snapshot();
  assert.match(snapshot[0].signature, /^[a-f0-9]{64}$/);
  assert.ok(!JSON.stringify(snapshot).includes('private-token'));
  snapshot[0].path = '/changed';
  assert.equal(recorder.snapshot()[0].path, '/user/.npmrc');
});

test('concurrent attempts have isolated records', async () => {
  const a = new ProjectInputRecorder();
  const b = new ProjectInputRecorder();
  await Promise.all([a, b].map((recorder, index) => recorder.run(async () => {
    await Promise.resolve();
    await observeProjectInput(`/config/${index}`, 'registry', 'read', async () => '');
  })));
  assert.deepEqual(a.snapshot().map(entry => entry.path), ['/config/0']);
  assert.deepEqual(b.snapshot().map(entry => entry.path), ['/config/1']);
});

test('search records missing candidates before invoking the existing host search', async () => {
  const recorder = new ProjectInputRecorder();
  const found = ['/repo/yarn.lock'];
  assert.equal(await recorder.run(() => observeLockfileSearch(['/repo/yarn.lock', '/repo/bun.lock'], async () => {
    assert.deepEqual(recorder.snapshot().map(entry => entry.status), ['pending', 'pending']);
    return found;
  })), found);
  assert.deepEqual(recorder.snapshot().map(entry => entry.status), ['present', 'absent']);
  const error = new Error('host search failed');
  await assert.rejects(recorder.run(() => observeLockfileSearch(['/repo/lock'], async () => { throw error; })), value => value === error);
  assert.equal(recorder.snapshot().at(-1).status, 'unreadable');
});

async function member(t, options = {}) {
  const root = await tempDir(t);
  await files(root, {
    'package.json': manifest({ private: true, workspaces: ['packages/*'] }),
    'packages/app/package.json': manifest(),
    'package-lock.json': '{"lockfileVersion":3}',
    '.npmrc': 'registry=https://root.example/\n',
    'packages/app/.npmrc': 'registry=https://member.example/\n',
  });
  const folder = { id: 'folder', name: 'fixture', path: root };
  const searches = [];
  const platform = {
    getSetting: (_key, fallback) => options.configured ?? fallback,
    isWorkspaceTrusted: () => options.trusted ?? true,
    findFiles: async request => {
      searches.push(request);
      return [path.join(root, 'package-lock.json')];
    },
  };
  const candidate = { folder, dir: 'packages/app', manifestPath: 'packages/app/package.json' };
  const project = await loadProject(platform, candidate, undefined, await environment(t));
  return { root, project, inputs: projectInputs(project), searches };
}

test('load records the bounded lockfile search, selected reads and registry sources privately', async t => {
  const { root, project, inputs, searches } = await member(t);
  const searched = inputs.filter(entry => entry.operation === 'search');
  assert.equal(searches.length, 0, 'loading probes ancestor candidates without searching the folder');
  assert.deepEqual(searched.map(entry => entry.path), ['packages/app', 'packages', ''].flatMap(dir => names.map(name => path.join(root, dir, name))));
  assert.equal(searched.filter(entry => entry.status === 'present').length, 1);
  assert.equal(project.mutationTarget.target.root, root);
  assert.equal(project.lockfilePath, path.join(root, 'package-lock.json'));
  assert.equal(project.registry, 'https://member.example/');
  assert.deepEqual(inputs.filter(entry => entry.reason === 'registry').map(entry => entry.path), [
    path.join(root, 'packages/app/.npmrc'), path.join(root, '.npmrc'), path.join(homedir(), '.npmrc'),
  ]);
  assert.ok(inputs.some(entry => entry.path === path.join(root, 'packages/package.json') && entry.status === 'absent'));
  assert.ok(inputs.some(entry => entry.reason === 'lockfile' && entry.operation === 'read'));
  const nested = projectInputs(project.mutationTarget);
  assert.ok(nested.length > 0);
  assert.ok(nested.every(entry => entry.operation !== 'search' && entry.reason !== 'registry'));
  assert.ok(nested.every(entry => inputs.some(outer => JSON.stringify(outer) === JSON.stringify(entry))));
  assert.deepEqual(Object.keys(project).sort(), [
    'root', 'manifestText', 'lockfileText', 'lockfilePath', 'registry', 'resolvedRegistry', 'peerPolicy',
    'packageManager', 'lockfileName', 'lockfileRoot', 'importerId', 'otherPackageManager', 'mutationTarget',
  ].sort());
  assert.deepEqual(projectInputs(JSON.parse(JSON.stringify(project))), []);
  assert.ok(!JSON.stringify(project).includes('signature'));
});

for (const options of [{ trusted: false }, { configured: false }]) {
  test(`registry records include only home when project config is gated: ${JSON.stringify(options)}`, async t => {
    const { inputs } = await member(t, options);
    assert.deepEqual(inputs.filter(entry => entry.reason === 'registry').map(entry => entry.path), [path.join(homedir(), '.npmrc')]);
  });
}

test('outside workspace refusal has membership records and no lockfile or settings records', async t => {
  const root = await tempDir(t);
  const project = path.join(root, 'packages/app');
  await files(root, { 'pnpm-workspace.yaml': 'packages:\n  - packages/*\n', 'packages/app/package.json': manifest() });
  const result = await resolveMutationTarget({ projectDir: project, folderPath: project, packageManager: 'pnpm' });
  assert.equal(result.refusal.code, 'OUTSIDE_FOLDER');
  assert.equal(result.refusal.workspacePackageManager, 'pnpm');
  const inputs = projectInputs(result);
  assert.ok(inputs.some(entry => entry.path === path.join(root, 'pnpm-workspace.yaml')));
  assert.ok(inputs.every(entry => entry.reason === 'membership' || entry.reason === 'structure'));
});

test('an outside pnpm lockfile symlink preserves the standalone npm target', async t => {
  const root = await tempDir(t);
  const member = path.join(root, 'packages/app');
  const lockfile = path.join(root, 'pnpm-lock.yaml');
  await files(root, {
    'package.json': manifest(),
    'packages/app/package.json': manifest(),
    'pnpm-workspace.yaml': 'packages: ["packages/*"]\n',
    'shared-lock.yaml': 'lockfileVersion: 9\n',
  });
  await symlink('shared-lock.yaml', lockfile);
  const input = { projectDir: member, folderPath: member, packageManager: 'npm' };
  const result = await resolveMutationTarget({ ...input, inferOutsidePnpmWorkspace: true });
  assert.deepEqual(result, await resolveMutationTarget(input));
  assert.deepEqual(projectInputs(result).filter(input => input.path === lockfile), [
    { path: lockfile, kind: 'file', reason: 'lockfile', operation: 'lstat', status: 'present' },
  ]);
});

for (const [filename, reason, contents] of [
  ['pnpm-workspace.yaml', 'membership', 'packages: ["packages/*"]\n'],
  ['pnpm-lock.yaml', 'lockfile', 'lockfileVersion: 9\n'],
]) {
  test(`an outside ${filename} symlink into node_modules leaves observation complete`, async t => {
    const root = await tempDir(t);
    const member = path.join(root, 'packages/app');
    const link = path.join(root, filename);
    const destination = `node_modules/${filename}`;
    await files(root, {
      'package.json': manifest(),
      'packages/app/package.json': manifest(),
      'pnpm-workspace.yaml': 'packages: ["packages/*"]\n',
      'pnpm-lock.yaml': 'lockfileVersion: 9\n',
      [destination]: contents,
    });
    await rm(link);
    await symlink(destination, link);
    const input = { projectDir: member, folderPath: member, packageManager: 'npm' };
    const standalone = await resolveMutationTarget(input);
    const result = await resolveMutationTarget({ ...input, inferOutsidePnpmWorkspace: true });
    assert.deepEqual(result, standalone);
    const inputs = projectInputs(result);
    assert.deepEqual(inputs.filter(input => input.path === link), [
      { path: link, kind: 'file', reason, operation: 'lstat', status: 'present' },
    ]);
    const scope = { folderPath: member, homeDir: homedir(), casePolicy: () => 'sensitive' };
    assert.equal((await observedWatchPlan(projectInputs(standalone), { ...scope })).complete, true);
    const plan = await observedWatchPlan(inputs, scope);
    assert.equal(plan.complete, true);
    assert.ok(plan.requests.some(request => request.files.includes(link)));
    assert.ok(!plan.identities.some(identity => identity.path === path.join(root, destination)));
  });
}

test('a workspace file replaced by a symlink after lstat preserves the standalone npm target', {
  skip: constants.O_NOFOLLOW === undefined,
}, async t => {
  const root = await tempDir(t);
  const member = path.join(root, 'packages/app');
  const workspace = path.join(root, 'pnpm-workspace.yaml');
  await files(root, {
    'package.json': manifest(),
    'packages/app/package.json': manifest(),
    'pnpm-workspace.yaml': 'packages: ["packages/*"]\n',
    'other-workspace.yaml': 'packages: ["packages/*"]\n',
    'pnpm-lock.yaml': 'lockfileVersion: 9\n',
  });
  const input = { projectDir: member, folderPath: member, packageManager: 'npm' };
  const standalone = await resolveMutationTarget(input);
  const original = io.lstat;
  let replaced = false;
  io.lstat = async (file, ...args) => {
    const info = await original(file, ...args);
    if (file === workspace && !replaced) {
      await rm(workspace);
      await symlink('other-workspace.yaml', workspace);
      replaced = true;
    }
    return info;
  };
  syncBuiltinESMExports();
  t.after(() => {
    io.lstat = original;
    syncBuiltinESMExports();
  });
  const result = await resolveMutationTarget({ ...input, inferOutsidePnpmWorkspace: true });
  assert.equal(replaced, true);
  assert.deepEqual(result, standalone);
});

for (const [label, configuration, extra] of [
  ['a matching workspace', '', {}],
  ['sharedWorkspaceLockfile false', 'sharedWorkspaceLockfile: false\n', {}],
  ['a root pnpmfile', '', { '.pnpmfile.cjs': 'throw new Error("Do not run");' }],
]) {
  test(`a pnpm root inside the folder with ${label} needs an existing lockfile for pnpm resolution`, async t => {
    const root = await tempDir(t);
    const dir = 'packages/app';
    const member = path.join(root, dir);
    const lockfile = path.join(member, 'package-lock.json');
    await files(root, {
      'package.json': manifest(),
      'packages/app/package.json': manifest(),
      'pnpm-workspace.yaml': `packages: ["packages/*"]\n${configuration}`,
      '.npmrc': 'registry=https://root.example/\n',
      ...extra,
    });
    const platform = { getSetting: (_key, fallback) => fallback, isWorkspaceTrusted: () => true };
    const env = await environment(t);
    const folder = { id: 'folder', name: 'fixture', path: root };
    const load = () => loadProject(platform, { folder, dir, manifestPath: `${dir}/package.json` }, undefined, env);
    const missing = await load();
    assert.equal(missing.packageManager, 'npm');
    assert.equal(missing.mutationTarget.identity, JSON.stringify(['target', 'npm', member, lockfile, '.']));
    assert.equal(missing.lockfilePath, null);
    assert.notEqual(missing.registry, 'https://root.example/');
    assert.ok(!projectInputs(missing).some(input => input.reason === 'pnpm-config' || input.reason === 'pnpmfile'));

    if (label === 'a matching workspace') {
      await files(root, { 'pnpm-lock.yaml': 'lockfileVersion: 9\n' });
      const installed = await load();
      assert.equal(installed.packageManager, 'pnpm');
      assert.equal(installed.mutationTarget.identity, JSON.stringify(['target', 'pnpm', root, path.join(root, 'pnpm-lock.yaml'), dir]));
      assert.equal(installed.lockfileText, 'lockfileVersion: 9\n');
      assert.equal(installed.registry, 'https://root.example/');
    }
  });
}

for (const [label, workspace, dir = 'packages/app'] of [
  ['a nonmatching list', 'packages: ["other/*"]'],
  ['an unrelated negation', 'packages: ["other/*", "!other/private"]'],
  ['an excluding negation', 'packages: ["packages/*", "!packages/app"]'],
  ['a character class', 'packages: ["packages/*", "packages/[ab]pp"]'],
  ['a non-final star', 'packages: ["packages/*", "packages/*/sub"]'],
  ['a trailing slash', 'packages: ["packages/*", "packages/app/"]'],
  ['malformed YAML', 'packages: ['],
  ['an unreadable workspace file', null],
  ['an empty document', ''],
  ['a differently cased workspace filename', 'packages: ["packages/*"]'],
  ['a document with no package list', '{}'],
  ['a package list with no entries', 'packages: []'],
  ['a non-list packages value', 'packages: packages/*'],
  ['a scalar catalog', 'packages: ["packages/*"]\ncatalog: 1'],
  ['an invalid named catalog', 'packages: ["packages/*"]\ncatalogs: {default: null}'],
  ['a non-string package pattern', 'packages: ["packages/*", 42]'],
  ['a match under bower_components', 'packages: ["**"]', 'bower_components/app'],
  ['a match under node_modules', 'packages: ["**"]', 'packages/node_modules/app'],
]) {
  test(`an outer pnpm workspace preserves the standalone npm target with ${label}`, async t => {
    const root = await tempDir(t);
    const member = path.join(root, dir);
    const lockfile = path.join(member, 'package-lock.json');
    const env = await environment(t);
    await files(root, {
      'package.json': manifest(),
      'pnpm-lock.yaml': 'lockfileVersion: 9\n',
      [`${dir}/package.json`]: manifest(),
    });
    if (workspace === null) await mkdir(path.join(root, 'pnpm-workspace.yaml'));
    else await files(root, { [label === 'a differently cased workspace filename' ? 'PNPM-WORKSPACE.YAML' : 'pnpm-workspace.yaml']: workspace });
    const platform = { getSetting: (_key, fallback) => fallback, isWorkspaceTrusted: () => true };
    const folder = { id: 'folder', name: 'fixture', path: member };
    const project = await loadProject(platform, { folder, dir: '', manifestPath: 'package.json' }, undefined, env, true);
    assert.equal(project.packageManager, 'npm');
    assert.equal(project.mutationTarget.identity, JSON.stringify(['target', 'npm', member, lockfile, '.']));
    assert.equal(project.lockfilePath, null);
  });
}

for (const [label, overrides, localManifest, rootManifest, otherManager = null] of [
  ['a nearer misspelled workspace', { 'packages/pnpm-workspaces.yaml': '{}' }],
  ['a workspace rooted in the opened folder', { 'packages/app/pnpm-workspace.yaml': 'packages: ["modules/*"]' }],
  ['a local workspaces field', {}, { workspaces: [] }],
  ['a local npm declaration', {}, { packageManager: 'npm@10.9.8' }],
  ['a local unsupported declaration', {}, { packageManager: 'yarn@4.13.0' }, {}, 'yarn'],
  ['a local npm lockfile', { 'packages/app/package-lock.json': '{}' }],
  ['a local yarn lockfile', { 'packages/app/yarn.lock': '' }, {}, {}, 'yarn'],
  ['an npm declaration at the root', {}, {}, { packageManager: 'npm@10.9.8' }],
  ['a yarn declaration at the root', {}, {}, { packageManager: 'yarn@4.13.0' }],
]) {
  test(`an installed outer pnpm workspace preserves the npm target with ${label}`, async t => {
    const root = await tempDir(t);
    const member = path.join(root, 'packages/app');
    await files(root, {
      'package.json': manifest(rootManifest),
      'packages/app/package.json': manifest(localManifest),
      'pnpm-workspace.yaml': 'packages: ["packages/*"]',
      'pnpm-lock.yaml': 'lockfileVersion: 9\n',
      ...overrides,
    });
    const platform = { getSetting: (_key, fallback) => fallback, isWorkspaceTrusted: () => true };
    const folder = { id: 'folder', name: 'fixture', path: member };
    const project = await loadProject(platform, { folder, dir: '', manifestPath: 'package.json' });
    assert.equal(project.packageManager, 'npm');
    assert.equal(project.mutationTarget.identity, JSON.stringify(['target', 'npm', member, path.join(member, 'package-lock.json'), '.']));
    assert.equal(project.otherPackageManager, otherManager);
    if (label === 'a nearer misspelled workspace') {
      assert.ok(projectInputs(project).some(input => input.path === path.join(root, 'packages/pnpm-workspaces.yaml') && input.status === 'present'));
    }
  });
}

test('declared managers, npm workspaces and standalone npm keep their existing targets', async t => {
  const root = await tempDir(t);
  const dir = 'packages/app';
  const member = path.join(root, dir);
  await files(root, { 'package.json': manifest(), 'packages/app/package.json': manifest() });
  const platform = { getSetting: (_key, fallback) => fallback, isWorkspaceTrusted: () => false };
  const env = await environment(t);
  const folder = { id: 'folder', name: 'fixture', path: root };
  const load = () => loadProject(platform, { folder, dir, manifestPath: `${dir}/package.json` }, undefined, env);
  const check = (project, manager, targetRoot, name, importer, exists = false) => {
    const lockfile = path.join(targetRoot, name);
    assert.equal(project.packageManager, manager);
    assert.equal(project.mutationTarget.identity, JSON.stringify(['target', manager, targetRoot, lockfile, importer]));
    assert.equal(project.mutationTarget.target.lockfilePath, lockfile);
    assert.equal(project.lockfilePath, exists ? lockfile : null);
  };
  check(await load(), 'npm', member, 'package-lock.json', '.');
  await files(root, {
    'pnpm-workspace.yaml': 'packages:\n  - packages/*\n',
    'packages/app/package.json': manifest({ packageManager: 'npm@10.9.8' }),
    'packages/app/package-lock.json': '{"lockfileVersion":3}',
  });
  check(await load(), 'npm', member, 'package-lock.json', '.', true);
  await files(root, {
    'packages/app/package.json': manifest({ packageManager: 'pnpm@9.15.1' }),
    'pnpm-lock.yaml': 'lockfileVersion: 9\n',
  });
  await rm(path.join(member, 'package-lock.json'));
  check(await load(), 'pnpm', root, 'pnpm-lock.yaml', dir, true);
  await rm(path.join(root, 'pnpm-lock.yaml'));
  await files(root, {
    'package.json': manifest({ workspaces: ['packages/*'] }),
    'packages/app/package.json': manifest(),
  });
  check(await load(), 'npm', root, 'package-lock.json', dir);
});

test('misnamed .yml refusal retains its probe as the sole file dependency', async t => {
  const root = await tempDir(t);
  await files(root, { 'pnpm-workspace.yml': '', 'package.json': manifest() });
  const result = await resolveMutationTarget({ projectDir: root, folderPath: root, packageManager: 'pnpm' });
  assert.equal(result.refusal.code, 'LOCKFILE_UNDETERMINED');
  assert.deepEqual(projectInputs(result).filter(entry => entry.kind === 'file').map(({ path: file, status }) => [file, status]), [[path.join(root, 'pnpm-workspace.yml'), 'present']]);
});

test('unreadable membership input remains recorded on refusal', async t => {
  const root = await tempDir(t);
  await files(root, { 'packages/app/package.json': manifest() });
  await mkdir(path.join(root, 'packages/package.json'));
  const result = await resolveMutationTarget({ projectDir: path.join(root, 'packages/app'), folderPath: root, packageManager: 'npm' });
  assert.equal(result.refusal.code, 'LOCKFILE_UNDETERMINED');
  assert.equal(projectInputs(result).find(entry => entry.path === path.join(root, 'packages/package.json')).status, 'unreadable');
});

test('pnpmfile records list root before project and omit later safety configs after refusal', async t => {
  const root = await tempDir(t);
  const project = path.join(root, 'packages/app');
  await files(root, {
    'pnpm-workspace.yaml': 'packages:\n  - packages/*\n', 'packages/app/package.json': manifest(),
    'packages/app/.pnpmfile.mjs': '',
  });
  const result = await resolveMutationTarget({ projectDir: project, folderPath: root, packageManager: 'pnpm', environment: await environment(t) });
  assert.equal(result.refusal.code, 'PNPMFILE');
  const inputs = projectInputs(result);
  assert.deepEqual(inputs.filter(entry => entry.reason === 'pnpmfile').map(entry => [entry.path, entry.status]), [
    [path.join(root, '.pnpmfile.cjs'), 'absent'], [path.join(root, '.pnpmfile.mjs'), 'absent'],
    [path.join(project, '.pnpmfile.cjs'), 'absent'], [path.join(project, '.pnpmfile.mjs'), 'read'],
  ]);
  assert.ok(!inputs.some(entry => entry.reason === 'pnpm-config'));
});

test('pnpm records selected safety configs but leaves global configs and redirects outside this scope', async t => {
  const root = await tempDir(t);
  const env = await environment(t);
  const redirect = path.join(env.host, 'redirect.npmrc');
  await files(root, { 'package.json': manifest(), 'pnpm-workspace.yaml': '{}' });
  await files(env.homeDir, { '.npmrc': `userconfig=${redirect}\n` });
  await files(env.host, { 'redirect.npmrc': 'registry=https://redirect.example/\n' });
  const result = await resolveMutationTarget({ projectDir: root, folderPath: root, packageManager: 'pnpm', environment: env });
  assert.equal(result.ok, true);
  const inputs = projectInputs(result);
  assert.ok(inputs.some(entry => entry.path === path.join(root, 'package.json') && entry.reason === 'pnpm-config'));
  assert.ok(inputs.some(entry => entry.path === path.join(env.homeDir, '.npmrc') && entry.status === 'read'));
  assert.ok(inputs.some(entry => entry.path === path.join(root, '.npmrc') && entry.status === 'absent'));
  assert.ok(!inputs.some(entry => entry.path === redirect || entry.path.startsWith(env.nodePrefixes[0])));
  assert.ok(!inputs.some(entry => entry.path.includes('.config/pnpm')));
});


test('nested wrapped calls attach their own subtree while the outer invocation aggregates all probes', async () => {
  let inner;
  const outer = await recordProjectInputs(async () => {
    await observeLockfileSearch(['/outer/lock'], async () => []);
    inner = await recordProjectInputs(async () => {
      await observeProjectInput('/inner/config', 'registry', 'read', async () => 'inner');
      return {};
    });
    await observeProjectInput('/outer/config', 'registry', 'read', async () => 'outer');
    return {};
  });
  assert.deepEqual(projectInputs(inner).map(entry => entry.path), ['/inner/config']);
  assert.deepEqual(projectInputs(outer).map(entry => entry.path), ['/outer/lock', '/inner/config', '/outer/config']);
});

test('overlapping wrapped siblings have local slices and retain parent aggregation', async () => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  let a, b;
  const outer = await recordProjectInputs(async () => {
    [a, b] = await Promise.all([
      recordProjectInputs(async () => {
        await observeProjectInput('/a/start', 'registry', 'read', async () => 'a');
        await gate;
        await observeProjectInput('/a/end', 'registry', 'read', async () => 'a');
        return {};
      }),
      recordProjectInputs(async () => {
        await observeProjectInput('/b', 'registry', 'read', async () => 'b');
        release();
        return {};
      }),
    ]);
    return {};
  });
  assert.deepEqual(projectInputs(a).map(entry => entry.path), ['/a/start', '/a/end']);
  assert.deepEqual(projectInputs(b).map(entry => entry.path), ['/b']);
  assert.deepEqual(projectInputs(outer).map(entry => entry.path), ['/a/start', '/b', '/a/end']);
});

test('concurrent top-level wrapped calls and reused results keep invocation metadata isolated', async () => {
  const shared = Object.freeze({ ok: true });
  const results = await Promise.all(['/first', '/second'].map(file => recordProjectInputs(async () => {
    await observeProjectInput(file, 'registry', 'read', async () => file);
    return shared;
  })));
  const third = await recordProjectInputs(async () => {
    await observeProjectInput('/third', 'registry', 'read', async () => '');
    return shared;
  });
  assert.notEqual(results[0], results[1]);
  assert.notEqual(third, results[0]);
  assert.notEqual(third, results[1]);
  for (const [index, result] of [...results, third].entries()) {
    assert.deepEqual(result, { ok: true });
    assert.deepEqual(projectInputs(result).map(entry => entry.path), [['/first'], ['/second'], ['/third']][index]);
  }
});

test('returning a nested result also gives the outer invocation a separate metadata owner', async () => {
  let inner;
  const outer = await recordProjectInputs(async () => {
    await observeProjectInput('/outer', 'registry', 'read', async () => '');
    inner = await recordProjectInputs(async () => {
      await observeProjectInput('/inner', 'registry', 'read', async () => '');
      return { ok: true };
    });
    return inner;
  });
  assert.notEqual(inner, outer);
  assert.deepEqual(projectInputs(inner).map(entry => entry.path), ['/inner']);
  assert.deepEqual(projectInputs(outer).map(entry => entry.path), ['/outer', '/inner']);
});

test('first-probe symlink refusal retains its structural cause', async t => {
  const root = await tempDir(t);
  await files(root, { 'real/package.json': manifest() });
  const alias = path.join(root, 'alias');
  await symlink(path.join(root, 'real'), alias, 'junction');
  const result = await resolveMutationTarget({ projectDir: alias, folderPath: alias, packageManager: 'npm' });
  assert.equal(result.refusal.code, 'PATH_ESCAPES');
  assert.deepEqual(projectInputs(result), [{ path: alias, kind: 'structural', reason: 'structure', operation: 'probe', status: 'present' }]);
});

test('missing first structural probe retains an absent cause on graceful refusal', async t => {
  const root = path.join(await tempDir(t), 'missing');
  const result = await resolveMutationTarget({ projectDir: root, folderPath: root, packageManager: 'npm' });
  assert.equal(result.refusal.code, 'LOCKFILE_UNDETERMINED');
  assert.deepEqual(projectInputs(result), [{ path: root, kind: 'structural', reason: 'structure', operation: 'probe', status: 'absent' }]);
});
