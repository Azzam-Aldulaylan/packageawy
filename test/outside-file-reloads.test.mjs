import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import Module, { createRequire } from 'node:module';
import { RpcPlatform } from '../out/host/platform/rpc/rpcPlatform.js';
import { DashboardObservation } from '../out/host/dashboardObservation.js';
import { FileChangeCoordinator } from '../out/core/cache/fileChangeCoordinator.js';
import { observeProjectInput } from '../out/host/projectInputDependencies.js';
import { planExactFileWatches } from '../out/host/exactFileWatchPlan.js';
import { fakeClient, init } from './helpers/rpc-client.mjs';
import { fakeClock } from './helpers/exact-watch-swap-fixtures.mjs';
import { fake, directory } from './helpers/exact-watch-fixtures.mjs';

let subscriptions = [];
const vscode = {
  Uri: { file: fsPath => ({ fsPath }), joinPath: (uri, ...parts) => ({ fsPath: path.join(uri.fsPath, ...parts) }) },
  RelativePattern: class { constructor(base, pattern) { Object.assign(this, { base, pattern }); } },
  workspace: { createFileSystemWatcher(pattern) {
    const callbacks = new Map(), watch = { pattern, callbacks, closed: false, dispose() { watch.closed = true; } };
    for (const [name, kind] of [['onDidChange', 'change'], ['onDidCreate', 'create'], ['onDidDelete', 'delete']]) {
      watch[name] = callback => { callbacks.set(kind, callback); return { dispose() {} }; };
    }
    subscriptions.push(watch); return watch;
  } },
};
const original = Module._load;
let vsCodeFileWatcher;
try {
  Module._load = function (name, ...args) { return name === 'vscode' ? vscode : original.call(this, name, ...args); };
  ({ vsCodeFileWatcher } = createRequire(import.meta.url)('../out/host/platform/vscode/vsCodeFileWatcher.js'));
} finally { Module._load = original; }

const files = ['/work/home/.npmrc', '/work/repo/.npmrc', '/work/repo/package.json', '/work/repo/pnpm-workspace.yaml',
  '/work/opened/package-lock.json', '/work/opened/a/pnpm-lock.yaml', '/work/repo/.pnpmfile.cjs', '/work/repo/.pnpmfile.mjs'];
for (const host of ['VS Code', 'JetBrains RPC']) test(`${host}: each selected outside input edit requests exactly one reload`, async t => {
  subscriptions = [];
  const client = fakeClient(), rpc = new RpcPlatform(client, init());
  const platform = host === 'VS Code' ? { watchExactFiles: (request, listener) => vsCodeFileWatcher(request.parent, '*', listener, undefined, request) } : rpc;
  const clock = fakeClock(), values = new Map(files.map(file => [file, 'old']));
  const scope = { folderPath: '/work/opened', homeDir: '/work/home', casePolicy: () => 'sensitive' };
  const system = fake(path.posix, Object.fromEntries(['/work', '/work/home', '/work/repo', '/work/opened', '/work/opened/a'].map(dir => [dir, directory])));
  let reloads = 0, selected;
  const observation = new DashboardObservation({ platform, clock, scope: () => scope,
    accepted(_selection, kind, preparing) { if (!preparing) queue.notify(kind); },
    refresh() { queue.notify('configuration'); }, note() {},
    swap: { plan: inputs => planExactFileWatches(inputs, scope, system) },
  });
  const candidate = { id: 'a', folder: { path: '/work/opened' } };
  const read = () => observation.read(candidate, async () => {
    for (const file of files) await observeProjectInput(file, 'registry', 'read', async () => values.get(file));
    return Object.fromEntries(values);
  }, snapshot => { selected = snapshot; }, () => true);
  const queue = new FileChangeCoordinator({ currentGeneration: () => 1, isBusy: () => false,
    reload: async () => { reloads++; await read(); } });
  t.after(() => { queue.dispose(); observation.dispose(); rpc.dispose(); });
  await read(); assert.equal(observation.complete, true);
  const emit = (file, kind = 'change') => {
    if (host === 'VS Code') {
      for (const watch of subscriptions.filter(w => !w.closed && w.pattern.base.fsPath === path.dirname(file))) watch.callbacks.get(kind)({ fsPath: file });
    } else {
      for (const request of client.requests.filter(r => r.method === 'files/watch' && r.params.baseDir === path.dirname(file))) {
        client.emit('files/didChange', { watchId: request.params.watchId, eventVersion: 1, events: [{ kind, path: file }] });
      }
    }
  };
  for (const [index, file] of files.entries()) {
    values.set(file, 'edited outside the IDE');
    emit(file); emit(file); await queue.flush();
    assert.equal(reloads, index + 1, file);
    assert.equal(selected[file], 'edited outside the IDE');
  }
  for (let i = 0; i < 10_000; i++) emit(`/work/home/sibling-${i}`, ['change', 'create', 'delete'][i % 3]);
  await queue.flush(); assert.equal(reloads, files.length);
  t.diagnostic(`${host} home parent: 10,000 shallow input events, 0 accepted sibling reloads`);
});
