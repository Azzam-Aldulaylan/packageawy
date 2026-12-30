import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';

import { exactFileWatchMatcher } from '../out/host/platform/exactFileWatchMatcher.js';
import { planExactFileWatches } from '../out/host/exactFileWatchPlan.js';

const request = {
  parent: '/home/dev', pattern: '*', recursive: false, caseSensitivity: 'sensitive',
  files: ['/home/dev/.npmrc'], structuralPaths: ['/home/dev', '/home/dev/.npmrc', '/home/dev/missing'],
};
const matches = exactFileWatchMatcher(request, path.posix);
const event = (kind, path, oldPath) => kind === 'move' || kind === 'rename' ? { kind, path, oldPath } : { kind, path };

test('ordinary changes require an exact file identity, structural events include replacement entries', () => {
  assert.equal(matches({ kind: 'change', path: '/home/dev/.npmrc' }), true);
  for (const file of ['/home/dev', '/home/dev/missing', '/home/dev/missing/.npmrc', '/home/dev/other', '/home/dev/.npmrc.tmp']) {
    assert.equal(matches({ kind: 'change', path: file }), false, file);
  }
  for (const kind of ['create', 'delete', 'move', 'rename']) {
    assert.equal(matches(event(kind, '/home/dev', '/elsewhere')), true, kind);
    assert.equal(matches(event(kind, '/home/dev/missing', '/elsewhere')), true, kind);
    assert.equal(matches(event(kind, '/home/dev/.npmrc', '/elsewhere')), true, kind);
  }
});

test('move and rename match both old and new spellings', () => {
  for (const kind of ['move', 'rename']) {
    assert.equal(matches({ kind, path: '/away', oldPath: '/home/dev/.npmrc' }), true);
    assert.equal(matches({ kind, path: '/home/dev/.npmrc', oldPath: '/away' }), true);
    assert.equal(matches({ kind, path: '/away', oldPath: '/home/dev' }), true);
    assert.equal(matches({ kind, path: '/home/developer', oldPath: '/away' }), false);
  }
});

test('literal names and segment boundaries reject sibling prefixes and descendants', () => {
  const match = exactFileWatchMatcher({ ...request, files: ['/home/dev/[a]*?{b},'], structuralPaths: [] }, path.posix);
  assert.equal(match({ kind: 'change', path: '/home/dev/[a]*?{b},' }), true);
  for (const file of ['/home/dev/aaab', '/home/dev/.npmrc/child', '/home/developer/.npmrc']) {
    assert.equal(match({ kind: 'change', path: file }), false);
    assert.equal(matches({ kind: 'delete', path: file }), false);
  }
});

test('one matcher rejects 10,000 synthetic sibling identities across all event kinds', () => {
  const kinds = ['change', 'create', 'delete', 'move', 'rename'];
  let accepted = 0;
  for (let index = 0; index < 10000; index += 1) {
    if (matches(event(kinds[index % kinds.length], `/home/dev/sibling-${index}`, `/home/dev/temp-${index}`))) accepted += 1;
  }
  assert.equal(accepted, 0);
});

test('planned parent replacement accepts normalized move/rename or delete+create folder events', async () => {
  const directory = { isDirectory: () => true, isSymbolicLink: () => false };
  const plan = await planExactFileWatches([{ path: '/home/dev/project/config/.npmrc' }], {
    folderPath: '/home/dev/project', homeDir: '/home/dev', casePolicy: () => 'sensitive',
  }, {
    path: path.posix, lstat: async () => directory, readlink: async () => assert.fail('not a link'), realpath: async file => file,
  });
  const matchers = plan.requests.map(request => exactFileWatchMatcher(request, path.posix));
  const accepts = event => matchers.some(match => match(event));
  const parent = '/home/dev/project/config';
  for (const kind of ['move', 'rename']) {
    for (const [oldPath, newPath] of [[parent, '/away'], ['/away', parent]]) {
      assert.equal(accepts({ kind, path: newPath, oldPath }), true);
      assert.equal(accepts({ kind: 'delete', path: oldPath }) || accepts({ kind: 'create', path: newPath }), true);
    }
  }
  assert.equal(accepts({ kind: 'delete', path: parent }), true);
  assert.equal(accepts({ kind: 'create', path: parent }), true);
  for (const outside of ['/home', '/home/dev', '/home/dev/project', '/home/dev/project/other']) {
    assert.equal(accepts({ kind: 'rename', path: '/away', oldPath: outside }), false);
  }
  assert.equal(accepts({ kind: 'change', path: parent }), false);
});

for (const caseSensitivity of ['sensitive', 'insensitive']) {
  for (const [label, p, base] of [['macOS', path.posix, '/Users/dev'], ['Windows', path.win32, 'C:\\Users\\dev']]) {
    test(`${label} matcher follows explicit ${caseSensitivity} filesystem policy for files and parents`, () => {
      const match = exactFileWatchMatcher({
        ...request, caseSensitivity, parent: base, files: [p.join(base, '.npmrc')], structuralPaths: [p.join(base, 'config')],
      }, p);
      assert.equal(match({ kind: 'change', path: p.join(base, '.npmrc') }), true);
      assert.equal(match({ kind: 'change', path: p.join(base.toUpperCase(), '.NPMRC') }), caseSensitivity === 'insensitive');
      assert.equal(match({ kind: 'rename', path: p.join(base, 'away'), oldPath: p.join(base.toUpperCase(), 'CONFIG') }), caseSensitivity === 'insensitive');
      assert.equal(match({ kind: 'change', path: p.join(base, 'config') }), false);
      assert.equal(match({ kind: 'create', path: p.join(base, '.npmrc-other') }), false);
      if (p === path.win32) assert.equal(match({ kind: 'change', path: 'c:/Users/dev/.npmrc' }), true);
    });
  }
}

test('structural-only planned inputs reject ordinary directory changes', async () => {
  const directory = { isDirectory: () => true, isSymbolicLink: () => false };
  const plan = await planExactFileWatches([{ path: '/project/child', kind: 'structural' }], {
    folderPath: '/project', homeDir: '/home/dev', casePolicy: () => 'sensitive',
  }, { path: path.posix, lstat: async () => directory, realpath: async file => file, readlink: async () => assert.fail('not a link') });
  const match = exactFileWatchMatcher(plan.requests[0], path.posix);
  assert.equal(match({ kind: 'change', path: '/project/child' }), false);
  assert.equal(match({ kind: 'delete', path: '/project/child' }), true);
  assert.equal(match({ kind: 'create', path: '/project/child' }), true);
});

for (const [label, p, base] of [['macOS', path.posix, '/Users/dev/project'], ['Windows', path.win32, 'C:\\Users\\dev\\project']]) {
  test(`${label} planner preserves conservative unknown segments below known sensitive parents`, async () => {
    const parent = p.join(base, 'Empty');
    const target = p.join(parent, 'npmrc');
    const directory = { isDirectory: () => true, isSymbolicLink: () => false };
    const plan = await planExactFileWatches([{ path: target }], {
      folderPath: base, homeDir: p.dirname(base),
      casePolicy: directory => directory === parent ? 'insensitive' : 'sensitive',
    }, { path: p, realpath: async file => file, readlink: async () => assert.fail('not a link'),
      lstat: async file => {
        if (file === target) throw Object.assign(new Error('missing'), { code: 'ENOENT' });
        return directory;
      } });
    assert.equal(plan.complete, true);
    const request = plan.requests.find(request => request.parent === parent);
    assert.equal(request.caseSensitivity, 'insensitive');
    assert.equal(request.caseSensitivityBySegment.at(-2), 'sensitive', 'Empty belongs to its known sensitive parent');
    assert.equal(request.caseSensitivityBySegment.at(-1), 'insensitive', 'npmrc belongs to the unproven directory');
    const match = exactFileWatchMatcher(JSON.parse(JSON.stringify(request)), p);
    assert.equal(match({ kind: 'create', path: p.join(parent, 'NPMRC') }), true);
    assert.equal(match({ kind: 'create', path: p.join(base, 'empty/NPMRC') }), false);
    assert.equal(match({ kind: 'create', path: p.join(parent, 'NPMRC-other') }), false);
  });
  for (const outer of ['insensitive', 'sensitive']) {
    test(`${label} nested volume below a case-${outer} opened folder preserves structural coverage and segment identities`, async () => {
      const volume = p.join(base, 'Volume');
      const config = p.join(volume, 'config');
      const target = p.join(config, '.npmrc');
      const inner = outer === 'insensitive' ? 'sensitive' : 'insensitive';
      const policy = file => {
        const normalized = file.toLowerCase();
        return normalized === volume.toLowerCase() || normalized.startsWith(volume.toLowerCase() + p.sep) ? inner : outer;
      };
      const directory = { isDirectory: () => true, isSymbolicLink: () => false };
      const system = {
        path: p, lstat: async () => directory, realpath: async file => file, readlink: async () => assert.fail('not a link'),
      };
      const watchScope = { folderPath: base, homeDir: p.dirname(base), casePolicy: policy };
      const plan = await planExactFileWatches([{ path: target }], watchScope, system);
      assert.equal(plan.complete, true);
      assert.deepEqual(plan.incomplete, []);
      assert.deepEqual(plan.requests.map(({ parent, structuralPaths }) => [parent, structuralPaths]), [
        [base, [volume]], [volume, [config]], [config, [target]],
      ]);
      assert.deepEqual(plan.requests.map(request => request.caseSensitivity), [outer, inner, inner]);
      // The serialized plan must carry enough policy for matching without filesystem work.
      const matchers = JSON.parse(JSON.stringify(plan.requests)).map(request => exactFileWatchMatcher(request, p));
      const accepts = event => matchers.some(match => match(event));
      for (const entry of [volume, config]) {
        for (const kind of ['create', 'delete', 'move', 'rename']) {
          assert.equal(accepts(event(kind, entry, p.join(base, 'away'))), true);
          if (kind === 'move' || kind === 'rename') assert.equal(accepts(event(kind, p.join(base, 'away'), entry)), true);
        }
        assert.equal(accepts({ kind: 'change', path: entry }), false);
      }
      assert.equal(accepts({ kind: 'change', path: target }), true);
      assert.equal(accepts({ kind: 'delete', path: p.join(base.toUpperCase(), 'vOLUME') }), outer === 'insensitive');
      assert.equal(accepts({ kind: 'delete', path: p.join(base, 'Volume/CONFIG') }), inner === 'insensitive');
      assert.equal(accepts({ kind: 'change', path: p.join(config, '.NPMRC') }), inner === 'insensitive');
      assert.equal(accepts({ kind: 'change', path: p.join(base.toUpperCase(), 'vOLUME/config/.npmrc') }), outer === 'insensitive');
      for (const outside of [base, p.dirname(base), base + '-other', p.join(volume, 'config-other'), target + '/child']) {
        assert.equal(accepts({ kind: 'delete', path: outside }), false);
      }

      const alias = p.join(base.toUpperCase(), 'vOLUME/config/.npmrc');
      const distinctChild = p.join(volume, 'Config/.npmrc');
      const deduped = await planExactFileWatches([{ path: target }, { path: alias }, { path: distinctChild }], watchScope, system);
      assert.equal(deduped.complete, outer === 'insensitive');
      assert.deepEqual(deduped.incomplete, outer === 'insensitive' ? [] : [{ path: p.join(p.parse(base).root, 'USERS'), reason: 'root' }]);
      // Ancestor case variants coalesce only under their own naming policy.
      assert.equal(deduped.requests.flatMap(request => request.files).length, 2);
      assert.equal(deduped.requests.length, outer === 'insensitive' ? 4 : 8);
    });
  }
}
