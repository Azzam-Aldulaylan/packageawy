import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { RpcPlatform } from '../out/host/platform/rpc/rpcPlatform.js';
import { FOLDER, fakeClient, init, tick } from './helpers/rpc-client.mjs';
import { conservativeWatchPlan } from './helpers/conservative-watch-plan.mjs';

for (const state of ['empty', 'missing']) {
  test(`RPC retains the production planner's conservative ${state}-target match`, async t => {
    const { request, event } = await conservativeWatchPlan(t, state);
    const client = fakeClient(), platform = new RpcPlatform(client, init());
    t.after(() => platform.dispose());
    const seen = [];
    const watch = platform.watchExactFiles(request, event => seen.push(event));
    assert.equal((await watch.ready).ready, true);
    const { params } = client.requests.find(request => request.method === 'files/watch');
    assert.deepEqual(params.exact, request, 'Kotlin receives the conservative segment policies unchanged');
    client.emit('files/didChange', { watchId: params.watchId, eventVersion: 1,
      events: [event, { kind: 'create', path: event.path + '-unrelated' }] });
    assert.deepEqual(seen, [event]);
  });
}

test('path listeners match each rename identity and deduplicate across a structured batch', t => {
  const client = fakeClient();
  const platform = new RpcPlatform(client, init());
  t.after(() => platform.dispose());
  const seen = [];
  const exact = [];
  platform.watchFiles('/work/app', 'package.json', file => seen.push(file));
  platform.watchExactFiles({ parent: '/work/app', pattern: '*', recursive: false,
    caseSensitivity: 'sensitive', files: ['/work/app/package.json'], structuralPaths: [] }, event => exact.push(event));
  const events = [
    { kind: 'rename', oldPath: '/work/app/package.json', path: '/elsewhere/other.json' },
    { kind: 'create', path: '/work/app/package.json' },
    { kind: 'move', oldPath: '/elsewhere/another.json', path: '/work/app/package.json' },
    { kind: 'rename', oldPath: '/work/app/other.json', path: '/work/app/unmatched.json' },
    { kind: 'create', path: '/work/application/package.json' },
    { kind: 'change', path: '/work/app/nested/package.json' },
  ];
  for (const { params } of client.requests) client.emit('files/didChange', {
    watchId: params.watchId, eventVersion: 1, events,
  });
  assert.deepEqual(seen, ['/work/app/package.json']);
  assert.deepEqual(exact, events.slice(0, 3));
  client.emit('files/didChange', { watchId: client.requests[0].params.watchId,
    eventVersion: 1, events: [events[1]] });
  assert.deepEqual(seen, ['/work/app/package.json', '/work/app/package.json']);
});

test('path listeners preserve IDE glob semantics and apply filters to both identities', t => {
  const cases = [
    ['**/package.json', ['package.json', 'nested/package.json'], ['other.json', 'nested/package.json.bak']],
    ['{package-lock.json,npm-shrinkwrap.json,pnpm-lock.yaml}', ['package-lock.json', 'pnpm-lock.yaml'], ['nested/pnpm-lock.yaml', '.npmrc']],
    ['**/{*.{js,ts},.npmrc}', ['file.js', 'nested/file.ts', '.npmrc'], ['file.json', 'nested/file.css']],
    ['src/file?.[jt]s', ['src/file1.js', 'src/file2.ts'], ['src/file12.ts', 'src/file1.css']],
    ['src/[!a]*.ts', ['src/beta.ts'], ['src/alpha.ts', 'elsewhere/beta.ts']],
  ];
  for (const [glob, expected, excluded] of cases) {
    const client = fakeClient();
    const platform = new RpcPlatform(client, init());
    t.after(() => platform.dispose());
    const seen = [];
    platform.watchFiles('/work/app', glob, file => seen.push(file));
    const paths = [...expected, ...excluded];
    client.emit('files/didChange', { watchId: client.requests[0].params.watchId, paths: paths.map(file => `/work/app/${file}`) });
    assert.deepEqual(seen, expected.map(file => `/work/app/${file}`), glob);
  }
  const client = fakeClient();
  const platform = new RpcPlatform(client, init());
  t.after(() => platform.dispose());
  const seen = [];
  platform.watchFiles('/work/app', '**/*', file => seen.push(file), {
    include: ['**/*.ts'], excludeDirectories: ['vendor'], paths: [],
  });
  client.emit('files/didChange', { watchId: client.requests[0].params.watchId, eventVersion: 1, events: [
    { kind: 'rename', oldPath: '/work/app/src/main.ts', path: '/work/app/vendor/main.ts' },
    { kind: 'create', path: '/work/app/src/main.ts' },
  ] });
  assert.deepEqual(seen, ['/work/app/src/main.ts']);
});

test('disposing from a callback stops subsequent events and rename identities in the same batch', t => {
  const batches = [
    [{ kind: 'change', path: '/work/app/package.json' }, { kind: 'change', path: '/work/app/.npmrc' }],
    [{ kind: 'rename', oldPath: '/work/app/package.json', path: '/work/app/.npmrc' }],
  ];
  for (const events of batches) for (const exact of [false, true]) {
    const client = fakeClient();
    const platform = new RpcPlatform(client, init());
    t.after(() => platform.dispose());
    const seen = [];
    const listener = value => { seen.push(value); watch.dispose(); };
    const watch = exact ? platform.watchExactFiles({ parent: '/work/app', pattern: '*', recursive: false,
      caseSensitivity: 'sensitive', files: ['/work/app/package.json', '/work/app/.npmrc'], structuralPaths: [] }, listener)
      : platform.watchFiles('/work/app', '**/*', listener);
    const { watchId } = client.requests[0].params;
    client.emit('files/didChange', { watchId, eventVersion: 1, events });
    assert.deepEqual(seen, exact ? [events[0]] : [events[0].oldPath ?? events[0].path]);
    assert.deepEqual(client.notifications, [{ method: 'files/unwatch', params: { watchId } }]);
  }
});

test('watchFiles routes files/didChange by watch id and unwatches once', () => {
  const client = fakeClient();
  const platform = new RpcPlatform(client, init());
  const seenA = [];
  const seenB = [];
  const a = platform.watchFiles('/work/app', 'package.json', (p) => seenA.push(p));
  platform.watchFiles('/work/app', '.npmrc', (p) => seenB.push(p));
  const [watchA, watchB] = client.requests.map((r) => r.params);
  assert.deepEqual(client.requests.map((r) => r.method), ['files/watch', 'files/watch']);
  assert.equal(watchA.baseDir, '/work/app');
  assert.equal(watchA.glob, 'package.json');
  assert.notEqual(watchA.watchId, watchB.watchId);

  client.emit('files/didChange', { watchId: watchA.watchId, path: '/work/app/package.json' });
  client.emit('files/didChange', { watchId: watchB.watchId, path: '/work/app/.npmrc' });
  a.dispose();
  a.dispose();
  client.emit('files/didChange', { watchId: watchA.watchId, path: '/work/app/package.json' });
  assert.deepEqual(seenA, ['/work/app/package.json']);
  assert.deepEqual(seenB, ['/work/app/.npmrc']);
  assert.deepEqual(client.notifications, [{ method: 'files/unwatch', params: { watchId: watchA.watchId } }]);
});

test('source watch sends portable filters, updates evidence paths, and accepts deduplicated RPC batches', async t => {
  const { trackSourceEvidenceFiles, watchSourceEvidenceFiles } = await import('../out/host/usage/sourceEvidenceFiles.js');
  const root = path.resolve(FOLDER.path);
  const folder = { ...FOLDER, path: root };
  const file = relative => path.join(root, relative);
  const client = fakeClient();
  const platform = new RpcPlatform(client, init({ workspaceFolders: [folder] }));
  const seen = [];
  const watch = watchSourceEvidenceFiles(platform, folder.path, file => seen.push(file));
  t.after(() => watch.dispose());
  const registration = client.requests.find(r => r.method === 'files/watch').params;
  assert.equal(registration.baseDir, root);
  assert.equal(registration.glob, '**/*');
  assert.ok(registration.filter.include.includes('**/*.tsx'));
  assert.ok(registration.filter.excludeDirectories.includes('node_modules'));
  const scan = trackSourceEvidenceFiles(platform, folder.path, 'usage');
  for (const relative of ['vendor/asset.svg', 'vendor/missing', 'vendor/missing.scss']) await scan.record(file(relative));
  await tick();
  const additions = client.notifications.filter(r => r.method === 'files/watchPaths');
  assert.ok(additions.length > 0);
  assert.ok(additions.every(message => message.params.replace === false));
  assert.deepEqual(additions.flatMap(message => message.params.paths).sort(), ['vendor/asset.svg', 'vendor/missing', 'vendor/missing.scss'].map(file).sort());
  const emit = paths => client.emit('files/didChange', { watchId: registration.watchId, paths });
  emit(['dist/debug.log', 'src/main.ts', 'src/main.ts', 'node_modules/pkg/index.js',
    'vendor/asset.svg', 'vendor/missing'].map(file));
  assert.deepEqual(seen, ['src/main.ts', 'vendor/asset.svg', 'vendor/missing'].map(file));
  scan.finish(); await tick();
  trackSourceEvidenceFiles(platform, folder.path, 'usage').finish(); await tick();
  const pruned = client.notifications.findLast(r => r.method === 'files/watchPaths');
  assert.deepEqual(pruned.params, { watchId: registration.watchId, paths: [], replace: true });
  emit(['vendor/asset.svg', 'vendor/missing'].map(file));
  assert.equal(seen.length, 3);
  watch.dispose();
  emit([file('src/new.ts')]);
  assert.equal(seen.length, 3);
});
