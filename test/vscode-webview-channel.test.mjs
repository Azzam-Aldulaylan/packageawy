import assert from 'node:assert/strict';
import { test } from 'node:test';
import { build } from 'esbuild';
import { createRequire } from 'node:module';
import vm from 'node:vm';

const require = createRequire(import.meta.url);
const bundle = await build({
  entryPoints: ['src/host/platform/vscode/dashboardWebview.ts'], bundle: true, write: false,
  platform: 'node', format: 'cjs', packages: 'external',
});

function channel(postMessage) {
  const module = { exports: {} };
  const context = vm.createContext({
    module, exports: module.exports, __BUILD_TIME__: 'test',
    require: id => id === 'vscode' ? {} : require(id),
  });
  vm.runInContext(bundle.outputFiles[0].text, context);
  return module.exports.createChannel({ webview: { postMessage }, onDidChangeViewState() {} }, { subscriptions: [] });
}

for (const result of [true, false]) {
  test(`VS Code channel preserves a resolved ${result} delivery result`, async () => {
    const message = { status: 'loading' }, posted = [];
    const view = channel(value => { posted.push(value); return Promise.resolve(result); });
    assert.equal(await view.postMessage(message), result);
    assert.deepEqual(posted, [message]);
  });
}

test('VS Code channel preserves a rejected delivery result', async () => {
  const error = new Error('post failed');
  const view = channel(() => Promise.reject(error));
  await assert.rejects(view.postMessage({ status: 'loading' }), candidate => candidate === error);
});

test('VS Code channel preserves a synchronous posting failure', () => {
  const error = new Error('post failed');
  const view = channel(() => { throw error; });
  assert.throws(() => view.postMessage({ status: 'loading' }), candidate => candidate === error);
});
