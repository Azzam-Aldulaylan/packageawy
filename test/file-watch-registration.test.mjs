import assert from 'node:assert/strict';
import test from 'node:test';
import { PassThrough } from 'node:stream';
import { registerRpcFileWatcher } from '../out/host/platform/rpc/rpcFileWatcher.js';
import { RpcPlatform } from '../out/host/platform/rpc/rpcPlatform.js';
import { JsonRpcConnection, encodeMessage, ErrorCodes, ResponseError } from '../out/host/platform/rpc/jsonRpc.js';
import { parseFileDidChange } from '../out/host/platform/rpc/validation.js';

const request = { parent: '/work/app', pattern: '*', recursive: false, caseSensitivity: 'sensitive',
  files: ['/work/app/.npmrc'], structuralPaths: ['/work/app/member'] };
const init = { workspaceFolders: [], isWorkspaceTrusted: true, settings: {}, workspaceState: {}, globalState: {} };
const tick = () => new Promise(resolve => setImmediate(resolve));
function fixture() {
  let resolve, reject, close;
  const pending = new Promise((yes, no) => { resolve = yes; reject = no; });
  const listeners = new Map();
  const notifications = [];
  const client = {
    sendRequest: () => pending,
    sendNotification: (method, params) => notifications.push({ method, params }),
    onClose: listener => { close = listener; },
    onNotification: (method, listener) => listeners.set(method, listener),
  };
  return { client, resolve, reject, notifications, disconnect: () => close(),
    emit: params => listeners.get('files/didChange')(params) };
}

test('RPC readiness waits for the parent-loading acknowledgement and preserves event pairs', async () => {
  const f = fixture();
  const platform = new RpcPlatform(f.client, init);
  const seen = [];
  const watch = platform.watchExactFiles(request, event => seen.push(event));
  let ready = false;
  watch.ready.then(() => { ready = true; });
  await tick();
  assert.equal(ready, false);
  const events = [{ kind: 'change', path: '/work/app/.npmrc' }, { kind: 'create', path: '/work/app/member' },
    { kind: 'rename', oldPath: '/work/app/member', path: '/work/moved' },
    { kind: 'move', oldPath: '/elsewhere/member', path: '/work/app/member' },
    { kind: 'delete', path: '/work/app/member' }];
  f.emit({ watchId: 1, eventVersion: 1, events });
  f.emit({ watchId: 1, eventVersion: 1, events: [{ kind: 'change', path: '/work/app/member' }] });
  assert.deepEqual(seen, events);
  f.resolve({ ready: true, version: 1 });
  assert.deepEqual(await watch.ready, { ready: true, stage: 'parents-loaded' });
  watch.dispose();
  assert.equal(f.notifications.length, 1);
});

for (const [name, answer] of [['missing', null], ['false', false], ['wrong version', { ready: true, version: 2 }],
  ['unknown field', { ready: true, version: 1, extra: true }], ['false ready', { ready: false, version: 1 }]]) {
  test(`RPC rejects malformed readiness: ${name}`, async () => {
    const f = fixture();
    const watch = new RpcPlatform(f.client, init).watchExactFiles(request, () => assert.fail('closed watch delivered'));
    f.resolve(answer);
    assert.deepEqual(await watch.ready, { ready: false, reason: 'malformed-reply' });
    f.emit({ watchId: 1, path: '/work/app/.npmrc' });
    assert.equal(f.notifications[0].method, 'files/unwatch');
  });
}

for (const reason of ['rejected', 'disposed', 'disconnected']) {
  test(`RPC registration reports ${reason} and tears down a late completion`, async () => {
    const f = fixture();
    const platform = new RpcPlatform(f.client, init);
    const watch = platform.watchExactFiles(request, () => assert.fail('closed watch delivered'));
    if (reason === 'rejected') f.reject(Error('refused'));
    else if (reason === 'disposed') platform.dispose();
    else f.disconnect();
    assert.deepEqual(await watch.ready, { ready: false, reason });
    f.resolve({ ready: true, version: 1 });
    await tick();
    f.emit({ watchId: 1, path: '/work/app/.npmrc' });
    watch.dispose();
    assert.ok(f.notifications.every(item => item.method === 'files/unwatch'));
    assert.equal(f.notifications.length, reason === 'rejected' ? 1 : 2);
  });
}

test('timeout settles the real transport request and ignores a late reply', async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  const connection = new JsonRpcConnection(input, output);
  connection.listen();
  let removed = 0;
  const watch = registerRpcFileWatcher(connection, { watchId: 1 }, () => removed++, () => {}, 5);
  // Keep the event loop alive while the registration's unref timer runs.
  const keepAlive = setTimeout(() => {}, 1000);
  assert.deepEqual(await watch.ready, { ready: false, reason: 'timeout' });
  clearTimeout(keepAlive);
  assert.equal(connection.pending.size, 0);
  assert.equal(removed, 1);
  input.write(encodeMessage({ jsonrpc: '2.0', id: 1, result: { ready: true, version: 1 } }));
  await tick();
  assert.equal(connection.pending.size, 0);
  connection.close();
});

test('dispose cancels transport bookkeeping even when no reply arrives', async () => {
  const connection = new JsonRpcConnection(new PassThrough(), new PassThrough());
  const watch = registerRpcFileWatcher(connection, { watchId: 1 }, () => {}, () => {});
  assert.equal(connection.pending.size, 1);
  watch.dispose();
  assert.deepEqual(await watch.ready, { ready: false, reason: 'disposed' });
  assert.equal(connection.pending.size, 0);
  connection.close();
});

test('legacy and structured messages validate completely before delivery', () => {
  assert.deepEqual(parseFileDidChange({ watchId: 1, paths: ['/work/a'] }).events, [{ kind: 'change', path: '/work/a' }]);
  const pair = { kind: 'rename', oldPath: '/work/a', path: '/work/b' };
  assert.deepEqual(parseFileDidChange({ watchId: 1, eventVersion: 1, events: [pair], paths: ['/work/a', '/work/b'] }).events, [pair]);
  const invalid = [
    { eventVersion: 2, events: [] }, { eventVersion: 1, events: [{ kind: 'unknown', path: '/work/a' }] },
    { eventVersion: 1, events: [{ kind: 'rename', path: '/work/a' }] },
    { eventVersion: 1, events: [{ kind: 'change', path: '/work/a', oldPath: '/work/b' }] },
    { eventVersion: 1, events: [{ kind: 'move', path: '/work/a', oldPath: 'relative' }] },
    { eventVersion: 1, events: [{ kind: 'create', path: '/work/a', extra: 1 }] },
    { eventVersion: 1, events: [pair], paths: ['/work/b'] }, { paths: ['relative'] },
    { eventVersion: 1, events: [], paths: null },
    { paths: ['/work/a'], extra: true }, { events: [] }, { paths: [null] }, { paths: '/work/a' },
  ];
  for (const fields of invalid) assert.throws(() => parseFileDidChange({ watchId: 1, ...fields }));
  for (const watchId of ['7', 0, -7, 7.5, Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => parseFileDidChange({ watchId, eventVersion: 1, events: [pair] }));
  }
  const watchId = Number.MAX_SAFE_INTEGER;
  assert.equal(parseFileDidChange({ watchId, eventVersion: 1, events: [pair] }).watchId, watchId);
});


test('synchronous request rejection and cleanup transport failure still settle readiness', async () => {
  const client = { sendRequest() { throw Error('write refused'); }, sendNotification() { throw Error('closed'); } };
  let removed = 0;
  const watch = registerRpcFileWatcher(client, { watchId: 1 }, () => removed++, () => {});
  assert.deepEqual(await watch.ready, { ready: false, reason: 'rejected' });
  assert.equal(removed, 1);
  watch.dispose();
});

test('malformed event batches cannot partially invoke exact listeners', () => {
  const f = fixture();
  const platform = new RpcPlatform(f.client, init);
  const seen = [];
  const watch = platform.watchExactFiles(request, event => seen.push(event));
  assert.throws(() => f.emit({ watchId: 1, eventVersion: 1, events: [
    { kind: 'change', path: '/work/app/.npmrc' }, { kind: 'rename', path: '/work/app/member' },
  ] }));
  assert.deepEqual(seen, []);
  watch.dispose();
});


test('a host registration timeout is reported as timeout', async () => {
  const f = fixture();
  const watch = new RpcPlatform(f.client, init).watchExactFiles(request, () => {});
  f.reject(new ResponseError(ErrorCodes.WatchRegistrationTimeout, 'Watch registration timed out'));
  assert.deepEqual(await watch.ready, { ready: false, reason: 'timeout' });
});
