import test from 'node:test';
import assert from 'node:assert/strict';
import Module, { createRequire } from 'node:module';

let extension;
const require = createRequire(import.meta.url);
const load = Module._load;
Module._load = function (name, ...args) {
  return name === 'vscode' ? { extensions: { getExtension: () => extension } } : load.call(this, name, ...args);
};
let watchGitHead;
try { ({ watchGitHead } = require('../out/host/platform/vscode/gitHead.js')); }
finally { Module._load = load; }
function event() {
  const listeners = new Set();
  return { subscribe(fn) { listeners.add(fn); return { dispose: () => listeners.delete(fn) }; },
    fire() { for (const fn of [...listeners]) fn(); }, get size() { return listeners.size; } };
}
function repository(root) {
  const changed = event();
  return { rootUri: { fsPath: root }, state: { HEAD: { name: 'a', commit: 'a' }, onDidChange: changed.subscribe }, changed };
}
function fixture(repositories = []) {
  const opened = event(), closed = event();
  const api = { repositories, onDidOpenRepository: opened.subscribe, onDidCloseRepository: closed.subscribe };
  extension = { isActive: false, activate: async () => ({ getAPI: () => api }) };
  return { api, opened, closed };
}

test('real Git adapter subscribes when repository discovery finishes after extension activation', async () => {
  const s = fixture();
  let calls = 0;
  const watcher = await watchGitHead('/work/app/package.json', () => calls++);
  try {
    const repo = repository('/work');
    s.api.repositories.push(repo); s.opened.fire();
    repo.state.HEAD = { name: 'b', commit: 'b' }; repo.changed.fire();
    repo.state.HEAD = { name: 'c', commit: 'c' }; repo.changed.fire();
    assert.equal(calls, 3, 'late discovery invalidates once and subsequent HEAD changes stay watched');
  } finally { watcher?.dispose(); }
  assert.equal(s.opened.size, 0);
  assert.equal(s.closed.size, 0);
});

test('repository lifecycle rebinds the deepest containing repository and disposes every subscription', async () => {
  const outer = repository('/work'), inner = repository('/work/app');
  const s = fixture([outer]);
  let calls = 0;
  const watcher = await watchGitHead('/work/app/package.json', () => calls++);
  outer.changed.fire(); assert.equal(calls, 0, 'status-only events are ignored');
  s.api.repositories.push(inner); s.opened.fire();
  assert.equal(outer.changed.size, 0);
  inner.state.HEAD = { name: 'b', commit: 'b' }; inner.changed.fire();
  assert.equal(calls, 2, 'changing repository ownership invalidates once, then its HEAD invalidates again');
  s.api.repositories.pop(); s.closed.fire();
  assert.equal(inner.changed.size, 0);
  assert.equal(outer.changed.size, 1);
  watcher.dispose();
  assert.equal(outer.changed.size + s.opened.size + s.closed.size, 0);
});

test('missing or incompatible Git extension remains optional', async () => {
  extension = undefined;
  assert.equal(await watchGitHead('/work/package.json', () => assert.fail()), undefined);
  extension = { isActive: true, exports: { getAPI() { throw new Error('disabled'); } } };
  assert.equal(await watchGitHead('/work/package.json', () => assert.fail()), undefined);
});

test('unrelated repository lifecycle events do not rebind freshly wrapped API repositories', async () => {
  const repo = repository('/work');
  const s = fixture();
  Object.defineProperty(s.api, 'repositories', { get: () => [{ ...repo }] });
  let calls = 0;
  const watcher = await watchGitHead('/work/app/package.json', () => calls++);
  try {
    s.opened.fire(); s.closed.fire();
    assert.equal(calls, 0);
    assert.equal(repo.changed.size, 1);
    repo.state.HEAD = { name: 'b', commit: 'b' }; repo.changed.fire();
    assert.equal(calls, 1);
  } finally { watcher.dispose(); }
});

test('the Git adapter distinguishes a moved HEAD from discovery and tracking updates', async () => {
  const s = fixture();
  const changes = [];
  const watcher = await watchGitHead('/work/app/package.json', changed => changes.push(changed));
  try {
    const repo = repository('/work');
    s.api.repositories.push(repo);
    s.opened.fire();
    repo.state.HEAD.upstream = { remote: 'origin', name: 'a' };
    repo.changed.fire();
    repo.state.HEAD.name = 'another-branch';
    repo.changed.fire();
    assert.deepEqual(changes, [false, false, true]);
  } finally { watcher.dispose(); }
});
