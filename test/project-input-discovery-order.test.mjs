import assert from 'node:assert/strict';
import fs from 'node:fs';
import io from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { homedir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { resolveMutationTarget } from '../out/host/mutationTarget.js';
import { ProjectInputRecorder, projectInputs } from '../out/host/projectInputDependencies.js';
import { fixture as swapFixture, planFor } from './helpers/exact-watch-swap-fixtures.mjs';
import { loadProject } from '../out/host/projectResolution.js';

const missing = () => Object.assign(new Error('missing'), { code: 'ENOENT' });
const root = path.resolve('input-order-fixture');
const project = path.join(root, 'packages/app');
const home = homedir();
const stat = { isDirectory: () => true, isSymbolicLink: () => false, isFile: () => true };
const manifest = extra => JSON.stringify({ name: 'fixture', version: '1.0.0', ...extra });

function patch(t, object, method, value) {
  const original = object[method];
  object[method] = value;
  syncBuiltinESMExports();
  t.after(() => { object[method] = original; syncBuiltinESMExports(); });
}

function fixture(t, manager = 'npm', options = {}) {
  const lock = manager === 'npm' ? 'package-lock.json' : 'pnpm-lock.yaml';
  const content = new Map([
    [path.join(project, 'package.json'), manifest({ packageManager: `${manager}@10.0.0` })],
    [path.join(root, 'package.json'), manifest({ private: true, workspaces: ['packages/*'] })],
    [path.join(root, 'pnpm-workspace.yaml'), 'packages:\n  - packages/*\n'],
    [path.join(root, lock), manager === 'npm' ? '{"lockfileVersion":3}' : 'lockfileVersion: 9'],
    [path.join(project, '.npmrc'), 'registry=https://member.example/\n'],
    [path.join(root, '.npmrc'), 'registry=https://root.example/\n'],
    [path.join(home, '.npmrc'), 'registry=https://home.example/\n'],
  ]);
  const calls = [];
  patch(t, io, 'readFile', file => {
    calls.push(['read', file]);
    options.onRead?.(file, content);
    if (file === options.failRead) throw options.error;
    if (file === options.pnpmfile) return Promise.resolve('');
    return content.has(file) ? Promise.resolve(content.get(file)) : Promise.reject(missing());
  });
  patch(t, io, 'stat', file => {
    calls.push(['lockfile', file]);
    if (file === options.failLockfile) throw options.error;
    return content.has(file) ? Promise.resolve(stat) : Promise.reject(missing());
  });
  patch(t, io, 'lstat', file => {
    calls.push(['probe', file]);
    if (file === options.failProbe) throw options.error;
    if ([root, path.join(root, 'packages'), project, path.join(root, lock)].includes(file)) return Promise.resolve(stat);
    return Promise.reject(missing());
  });
  patch(t, fs.realpath, 'native', (file, callback) => {
    calls.push(['canonical', file]);
    if (file === options.failCanonical) callback(options.error);
    else callback(null, file);
  });
  const platform = {
    getSetting: (_key, fallback) => fallback,
    isWorkspaceTrusted: () => true,
    findFiles: async () => { calls.push(['search', root]); return [path.join(root, lock)]; },
  };
  const candidate = { folder: { id: 'fixture', name: 'fixture', path: root }, dir: 'packages/app', manifestPath: 'packages/app/package.json' };
  const environment = { env: {}, homeDir: home, platform: 'linux', nodePrefixes: [] };
  return { calls, load: (strict = false) => loadProject(platform, candidate, undefined, environment, strict) };
}

const lockfileOrder = [project, path.join(root, 'packages'), root].flatMap(dir =>
  ['package-lock.json', 'npm-shrinkwrap.json', 'pnpm-lock.yaml', 'yarn.lock', 'bun.lock', 'bun.lockb']
    .map(name => ['lockfile', path.join(dir, name)]));
const structuralOrder = [
  ['probe', root], ['probe', path.join(root, 'packages')], ['probe', project],
  ['canonical', root], ['canonical', project],
];
const registryOrder = [project, root, home].map(dir => ['read', path.join(dir, '.npmrc')]);
const pnpmMembershipOrder = [project, path.join(root, 'packages'), root].flatMap(dir => [
  ['probe', path.join(dir, 'pnpm-workspace.yml')], ['read', path.join(dir, 'pnpm-workspace.yaml')],
]);
const pnpmfileOrder = [root, project].flatMap(dir => ['.pnpmfile.cjs', '.pnpmfile.mjs'].map(name => ['read', path.join(dir, name)]));

for (const name of ['yarn.lock', 'bun.lock', 'bun.lockb', 'package-lock.json', 'pnpm-lock.yaml']) {
  for (const strict of [false, true]) {
    for (const code of ['EIO', 'EACCES']) {
      test(`${name} ${code} probe rejects ${strict ? 'strict' : 'ordinary'} loading and records unreadable evidence`, async t => {
        const failed = path.join(root, name);
        const error = Object.assign(new Error('lockfile probe failed'), { code });
        const f = fixture(t, 'npm', { failLockfile: failed, error });
        const recorder = new ProjectInputRecorder();
        await assert.rejects(recorder.run(() => f.load(strict)), cause => cause === error);
        assert.equal(recorder.snapshot().find(entry => entry.path === failed).status, 'unreadable');
        assert.equal(f.calls.some(([operation]) => operation === 'probe'), false);
      });
    }
  }
}

for (const manager of ['npm', 'pnpm']) {
  test(`${manager} member load invokes discovery I/O in the expected order`, async t => {
    const f = fixture(t, manager);
    const result = await f.load();
    const safetyOrder = manager === 'npm' ? [
      ['read', path.join(root, 'packages/package.json')], ['read', path.join(root, 'package.json')],
      ['probe', path.join(root, 'npm-shrinkwrap.json')], ['probe', path.join(root, 'package-lock.json')],
    ] : [
      ...pnpmMembershipOrder, ['probe', path.join(root, 'pnpm-lock.yaml')], ...pnpmfileOrder,
      ['read', path.join(root, 'package.json')],
      ...[project, root, home].map(dir => ['read', path.join(dir, '.npmrc')]),
      ['read', path.join(home, '.config/pnpm/rc')], ['read', path.join(home, '.config/pnpm/config.yaml')],
    ];
    assert.equal(result.mutationTarget.ok, true);
    assert.equal(result.registry, 'https://member.example/');
    assert.deepEqual(f.calls, [
      ['read', path.join(project, 'package.json')], ...lockfileOrder, ...structuralOrder, ...safetyOrder,
      ['read', path.join(root, manager === 'npm' ? 'package-lock.json' : 'pnpm-lock.yaml')], ...registryOrder,
    ]);
  });
}

test('pnpmfile refusal stops safety discovery I/O before manifest and config reads', async t => {
  const last = path.join(project, '.pnpmfile.mjs');
  const f = fixture(t, 'pnpm', { pnpmfile: last });
  const result = await f.load();
  assert.equal(result.mutationTarget.refusal.code, 'PNPMFILE');
  assert.deepEqual(f.calls, [
    ['read', path.join(project, 'package.json')], ...lockfileOrder, ...structuralOrder, ...pnpmMembershipOrder,
    ['probe', path.join(root, 'pnpm-lock.yaml')], ...pnpmfileOrder,
    ['read', path.join(root, 'pnpm-lock.yaml')], ...registryOrder,
  ]);
});

for (const code of ['EIO', 'ENOENT']) {
  for (const strict of [false, true]) {
    test(`synchronous registry ${code} keeps ${strict ? 'strict' : 'graceful'} error and I/O short-circuit behavior`, async t => {
      const error = Object.assign(new Error('read failed'), { code });
      const failed = path.join(project, '.npmrc');
      const f = fixture(t, 'npm', { failRead: failed, error });
      const recorder = new ProjectInputRecorder();
      if (strict && code === 'EIO') {
        await assert.rejects(recorder.run(() => f.load(strict)), cause => cause === error);
        assert.deepEqual(f.calls.at(-1), ['read', failed]);
        assert.ok(!f.calls.some(([operation, file]) => operation === 'read' && file === path.join(home, '.npmrc')));
      } else {
        const result = await recorder.run(() => f.load(strict));
        assert.equal(result.registry, 'https://root.example/');
        assert.deepEqual(f.calls.slice(-3), registryOrder);
      }
      const entry = recorder.snapshot().find(entry => entry.path === failed);
      assert.equal(entry.status, code === 'ENOENT' ? 'absent' : 'unreadable');
    });
  }
}

for (const strict of [false, true]) {
  test(`unreadable first structural probe is recorded before ${strict ? 'strict rejection' : 'graceful refusal'}`, async t => {
    const error = Object.assign(new Error('denied'), { code: 'EACCES' });
    const recorder = new ProjectInputRecorder();
    patch(t, io, 'stat', file => {
    calls.push(['lockfile', file]);
    return content.has(file) ? Promise.resolve(stat) : Promise.reject(missing());
  });
  patch(t, io, 'lstat', file => {
      assert.equal(file, root);
      assert.deepEqual(recorder.snapshot(), [{ path: root, kind: 'structural', reason: 'structure', operation: 'probe', status: 'pending' }]);
      throw error;
    });
    const work = () => resolveMutationTarget({ projectDir: root, folderPath: root, packageManager: 'npm', throwOnUnexpectedError: strict });
    if (strict) await assert.rejects(recorder.run(work), cause => cause === error);
    else {
      const result = await recorder.run(work);
      assert.equal(result.refusal.code, 'LOCKFILE_UNDETERMINED');
      assert.deepEqual(projectInputs(result), recorder.snapshot());
    }
    assert.equal(recorder.snapshot()[0].status, 'unreadable');
  });
}

test('a failed early canonical probe is retained and stops membership I/O', async t => {
  const error = Object.assign(new Error('denied'), { code: 'EACCES' });
  const f = fixture(t, 'npm', { failCanonical: root, error });
  const result = await f.load();
  assert.equal(result.mutationTarget.refusal.code, 'LOCKFILE_UNDETERMINED');
  assert.ok(projectInputs(result.mutationTarget).some(entry => entry.path === root && entry.kind === 'structural' && entry.status === 'unreadable'));
  assert.ok(!f.calls.some(([operation, file]) => operation === 'read' && file === path.join(root, 'packages/package.json')));
});


test('selected npm member manifest is signed and watched without changing discovery reads', async t => {
  let reads = 0;
  const selected = path.join(project, 'package.json');
  const f = fixture(t, 'npm', { onRead(file, content) {
    if (file === selected && ++reads >= 3) content.set(selected, manifest({ description: 'changed at validation' }));
  } });
  const planned = [];
  const swap = swapFixture();
  swap.makePlan = inputs => {
    const entry = inputs.find(entry => entry.path === selected);
    assert.equal(entry.reason, 'manifest');
    assert.equal(entry.status, 'read');
    assert.match(entry.signature, /^[a-f0-9]{64}$/);
    planned.push(entry.signature);
    return planFor([selected]);
  };
  const result = await swap.commit({ discover: () => f.load() });
  assert.equal(result.rounds, 2);
  assert.equal(reads, 5);
  assert.notEqual(planned[1], planned[2]);
  assert.equal(JSON.parse(result.snapshot.manifestText).description, 'changed at validation');
  assert.deepEqual(swap.registrations[0].request.files, [selected]);
  assert.equal(f.calls.filter(([operation, file]) => operation === 'read' && file === selected).length, reads);
  swap.swapper.dispose();
});

for (const error of [missing(), new SyntaxError('invalid manifest'), Error('unexpected manifest failure')]) {
  test(`selected manifest failed read records ${error.message} and preserves the cause`, async t => {
    const selected = path.join(project, 'package.json');
    const f = fixture(t, 'npm', { failRead: selected, error });
    const recorder = new ProjectInputRecorder();
    await assert.rejects(recorder.run(() => f.load()), cause => cause === error);
    assert.deepEqual(f.calls, [['read', selected]]);
    assert.deepEqual(recorder.snapshot(), [{ path: selected, kind: 'file', reason: 'manifest', operation: 'read',
      status: error.code === 'ENOENT' ? 'absent' : 'unreadable' }]);
  });
}
