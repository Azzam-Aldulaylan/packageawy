import assert from 'node:assert/strict';
import test from 'node:test';
import Module, { createRequire } from 'node:module';
import path from 'node:path';
import { conservativeWatchPlan } from './helpers/conservative-watch-plan.mjs';

let subscriptions = [], failure;
const vscode = {
  Uri: { file: fsPath => ({ fsPath }), joinPath: (uri, ...parts) => ({ fsPath: path.join(uri.fsPath, ...parts) }) },
  RelativePattern: class { constructor(base, pattern) { Object.assign(this, { base, pattern }); } },
  workspace: { createFileSystemWatcher(pattern) {
    if (failure === 'create') throw Error('refused');
    const callbacks = new Map();
    const watch = { pattern, callbacks, disposed: false, removed: 0,
      dispose() { this.disposed = true; },
      onDidChange(listener) { callbacks.set('change', listener); return { dispose: () => watch.removed++ }; },
      onDidCreate(listener) {
        if (failure === 'subscribe') throw Error('refused');
        callbacks.set('create', listener); return { dispose: () => watch.removed++ };
      },
      onDidDelete(listener) { callbacks.set('delete', listener); return { dispose: () => watch.removed++ }; },
    };
    subscriptions.push(watch);
    return watch;
  } },
};
const load = Module._load;
let vsCodeFileWatcher;
try {
  Module._load = function (request, ...rest) { return request === 'vscode' ? vscode : load.call(this, request, ...rest); };
  ({ vsCodeFileWatcher } = createRequire(import.meta.url)('../out/host/platform/vscode/vsCodeFileWatcher.js'));
} finally { Module._load = load; }

const exact = { parent: '/work/a[1]', pattern: '*', recursive: false, caseSensitivity: 'sensitive',
  files: ['/work/a[1]/.npmrc'], structuralPaths: ['/work/a[1]/member'] };

for (const state of ['empty', 'missing']) {
  test(`VS Code retains the production planner's conservative ${state}-target match`, async t => {
    subscriptions = []; failure = undefined;
    const { request, event } = await conservativeWatchPlan(t, state);
    const seen = [];
    const watch = vsCodeFileWatcher(request.parent, '*', event => seen.push(event), undefined, request);
    t.after(() => watch.dispose());
    assert.equal((await watch.ready).ready, true);
    subscriptions[0].callbacks.get('create')({ fsPath: event.path });
    subscriptions[0].callbacks.get('create')({ fsPath: event.path + '-unrelated' });
    assert.deepEqual(seen, [event]);
  });
}

test('VS Code ready means installed subscriptions and exact mode preserves create/delete rename decomposition', async () => {
  subscriptions = []; failure = undefined;
  const seen = [];
  const watch = vsCodeFileWatcher(exact.parent, '*', event => seen.push(event), undefined, exact);
  assert.deepEqual(await watch.ready, { ready: true, stage: 'subscriptions-installed' });
  assert.deepEqual(subscriptions.map(item => [item.pattern.base.fsPath, item.pattern.pattern]), [['/work/a[1]', '*'], ['/work', '*']]);
  const emit = (kind, file) => subscriptions[0].callbacks.get(kind)({ fsPath: file });
  emit('change', '/work/a[1]/.npmrc');
  emit('change', '/work/a[1]/member');
  emit('delete', '/work/a[1]/member');
  emit('create', '/work/a[1]/member');
  emit('create', '/work/a[1]/sibling');
  emit('change', '/work/a[1]/member/deep');
  assert.deepEqual(seen, [{ kind: 'change', path: '/work/a[1]/.npmrc' },
    { kind: 'delete', path: '/work/a[1]/member' }, { kind: 'create', path: '/work/a[1]/member' }]);
  watch.dispose(); watch.dispose();
  emit('create', '/work/a[1]/member');
  assert.equal(seen.length, 3);
  assert.ok(subscriptions.every(item => item.disposed && item.removed === 3));
});

for (const point of ['create', 'subscribe']) {
  test(`VS Code reports ${point} rejection and releases partially installed resources`, async () => {
    subscriptions = []; failure = point;
    const watch = vsCodeFileWatcher('/work', '*', () => {});
    assert.deepEqual(await watch.ready, { ready: false, reason: 'rejected' });
    assert.ok(subscriptions.every(item => item.disposed));
    watch.dispose();
    failure = undefined;
  });
}


test('enclosing shallow subscription delivers structural events for an explicitly protected base', async () => {
  subscriptions = []; failure = undefined;
  const seen = [];
  const watch = vsCodeFileWatcher(exact.parent, '*', event => seen.push(event), undefined,
    { ...exact, structuralPaths: [exact.parent] });
  assert.equal((await watch.ready).ready, true);
  subscriptions[1].callbacks.get('delete')({ fsPath: exact.parent });
  subscriptions[1].callbacks.get('create')({ fsPath: exact.parent });
  subscriptions[1].callbacks.get('change')({ fsPath: exact.parent });
  subscriptions[1].callbacks.get('delete')({ fsPath: '/work/unrelated' });
  assert.deepEqual(seen, [{ kind: 'delete', path: exact.parent }, { kind: 'create', path: exact.parent }]);
  watch.dispose();
});

test('exact replacements reuse installed subscriptions and stop at disposal', async () => {
  subscriptions = []; failure = undefined;
  const seen = [];
  const watch = vsCodeFileWatcher(exact.parent, '*', event => seen.push(event), undefined, exact);
  await watch.ready;
  const next = { ...exact, files: ['/work/a[1]/other'], structuralPaths: [exact.parent] };
  assert.equal((await watch.updateExact(next)).ready, true);
  assert.equal(subscriptions.length, 2);
  subscriptions[0].callbacks.get('change')({ fsPath: exact.files[0] });
  subscriptions[0].callbacks.get('change')({ fsPath: next.files[0] });
  subscriptions[1].callbacks.get('delete')({ fsPath: exact.parent });
  assert.deepEqual(seen, [{ kind: 'change', path: next.files[0] }, { kind: 'delete', path: exact.parent }]);
  assert.equal((await watch.updateExact({ ...next, parent: '/elsewhere' })).reason, 'rejected');
  assert.equal((await watch.updateExact({ ...next, caseSensitivity: 'insensitive' })).reason, 'rejected');
  watch.dispose();
  assert.equal((await watch.updateExact(exact)).reason, 'disposed');
  assert.ok(subscriptions.every(item => item.disposed));
});

test('VS Code source filtering rejects unrelated content churn and retains structural directories', async () => {
  const { USAGE_FILE_WATCH_FILTER } = await import('../out/host/usage/workspaceFiles.js');
  subscriptions = []; failure = undefined;
  const seen = [];
  const watch = vsCodeFileWatcher('/work', '**/*', event => seen.push(event), USAGE_FILE_WATCH_FILTER);
  const emit = (kind, file) => subscriptions[0].callbacks.get(kind)({ fsPath: `/work/${file}` });
  for (let i = 0; i < 10_000; i += 3) emit('change', `unrelated-${i}.log`);
  assert.equal(seen.length, 0);
  emit('create', 'src.v2'); emit('delete', 'src.v2'); emit('change', 'src/index.ts');
  assert.equal(seen.length, 3);
  watch.dispose();
});
