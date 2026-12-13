import test from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import vm from 'node:vm';
import { REQUEST_FAMILIES } from '../out/host/webviewProtocol.js';

const bundle = await build({ entryPoints: ['webview/src/pendingRequests.ts'], bundle: true, write: false, platform: 'node', format: 'cjs' });
const module = { exports: {} }; vm.runInNewContext(bundle.outputFiles[0].text, { module, exports: module.exports });
const { createPendingRequests } = module.exports;
function fixture() {
  let mono = 0, wall = 0, sequence = 0;
  const queries = [], retired = [], unavailable = [];
  const pending = createPendingRequests({ monotonic: () => mono, wall: () => wall,
    query: id => { const query = { id: `query-${++sequence}`, operationId: id }; queries.push(query); return query.id; },
    retire: id => retired.push(id), unavailable: read => unavailable.push(read.context.id) });
  const request = (id, type = 'where-used') => {
    const message = { type, package: 'pkg', projectId: 'wire-project', sessionId: 'dialog', attemptId: id, request: { id, epoch: 'epoch' } };
    pending.register(message, 'wire-project'); return message;
  };
  const reply = (request, status) => ({ status, delivery: { kind: 'reply', context: { ...request.request, action: request.type,
    family: REQUEST_FAMILIES[request.type], projectId: 'wire-project' } } });
  const advance = ms => { const end = mono + ms; while (mono < end) { const step = Math.min(1000, end - mono); mono += step; wall += step; pending.tick(); } };
  const jump = (wallStep, monoStep) => { wall += wallStep; mono += monoStep; pending.tick(); };
  return { pending, queries, retired, unavailable, request, reply, advance, jump,
    elapse(wallStep, monoStep) { wall += wallStep; mono += monoStep; } };
}

test('the terminal and deadline boundary is deterministic in either delivery order', () => {
  for (const first of ['terminal', 'deadline']) {
    const f = fixture(), request = f.request('attempt');
    f.advance(44_000);
    if (first === 'terminal') f.pending.receive(f.reply(request, 'usage-result'));
    f.advance(1_000);
    if (first === 'deadline') f.pending.receive(f.reply(request, 'usage-result'));
    assert.deepEqual(f.unavailable, first === 'terminal' ? [] : ['attempt']);
    f.advance(90_000); assert.equal(f.queries.length, 0, 'there is no automatic retry or polling');
  }
});

test('wall time advancing while monotonic time freezes queries once and the query has its own fixed limit', () => {
  const f = fixture(), request = f.request('attempt'); f.advance(44_000); f.jump(120_000, 0);
  assert.deepEqual(f.unavailable, []); assert.equal(f.queries.length, 1);
  f.advance(14_000); f.pending.receive(f.reply(request, 'usage-analyzing'));
  f.advance(1_000); assert.deepEqual(f.unavailable, ['attempt']);
  assert.ok(f.retired.includes(f.queries[0].id));
});

test('a second suspend cannot keep an existing reconciliation alive forever', () => {
  const f = fixture(); f.request('attempt'); f.jump(120_000, 120_000); f.jump(120_000, 0);
  assert.equal(f.queries.length, 1); assert.deepEqual(f.unavailable, ['attempt']);
});

test('a successful running reconciliation grants a fresh silence window and ignores old query answers', () => {
  const f = fixture(); f.request('attempt'); f.jump(120_000, 120_000);
  const query = f.queries[0];
  const answer = { status: 'operation-status', operationId: 'attempt', operationKind: 'read-only', outcome: 'running', admission: 'blocked',
    delivery: { kind: 'reply', context: { id: query.id, action: 'query-operation-status', family: 'operation-status', epoch: 'epoch', projectId: 'wire-project' } } };
  assert.equal(f.pending.receive(answer), false);
  f.advance(44_000); assert.deepEqual(f.unavailable, []);
  f.pending.receive(answer); f.advance(1_000); assert.deepEqual(f.unavailable, ['attempt']);
});

test('host and document visibility must both resume before reconciliation starts', () => {
  const f = fixture(); f.request('attempt'); f.pending.visibility('document', false); f.pending.visibility('host', false);
  f.advance(120_000); f.pending.visibility('document', true); assert.equal(f.queries.length, 0);
  f.pending.visibility('host', true); assert.equal(f.queries.length, 1); assert.deepEqual(f.unavailable, []);
  f.pending.visibility('host', true); assert.equal(f.queries.length, 1);
});

test('changes and recovery receive no W1 deadline while manual queries have a 15 second limit', () => {
  const f = fixture();
  for (const type of ['confirm-upgrade', 'use-smart-plan', 'confirm-remove', 'confirm-remediation', 'start-recovery', 'apply-recovery', 'dismiss-recovery', 'show-log']) f.request(type, type);
  f.request('manual', 'query-operation-status'); f.advance(14_000); assert.deepEqual(f.unavailable, []);
  f.advance(1_000); assert.deepEqual(f.unavailable, ['manual']);
  f.advance(180_000); assert.deepEqual(f.unavailable, ['manual']); assert.deepEqual(f.queries, []);
});

test('supersession, dismissal and unmount retire display ownership and reconciliation queries', () => {
  const f = fixture(); f.request('first'); f.request('second'); assert.ok(f.retired.includes('first'));
  f.jump(60_000, 60_000); f.pending.clear();
  assert.ok(f.retired.includes('second')); assert.ok(f.retired.includes(f.queries[0].id));
  f.advance(120_000); assert.deepEqual(f.unavailable, []);
});

test('a duplicate visible host signal cannot hide the clock gap after wake', () => {
  const f = fixture(); f.request('attempt'); f.advance(44_000); f.elapse(120_000, 0);
  f.pending.visibility('host', true); f.pending.tick();
  assert.equal(f.queries.length, 1); assert.deepEqual(f.unavailable, []);
});

test('a manual status answer after its wall deadline is ignored even before the next tick', () => {
  const f = fixture(), request = f.request('query', 'query-operation-status');
  f.elapse(16_000, 0);
  assert.equal(f.pending.receive({ ...f.reply(request, 'operation-status'), outcome: 'settled' }), false);
  assert.deepEqual(f.unavailable, ['query']);
});

test('a confirmed prompt wait still expires after host silence and a lost reconciliation', () => {
  for (const resume of [false, true]) {
    const f = fixture(), request = f.request('prompt', 'refresh');
    f.pending.receive({ ...f.reply(request, 'request-liveness'), sequence: 1, waitingForUser: true });
    if (resume) {
      f.pending.visibility('host', false); f.advance(720_000); f.pending.visibility('host', true);
      f.advance(15_000);
    } else f.advance(45_000);
    assert.deepEqual(f.unavailable, ['prompt']);
  }
});
