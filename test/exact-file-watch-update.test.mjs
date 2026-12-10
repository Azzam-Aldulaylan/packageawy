import assert from 'node:assert/strict';
import test from 'node:test';
import { PassThrough } from 'node:stream';
import { RpcPlatform } from '../out/host/platform/rpc/rpcPlatform.js';
import { registerRpcFileWatcher } from '../out/host/platform/rpc/rpcFileWatcher.js';
import { JsonRpcConnection, encodeMessage } from '../out/host/platform/rpc/jsonRpc.js';
import { fakeClient, init } from './helpers/rpc-client.mjs';
import { fixture, deferred, until, change } from './helpers/exact-watch-swap-fixtures.mjs';

const exact = { parent: '/work', pattern: '*', recursive: false, caseSensitivity: 'sensitive',
  files: ['/work/a'], structuralPaths: [] };
const replacement = { ...exact, files: ['/work/b'], structuralPaths: ['/work'] };

test('RPC exact replacement keeps the watch id and filters both rename paths before and after acknowledgement', async () => {
  const gate = deferred();
  const client = fakeClient({ 'files/watchExact': () => gate.promise });
  const platform = new RpcPlatform(client, init());
  const seen = [];
  const watch = platform.watchExactFiles(exact, event => seen.push(event));
  await watch.ready;
  let settled = false;
  const updating = watch.updateExact(replacement).then(result => { settled = true; return result; });
  const { watchId } = client.requests[0].params;
  const events = [{ kind: 'change', path: '/work/a' }, { kind: 'change', path: '/work/b' },
    { kind: 'rename', oldPath: '/work/b', path: '/elsewhere/b' }, { kind: 'delete', path: '/work' }];
  client.emit('files/didChange', { watchId, eventVersion: 1, events });
  assert.deepEqual(seen, events.slice(1));
  assert.equal(settled, false);
  gate.resolve({ ready: true, version: 1 });
  assert.deepEqual(await updating, { ready: true, stage: 'parents-loaded' });
  assert.deepEqual(client.requests.map(({ method, params }) => [method, params.watchId]),
    [['files/watch', watchId], ['files/watchExact', watchId]]);
  assert.deepEqual(client.requests[1].params.exact, replacement);
  assert.equal((await watch.updateExact({ ...replacement, parent: '/other' })).reason, 'rejected');
  assert.equal((await watch.updateExact({ ...replacement, caseSensitivity: 'insensitive' })).reason, 'rejected');
  assert.equal(client.requests.length, 2);
  watch.dispose();
  assert.equal((await watch.updateExact(exact)).reason, 'disposed');
  assert.equal(client.notifications.filter(item => item.method === 'files/unwatch').length, 1);
  platform.dispose();
});

for (const mode of ['malformed', 'rejected', 'disposed', 'disconnected', 'throw']) {
  test(`exact update ${mode} settles without reviving remote ownership`, async () => {
    const gate = deferred();
    const client = fakeClient({ 'files/watchExact': () => gate.promise });
    const watch = registerRpcFileWatcher(client, { watchId: 1, exact }, () => {}, () => {}, 15_000, () => {});
    await watch.ready;
    if (mode === 'throw') client.sendRequest = () => { throw Error('closed writer'); };
    const updating = watch.updateExact(replacement);
    await Promise.resolve();
    if (mode === 'malformed') gate.resolve({ ready: true, version: 2 });
    if (mode === 'rejected') gate.reject(Error('rejected'));
    if (mode === 'disposed') watch.dispose();
    if (mode === 'disconnected') watch.disconnect();
    assert.deepEqual(await updating, { ready: false, reason: {
      malformed: 'malformed-reply', rejected: 'rejected', disposed: 'disposed', disconnected: 'disconnected', throw: 'rejected',
    }[mode] });
    gate.resolve({ ready: true, version: 1 });
    watch.dispose();
    assert.equal(client.notifications.filter(item => item.method === 'files/unwatch').length, 1);
  });
}

for (const mode of ['timeout', 'dispose']) {
  test(`exact update ${mode} clears real transport bookkeeping and ignores late replies`, async () => {
    const input = new PassThrough(), output = new PassThrough();
    const connection = new JsonRpcConnection(input, output);
    connection.listen();
    const watch = registerRpcFileWatcher(connection, { watchId: 1, exact }, () => {}, () => {}, 5, () => {});
    input.write(encodeMessage({ jsonrpc: '2.0', id: 1, result: { ready: true, version: 1 } }));
    await watch.ready;
    const updating = watch.updateExact(replacement);
    assert.equal(connection.pending.size, 1);
    const keepAlive = setTimeout(() => {}, 1000);
    if (mode === 'dispose') watch.dispose();
    assert.equal((await updating).reason, mode === 'dispose' ? 'disposed' : 'timeout');
    clearTimeout(keepAlive);
    assert.equal(connection.pending.size, 0);
    input.write(encodeMessage({ jsonrpc: '2.0', id: 2, result: { ready: true, version: 1 } }));
    assert.equal(connection.pending.size, 0);
    watch.dispose(); connection.close();
  });
}


test('cancelled shared updates bound real RPC pending requests and settle obsolete waits', async t => {
  const input = new PassThrough(), output = new PassThrough();
  const connection = new JsonRpcConnection(input, output);
  const sent = [];
  // Observe the wire while leaving every replacement unanswered.
  const peer = new JsonRpcConnection(output, input);
  peer.onRequest('files/watch', params => { sent.push(params); return { ready: true, version: 1 }; });
  peer.onRequest('files/watchExact', params => { sent.push(params); return new Promise(() => {}); });
  connection.listen(); peer.listen();
  const platform = new RpcPlatform(connection, init());
  const accepted = [];
  const f = fixture({ watch: (request, listener) => platform.watchExactFiles(request, listener),
    onAcceptedEvent: ({ event }) => accepted.push(event) });
  t.after(() => { f.swapper.dispose(); platform.dispose(); connection.close(); peer.close(); });
  await f.commit();
  for (let i = 0; i < 300; i++) {
    f.values = [`/work/candidate-${i}`];
    const run = f.start({ context: 'same-project' });
    await until(() => sent.some(item => item.exact.files.includes(f.values[0])));
    run.cancel();
    assert.equal((await run.result).status, 'cancelled');
    assert.ok(connection.pending.size <= 1, `pending request count after cancellation ${i}: ${connection.pending.size}`);
    const { watchId } = sent[0];
    peer.sendNotification('files/didChange', { watchId, eventVersion: 1, events: [change('/work/a')] });
    assert.equal(accepted.length, i + 1, 'committed coverage survives pending replacement and cancellation');
  }
  // Only the latest restoration may still be waiting, all obsolete requests have settled.
  assert.ok(connection.pending.size <= 1);
  const [latestId] = connection.pending.keys();
  input.write(encodeMessage({ jsonrpc: '2.0', id: 2, result: { ready: true, version: 1 } }));
  if (latestId !== 2) assert.equal(connection.pending.has(latestId), true);
  input.write(encodeMessage({ jsonrpc: '2.0', id: latestId, result: { ready: true, version: 1 } }));
  await until(() => connection.pending.size === 0);
  f.values = ['/work/a'];
  await f.commit({ context: 'same-project' });
  assert.equal(sent.filter(item => item.glob === '*').length, 1);
  f.swapper.dispose();
  assert.equal(connection.pending.size, 0);
});
