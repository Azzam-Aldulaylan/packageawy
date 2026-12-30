import assert from 'node:assert/strict';
import { mkdir, symlink, unlink } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';

import { planExactFileWatches } from '../out/host/exactFileWatchPlan.js';
import { exactFileWatchMatcher } from '../out/host/platform/exactFileWatchMatcher.js';
import { files, tempDir } from './helpers/mutation-target-fixtures.mjs';

import { directory, file, sensitive, insensitive, input, scope, requestAt, fake } from './helpers/exact-watch-fixtures.mjs';

for (const [label, p, base] of [['POSIX', path.posix, '/home/dev'], ['Windows', path.win32, 'C:\\Users\\dev']]) {
  test(`${label} missing suffixes advance the frontier within the opened boundary`, async () => {
    const entries = { [p.dirname(base)]: directory, [base]: directory };
    const config = p.join(base, 'configs/nested/.npmrc');
    const system = fake(p, entries);
    let plan = await planExactFileWatches(input(config, config), scope(base), system);
    assert.equal(plan.complete, true);
    assert.deepEqual(plan.requests.map(request => request.parent), [base]);
    assert.deepEqual(requestAt(plan, base).files, []);
    assert.deepEqual(requestAt(plan, base).structuralPaths, [p.join(base, 'configs')]);
    assert.equal(system.probes.filter(file => file === base).length, 1);
    entries[p.join(base, 'configs')] = directory;
    plan = await planExactFileWatches(input(config), scope(base), fake(p, entries));
    assert.ok(requestAt(plan, p.join(base, 'configs')).structuralPaths.includes(p.join(base, 'configs/nested')));
    entries[p.join(base, 'configs/nested')] = directory;
    plan = await planExactFileWatches(input(config), scope(base), fake(p, entries));
    assert.deepEqual(requestAt(plan, p.join(base, 'configs/nested')).files, [config]);
    assert.equal(plan.complete, true);
    for (const request of plan.requests) {
      assert.equal(request.pattern, '*');
      assert.equal(request.recursive, false);
      assert.notEqual(request.parent, p.parse(request.parent).root);
      assert.ok(!request.structuralPaths.includes(base));
    }
  });
}

test('opened and home inputs are complete without protecting either boundary replacement', async () => {
  const system = fake(path.posix, { '/Users': directory, '/Users/dev': directory, '/Users/dev/project': directory });
  const plan = await planExactFileWatches(input('/Users/dev/project/.npmrc', '/Users/dev/.npmrc'), scope('/Users/dev/project', '/Users/dev'), system);
  assert.equal(plan.complete, true);
  assert.deepEqual(plan.requests.map(request => request.parent), ['/Users/dev/project', '/Users/dev']);
  assert.deepEqual(plan.requests.flatMap(request => request.structuralPaths), ['/Users/dev/project/.npmrc', '/Users/dev/.npmrc']);
});

for (const [label, p, root] of [['POSIX', path.posix, '/'], ['Windows', path.win32, 'C:\\'], ['UNC', path.win32, '\\\\server\\share\\']]) {
  for (const boundary of [p.join(root, 'project'), p.join(root, 'Users/dev/project')]) {
    for (const owner of ['opened folder', 'home']) {
      for (const state of ['missing', 'non-directory']) {
        const frontiers = [boundary, ...(p.dirname(boundary) === root ? [] : [p.dirname(boundary)])];
        for (const frontier of frontiers) {
          test(`${label} ${owner} ${boundary} leaves ${state} frontier ${frontier} to lifecycle revalidation`, async () => {
            const entries = {};
            for (let ancestor = p.dirname(frontier); ancestor !== root; ancestor = p.dirname(ancestor)) entries[ancestor] = directory;
            if (state === 'non-directory') entries[frontier] = file;
            const target = p.join(boundary, owner === 'home' ? '.npmrc' : 'config/.npmrc');
            const watchScope = owner === 'home' ? scope(p.join(root, 'opened'), boundary) : scope(boundary);
            let plan = await planExactFileWatches(input(target), watchScope, fake(p, entries));
            assert.equal(plan.complete, true);
            assert.deepEqual(plan.incomplete, []);
            assert.deepEqual(plan.requests, []);

            // Lifecycle revalidation may advance into the boundary, never watch its creation/replacement.
            for (let ancestor = boundary; ancestor !== root; ancestor = p.dirname(ancestor)) entries[ancestor] = directory;
            plan = await planExactFileWatches(input(target), watchScope, fake(p, entries));
            assert.equal(plan.complete, true);
            assert.deepEqual(plan.requests.map(request => request.parent), [boundary]);
            assert.deepEqual(plan.requests[0].structuralPaths, [p.join(boundary, owner === 'home' ? '.npmrc' : 'config')]);
          });
        }
      }
    }
  }
}

test('ancestor membership inputs get exact watches without protecting their ancestors', async () => {
  const plan = await planExactFileWatches(input('/home/package.json', '/home/dev/package.json'), scope('/home/dev/project'), fake(path.posix, { '/home': directory, '/home/dev': directory }));
  assert.equal(plan.complete, true);
  assert.deepEqual(plan.requests.map(({ parent, structuralPaths }) => [parent, structuralPaths]), [
    ['/home', ['/home/package.json']], ['/home/dev', ['/home/dev/package.json']],
  ]);
});

for (const [label, p, root] of [['POSIX', path.posix, '/'], ['Windows', path.win32, 'C:\\'], ['UNC', path.win32, '\\\\server\\share\\']]) {
  for (const owner of ['opened folder', 'home']) {
    for (const state of ['missing', 'non-directory']) {
      for (const route of ['absolute', 'relative', 'leaving-boundary']) {
        test(`${label} ${owner} watches a ${state} external frontier in a ${route} link target with dots`, async () => {
          const boundary = p.join(root, 'project');
          const external = p.join(root, 'external');
          const gate = p.join(external, 'gate');
          const config = p.join(boundary, '.npmrc');
          const prefix = route === 'relative' ? '..' : route === 'leaving-boundary' ? boundary + p.sep + '..' : root.slice(0, -1);
          const leaf = owner === 'home' ? '.npmrc' : 'settings.npmrc';
          // Windows collapses dots during reparse. Keep the gate in its normalized target.
          const tail = p === path.win32 ? ['external', 'gate', 'unused', '..', leaf]
            : ['external', 'gate', '..', '..', 'project', leaf];
          const destination = prefix + p.sep + tail.join(p.sep);
          const entries = { [boundary]: directory, [external]: directory, [config]: destination };
          if (state === 'non-directory') entries[gate] = file;
          const watchScope = owner === 'home' ? scope(p.join(root, 'opened'), boundary) : scope(boundary);
          const plan = await planExactFileWatches(input(config), watchScope, fake(p, entries));
          assert.equal(plan.complete, false);
          assert.deepEqual(plan.incomplete, [{ path: external, reason: 'root' }]);
          assert.deepEqual(requestAt(plan, external).structuralPaths, [gate]);
          assert.deepEqual(requestAt(plan, external).files, []);
          assert.deepEqual(requestAt(plan, boundary).files, [config]);
          const matchers = JSON.parse(JSON.stringify(plan.requests)).map(request => exactFileWatchMatcher(request, p));
          const accepts = event => matchers.some(match => match(event));
          for (const kind of ['create', 'delete', 'move', 'rename']) {
            assert.equal(accepts({ kind, path: gate, oldPath: p.join(external, 'away') }), true, kind);
            if (kind === 'move' || kind === 'rename') {
              assert.equal(accepts({ kind, path: p.join(external, 'away'), oldPath: gate }), true, kind);
            }
            assert.equal(accepts({ kind, path: boundary, oldPath: root }), false, kind);
          }
          assert.equal(accepts({ kind: 'change', path: gate }), false);
          assert.equal(accepts({ kind: 'create', path: gate + '-other' }), false);
        });
      }
    }
  }
}

test('literal glob characters and shared parents retain exact inputs', async () => {
  const base = '/home/a[1]*?{x},';
  const targets = [`${base}/.npmrc`, `${base}/bun.lock`];
  const plan = await planExactFileWatches(input(...targets), scope(base), fake(path.posix, { '/home': directory, [base]: directory }));
  assert.deepEqual(requestAt(plan, base).files, targets);
  assert.equal(plan.requests.length, 1);
  assert.equal(plan.complete, true);
});

test('a symlink traversed after leaving the boundary retains its retarget watch', async () => {
  const plan = await planExactFileWatches(input('/project/.npmrc'), scope('/project'), fake(path.posix, {
    '/project': directory, '/external': directory, '/external/real': directory,
    '/project/.npmrc': '/project/../external/gate/../../project/settings.npmrc',
    '/external/gate': '/external/real',
  }));
  assert.equal(plan.complete, false);
  assert.deepEqual(plan.incomplete, [{ path: '/external', reason: 'root' }]);
  assert.deepEqual(requestAt(plan, '/external').files, ['/external/gate']);
  assert.equal(exactFileWatchMatcher(requestAt(plan, '/external'), path.posix)({ kind: 'change', path: '/external/gate' }), true);
  assert.ok(requestAt(plan, '/project').files.includes('/project/settings.npmrc'));
});

for (const [p, root] of [[path.posix, '/'], [path.win32, 'C:\\'], [path.win32, '\\\\server\\share\\']]) {
  test(`root itself is refused at ${root} while local immediate files are permitted`, async () => {
    const system = fake(p, {});
    const plan = await planExactFileWatches(input(root, p.join(root, 'package.json')), scope(p.join(root, 'project')), system);
    assert.equal(plan.requests.length, root.startsWith('\\\\') ? 0 : 1);
    assert.equal(plan.complete, false);
    assert.ok(plan.incomplete.every(entry => entry.reason === 'root'));
    assert.ok(!system.probes.includes(root));
  });
}

test('UNC share descendants need no share-root watch when the opened folder is the boundary', async () => {
  const p = path.win32;
  const parent = '\\\\server\\share\\home';
  const plan = await planExactFileWatches(input(p.join(parent, '.npmrc')), scope(parent), fake(p, { [parent]: directory }));
  assert.deepEqual(requestAt(plan, parent).files, [p.join(parent, '.npmrc')]);
  assert.equal(plan.complete, true);
});

for (const [p, base, name, policy] of [[path.posix, '/home', 'node_modules', sensitive], [path.win32, 'C:\\Users', 'NODE_MODULES', insensitive]]) {
  test(`excluded ${name} frontier with ${p.sep} paths is incomplete without probing it`, async () => {
    const blocked = p.join(base, name);
    const system = fake(p, { [base]: directory, [blocked]: directory }, policy);
    const plan = await planExactFileWatches(input(p.join(blocked, 'package/.npmrc')), scope(base, base, policy), system);
    assert.equal(plan.complete, false);
    assert.ok(plan.incomplete.some(entry => entry.reason === 'node_modules'));
    assert.ok(plan.requests.every(request => !request.parent.includes(name)));
    assert.ok(!system.probes.includes(blocked));
    assert.ok(requestAt(plan, base).structuralPaths.includes(blocked));
  });
}

test('unreadable structural frontier inside the boundary is incomplete', async () => {
  const denied = Object.assign(new Error('denied'), { code: 'EACCES' });
  const plan = await planExactFileWatches(input('/home/dev/config/.npmrc'), scope('/home/dev'), fake(path.posix, {
    '/home': directory, '/home/dev': directory, '/home/dev/config': denied,
  }));
  assert.equal(plan.complete, false);
  assert.deepEqual(plan.incomplete, [{ path: '/home/dev/config', reason: 'unreadable' }]);
  assert.deepEqual(requestAt(plan, '/home/dev').files, []);
  assert.ok(!requestAt(plan, '/home/dev/config'));
});

test('a non-directory frontier gets a planned replacement identity', async () => {
  const plan = await planExactFileWatches(input('/home/dev/config/.npmrc'), scope('/home/dev'), fake(path.posix, {
    '/home': directory, '/home/dev': directory, '/home/dev/config': file,
  }));
  assert.equal(plan.complete, true);
  assert.deepEqual(requestAt(plan, '/home/dev').structuralPaths, ['/home/dev/config']);
  assert.ok(!requestAt(plan, '/home/dev/config'));
});

test('structural dependency plans contain replacement paths and no content identities', async () => {
  const plan = await planExactFileWatches([
    { path: '/home/dev', kind: 'structural' }, { path: '/home/dev/project', kind: 'structural' },
  ], scope('/home/dev'), fake(path.posix, { '/home': directory, '/home/dev': directory, '/home/dev/project': directory }));
  assert.equal(plan.complete, true);
  assert.deepEqual(plan.requests.map(({ files, structuralPaths }) => [files, structuralPaths]), [[[], ['/home/dev/project']]]);
});

test('symlink chains retain each entry and report excluded outside ancestor protection', async () => {
  const plan = await planExactFileWatches(input('/home/dev/config/.npmrc'), scope('/home/dev'), fake(path.posix, {
    '/home': directory, '/home/dev': directory, '/home/dev/config': '../../links/config',
    '/links': directory, '/links/config': '../actual', '/actual': directory, '/actual/.npmrc': file,
  }));
  assert.equal(plan.complete, false);
  assert.deepEqual(plan.incomplete, [{ path: '/links', reason: 'root' }, { path: '/actual', reason: 'root' }]);
  assert.deepEqual(plan.identities.filter(identity => identity.kind === 'symlink').map(identity => identity.path), ['/home/dev/config', '/links/config']);
  assert.deepEqual(requestAt(plan, '/actual').files, ['/actual/.npmrc']);
  assert.ok(requestAt(plan, '/home/dev').files.includes('/home/dev/config'));
});

test('dangling outside targets needing an excluded root frontier are incomplete', async () => {
  const plan = await planExactFileWatches(input('/home/dev/.npmrc'), scope('/home/dev'), fake(path.posix, {
    '/home': directory, '/home/dev': directory, '/home/dev/.npmrc': '../../missing/deep/config',
  }));
  assert.deepEqual(requestAt(plan, '/home/dev').files, ['/home/dev/.npmrc']);
  assert.ok(plan.incomplete.some(entry => entry.path === '/missing' && entry.reason === 'root'));
});

test('symlink targets respect root and node_modules exclusions and bound cycles', async () => {
  const system = fake(path.posix, { '/home': directory, '/home/root': '/', '/home/deps': '/home/node_modules', '/home/a': 'b', '/home/b': 'a' });
  const plan = await planExactFileWatches(input('/home/root/.npmrc', '/home/deps/package/config', '/home/a/config'), scope('/home'), system);
  assert.equal(plan.complete, false);
  for (const reason of ['node_modules', 'symlink-cycle']) assert.ok(plan.incomplete.some(entry => entry.reason === reason), reason);
  assert.deepEqual(requestAt(plan, '/').files, ['/.npmrc']);
  assert.ok(plan.requests.every(request => !request.parent.includes('node_modules')));
  assert.ok(system.probes.length < 20);
});

for (const policy of [sensitive, insensitive]) {
  for (const [label, p, base] of [['macOS', path.posix, '/Users/dev'], ['Windows', path.win32, 'C:\\Users\\dev']]) {
    test(`${label} planner deduplication follows explicit ${policy()} filesystem policy`, async () => {
      const targets = [p.join(base, '.npmrc'), p.join(base.toUpperCase(), '.NPMRC')];
      const entries = { [p.dirname(base)]: directory, [base]: directory, [p.dirname(base.toUpperCase())]: directory, [base.toUpperCase()]: directory };
      const plan = await planExactFileWatches(input(...targets), scope(base, base, policy), fake(p, entries, policy));
      assert.equal(plan.requests.length, policy() === 'insensitive' ? 1 : 3);
      assert.equal(plan.requests.flatMap(request => request.files).length, policy() === 'insensitive' ? 1 : 2);
      assert.ok(plan.requests.every(request => request.caseSensitivity === policy()));
    });
  }
}

test('Windows junction target and lexical entry have exact watches on their respective volumes', async () => {
  const system = fake(path.win32, { 'C:\\Users': directory, 'C:\\Users\\dev': directory, 'C:\\Users\\dev\\config': 'D:\\settings', 'D:\\settings': directory });
  const plan = await planExactFileWatches(input('C:\\Users\\dev\\config\\.npmrc'), scope('C:\\Users\\dev'), system);
  assert.equal(plan.complete, false);
  assert.deepEqual(plan.incomplete, [{ path: 'D:\\settings', reason: 'root' }]);
  assert.deepEqual(requestAt(plan, 'D:\\settings').files, ['D:\\settings\\.npmrc']);
  assert.ok(requestAt(plan, 'C:\\Users\\dev').files.includes('C:\\Users\\dev\\config'));
});

test('real symlink retargeting replans physical descendants below the canonical opened boundary', async t => {
  const root = await tempDir(t);
  await files(root, { 'a/.npmrc': '', 'b/.npmrc': '' });
  await mkdir(path.join(root, 'links'));
  const alias = path.join(root, 'links/config');
  await symlink(path.join(root, 'a'), alias, 'junction');
  const first = await planExactFileWatches(input(path.join(alias, '.npmrc')), scope(root));
  await unlink(alias);
  await symlink(path.join(root, 'b'), alias, 'junction');
  const second = await planExactFileWatches(input(path.join(alias, '.npmrc')), scope(root));
  assert.equal(first.complete, true);
  assert.equal(second.complete, true);
  assert.ok(requestAt(first, path.join(root, 'a')));
  assert.ok(!requestAt(second, path.join(root, 'a')));
  assert.ok(requestAt(second, path.join(root, 'b')));
  assert.ok(second.requests.every(request => request.parent.startsWith(root)));
});

test('a symlink above the opened boundary uses its physical boundary without requiring a root watch', async t => {
  const root = await tempDir(t);
  await files(root, { 'real/project/config/.npmrc': '' });
  await symlink(path.join(root, 'real'), path.join(root, 'alias'), 'junction');
  const folder = path.join(root, 'alias/project');
  const plan = await planExactFileWatches(input(path.join(folder, 'config/.npmrc')), scope(folder, path.join(root, 'home')));
  assert.equal(plan.complete, true);
  assert.ok(plan.requests.every(request => request.parent.startsWith(path.join(root, 'real/project'))));
});

// Windows reparses relative link targets after collapsing their dot segments.
test('POSIX dot segments in symlink targets resolve after the preceding symlink', { skip: process.platform === 'win32' }, async t => {
  const root = await tempDir(t);
  await files(root, { 'real/nested/placeholder': '', 'real/.npmrc': '', 'links/.npmrc': '' });
  await symlink(path.join(root, 'real/nested'), path.join(root, 'links/alias'), 'junction');
  await symlink('links/alias/../.npmrc', path.join(root, 'config'), 'file');
  for (const extra of [false, true]) {
    const inputs = input(path.join(root, 'config'), ...(extra ? [path.join(root, 'links/.npmrc')] : []));
    const plan = await planExactFileWatches(inputs, scope(root));
    assert.equal(plan.complete, true);
    assert.ok(requestAt(plan, path.join(root, 'real')).files.includes(path.join(root, 'real/.npmrc')));
    assert.ok(requestAt(plan, path.join(root, 'links')).structuralPaths.includes(path.join(root, 'links/alias')));
    assert.equal(requestAt(plan, path.join(root, 'links')).files.includes(path.join(root, 'links/.npmrc')), extra);
  }
});


test('POSIX symlink traversal dots do not create a false cycle with the lexical input', { skip: process.platform === 'win32' }, async t => {
  const root = await tempDir(t);
  await files(root, { 'real/nested/placeholder': '', 'real/config': '' });
  await symlink(path.join(root, 'real/nested'), path.join(root, 'alias'), 'junction');
  await symlink('alias/../config', path.join(root, 'config'), 'file');
  const plan = await planExactFileWatches(input(path.join(root, 'config')), scope(root));
  assert.equal(plan.complete, true);
  assert.ok(requestAt(plan, root).files.includes(path.join(root, 'alias')));
  assert.ok(requestAt(plan, path.join(root, 'real')).files.includes(path.join(root, 'real/config')));
});

test('Windows link traversal collapses dots before following the next link', async () => {
  const p = path.win32;
  const root = 'C:\\work';
  const name = suffix => p.join(root, suffix);
  const config = name('config');
  const target = name('links/.npmrc');
  const entries = { [root]: directory, [name('links')]: directory, [target]: file,
    [name('links/alias')]: name('real/nested'), [name('real')]: directory, [name('real/nested')]: directory,
    [name('real/.npmrc')]: file, [config]: 'links\\alias\\..\\.npmrc' };
  const system = fake(p, entries);
  system.realpath = async file => file === config ? target : file;
  const plan = await planExactFileWatches(input(config), scope(root), system);
  assert.equal(plan.complete, true);
  assert.deepEqual(requestAt(plan, name('links')).files, [target]);
  assert.ok(!plan.requests.some(request => request.structuralPaths.includes(name('links/alias'))));
  assert.ok(!requestAt(plan, name('real')));

  entries[config] = 'alias\\..\\config';
  entries[name('alias')] = name('real/nested');
  entries[name('real/config')] = file;
  system.realpath = async file => {
    if (file === config) throw Object.assign(new Error('link cycle'), { code: 'ELOOP' });
    return file;
  };
  const cycle = await planExactFileWatches(input(config), scope(root), system);
  assert.equal(cycle.complete, false);
  assert.deepEqual(cycle.incomplete, [{ path: config, reason: 'symlink-cycle' }]);
  assert.deepEqual(requestAt(cycle, root).files, [config]);
  assert.ok(!requestAt(cycle, name('real')));
});

test('POSIX boundary names ending in a literal backslash retain descendant protection', async () => {
  const base = '/home/dev\\';
  const plan = await planExactFileWatches(input(`${base}/config/.npmrc`), scope(base), fake(path.posix, {
    '/home': directory, [base]: directory, [`${base}/config`]: directory,
  }));
  assert.equal(plan.complete, true);
  assert.deepEqual(requestAt(plan, base).structuralPaths, [`${base}/config`]);
});


test('canonical spelling and differently cased lexical inputs share one insensitive watch request', async () => {
  const p = path.win32;
  const system = fake(p, { 'C:\\Users': directory, 'C:\\Users\\dev': directory }, insensitive);
  system.realpath = async name => name.replace('users', 'Users');
  const plan = await planExactFileWatches(input('C:\\users\\dev\\.npmrc'), scope('C:\\users\\dev', 'C:\\users\\dev', insensitive), system);
  assert.equal(plan.complete, true);
  assert.equal(plan.requests.length, 1);
  assert.equal(plan.requests[0].files.length, 1);
  assert.ok(plan.identities.some(identity => identity.kind === 'lexical' && identity.path.includes('users')));
  assert.ok(plan.identities.some(identity => identity.kind === 'target' && identity.path.includes('Users')));
});

test('an aliased home protects the link and leaves its physical boundary lifecycle owned', async t => {
  const root = await tempDir(t);
  await files(root, { 'real-home/.npmrc': '', 'project/package.json': '{}' });
  await symlink(path.join(root, 'real-home'), path.join(root, 'home'), 'junction');
  const plan = await planExactFileWatches(input(path.join(root, 'home/.npmrc')), scope(path.join(root, 'project'), path.join(root, 'home')));
  assert.equal(plan.complete, true);
  assert.deepEqual(plan.requests.map(request => request.parent), [root, path.join(root, 'real-home')]);
  assert.deepEqual(requestAt(plan, root).files, [path.join(root, 'home')]);
  assert.deepEqual(requestAt(plan, path.join(root, 'real-home')).structuralPaths, [path.join(root, 'real-home/.npmrc')]);
});

test('physical target requests carry their own volume case policy', async () => {
  const policy = file => file.startsWith('D:') ? 'sensitive' : 'insensitive';
  const system = fake(path.win32, {
    'C:\\Users': directory, 'C:\\Users\\dev': directory, 'C:\\Users\\dev\\config': 'D:\\settings', 'D:\\settings': directory,
  }, policy);
  const plan = await planExactFileWatches(input('C:\\Users\\dev\\config\\.npmrc'), scope('C:\\Users\\dev', 'C:\\Users\\dev', policy), system);
  assert.equal(plan.complete, false);
  assert.deepEqual(plan.incomplete, [{ path: 'D:\\settings', reason: 'root' }]);
  assert.equal(requestAt(plan, 'C:\\Users\\dev').caseSensitivity, 'insensitive');
  assert.equal(requestAt(plan, 'D:\\settings').caseSensitivity, 'sensitive');
});

for (const home of ['/users/me', '/users/me/profile']) {
  test(`home reached through ${home} protects retargeting its traversed link`, async () => {
    const entries = { '/work': directory, '/users': directory, '/users/me': '/homes/first',
      '/homes': directory, '/homes/first': directory, '/homes/second': directory,
      '/homes/first/profile': directory, '/homes/second/profile': directory };
    const system = fake(path.posix, entries);
    system.realpath = async name => name.replace('/users/me', entries['/users/me']);
    const watchScope = scope('/work', home);
    const before = await planExactFileWatches(input(`${home}/.npmrc`), watchScope, system);
    assert.equal(before.complete, true);
    const request = requestAt(before, '/users');
    assert.deepEqual(request.files, ['/users/me']);
    assert.equal(exactFileWatchMatcher(request, path.posix)({ kind: 'change', path: '/users/me' }), true);
    entries['/users/me'] = '/homes/second';
    const after = await planExactFileWatches(input(`${home}/.npmrc`), watchScope, system);
    assert.equal(after.complete, true);
    assert.ok(after.requests.some(request => request.files.includes(home.replace('/users/me', '/homes/second') + '/.npmrc')));
    assert.ok(!after.requests.some(request => request.files.includes(home.replace('/users/me', '/homes/first') + '/.npmrc')));
  });
}

test('a home symlink requiring a filesystem root watch reports incomplete coverage', async () => {
  const plan = await planExactFileWatches(input('/me/.npmrc'), scope('/work', '/me'), fake(path.posix, {
    '/work': directory, '/me': '/homes/first', '/homes': directory, '/homes/first': directory,
  }));
  assert.equal(plan.complete, false);
  assert.ok(plan.incomplete.some(entry => entry.path === '/me' && entry.reason === 'root'));
});
