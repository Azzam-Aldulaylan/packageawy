import assert from 'node:assert/strict';
import test from 'node:test';
import Module, { createRequire } from 'node:module';
import io from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { REGISTRY_CACHE_STORAGE_KEY } from '../out/core/cache/persistentEtagStore.js';
import { KEV_STORAGE_KEY } from '../out/core/advisories/kevCatalog.js';

const vscode = {
  Uri: {
    file: fsPath => ({ fsPath }),
    joinPath: (uri, ...parts) => ({ fsPath: path.join(uri.fsPath, ...parts) }),
  },
  workspace: {
    workspaceFile: {},
    getConfiguration: () => ({ inspect: () => ({ workspaceFolderValue: false }) }),
    getWorkspaceFolder: () => ({ uri: { fsPath: '/work/project' } }),
  },
};
const load = Module._load;
let VsCodePlatform;
try {
  Module._load = function (request, ...rest) { return request === 'vscode' ? vscode : load.call(this, request, ...rest); };
  ({ VsCodePlatform } = createRequire(import.meta.url)('../out/host/platform/vscode/vsCodePlatform.js'));
} finally { Module._load = load; }

function memoryStore(value) {
  return { get: () => value, update: async (_key, next) => { value = next; } };
}

async function context(t, legacy) {
  const root = await io.mkdtemp(path.join(tmpdir(), 'packageawy-platform-storage-'));
  t.after(() => io.rm(root, { recursive: true, force: true }));
  return { globalStorageUri: { fsPath: root }, globalState: memoryStore(legacy), workspaceState: memoryStore() };
}

test('platform creation preloads existing cache before exposing the synchronous store', async t => {
  const ctx = await context(t);
  const cached = { schemaVersion: 2, entries: [] };
  await io.mkdir(path.join(ctx.globalStorageUri.fsPath, 'cache'));
  await io.writeFile(path.join(ctx.globalStorageUri.fsPath, 'cache', `${encodeURIComponent(REGISTRY_CACHE_STORAGE_KEY)}.json`), JSON.stringify(cached));
  const platform = await VsCodePlatform.create(ctx);
  t.after(() => platform.dispose());
  assert.deepEqual(platform.cacheStore.get(REGISTRY_CACHE_STORAGE_KEY), cached);
});

test('a read-only cache directory keeps the saved catalog readable across windows', async t => {
  const ctx = await context(t);
  const directory = path.join(ctx.globalStorageUri.fsPath, 'cache');
  await io.mkdir(directory);
  await io.writeFile(path.join(directory, `${encodeURIComponent(KEV_STORAGE_KEY)}.json`), JSON.stringify({ retryAt: 123 }));
  t.mock.method(io, 'mkdir', async () => { throw Object.assign(new Error('read-only'), { code: 'EACCES' }); });
  const platform = await VsCodePlatform.create(ctx);
  t.after(() => platform.dispose());
  assert.equal(platform.cacheStore, ctx.globalState);
  assert.deepEqual(await platform.kevStore.readLatest(KEV_STORAGE_KEY), { retryAt: 123 });
});

test('platform creation finishes migration before consumers hydrate the cache', async t => {
  const cached = { schemaVersion: 2, entries: [['url', { body: 'body' }]] };
  const ctx = await context(t, cached);
  const rename = io.rename;
  let started;
  const renameStarted = new Promise(resolve => { started = resolve; });
  let release;
  const held = new Promise(resolve => { release = resolve; });
  t.mock.method(io, 'rename', async (...args) => { started(); await held; return rename(...args); });
  let exposed = false;
  const creating = VsCodePlatform.create(ctx).then(platform => { exposed = true; return platform; });
  await renameStarted;
  assert.equal(exposed, false);
  assert.deepEqual(ctx.globalState.get(REGISTRY_CACHE_STORAGE_KEY), cached);
  release();
  const platform = await creating;
  t.after(() => platform.dispose());
  assert.deepEqual(platform.cacheStore.get(REGISTRY_CACHE_STORAGE_KEY), cached);
  assert.equal(ctx.globalState.get(REGISTRY_CACHE_STORAGE_KEY), undefined);
});

for (const code of ['ENOENT', 'EACCES', 'EPERM', undefined]) {
  test(`settings read failure still opens the folder file without a position (${code ?? 'unexpected error'})`, async t => {
    const platform = await VsCodePlatform.create(await context(t));
    t.after(() => platform.dispose());
    const calls = [];
    platform.openFile = (...args) => calls.push(args);
    let readStarted;
    const started = new Promise(resolve => { readStarted = resolve; });
    let fail;
    t.mock.method(io, 'readFile', () => { readStarted(); return new Promise((_resolve, reject) => { fail = reject; }); });
    platform.openSettings('security.publicAdvisoryCheck', '/work/project/app');
    await started;
    assert.deepEqual(calls, []);
    const error = code === undefined ? new TypeError('unexpected') : Object.assign(new Error('unreadable'), { code });
    fail(error);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(calls, [[path.join('/work/project', '.vscode/settings.json'), undefined]]);
  });
}
