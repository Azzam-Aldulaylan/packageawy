import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { RequestDelivery, RequestHistory } from '../out/host/requestContext.js';
import { REPLY_FLOWS, REQUEST_FAMILIES, isHostToWebviewMessage, isOperationRequest } from '../out/host/webviewProtocol.js';
import { isValidOutbound } from '../out/host/outboundValidation.js';
import { immutableJsonCopy, immutableJsonArray, createImmutableAttributionList, immutablePatchedVersion } from '../out/core/immutableJson.js';
import { constructPipelineSnapshot, outboundSnapshot } from './helpers/outbound-snapshot.mjs';

const error = { code: 'UNAVAILABLE', message: 'Try again.' };
const cases = [
  ['refresh', { status: 'fatal-error', error }],
  ['load-upgrade-targets', { status: 'upgrade-targets-error', package: 'pkg', requestId: 'targets', error }],
  ['upgrade', { status: 'upgrade-error', package: 'pkg', requestId: 'analysis', error }],
  ['confirm-upgrade', { status: 'upgrade-error', package: 'pkg', analysisId: 'analysis', error }],
  ['bulk-remove', { status: 'remove-error', package: 'pkg', error }],
  ['confirm-remove', { status: 'remove-error', package: 'pkg', error }],
  ['analyze-remediation', { status: 'remediation-error', package: 'pkg', error }],
  ['confirm-remediation', { status: 'remediation-unavailable', analysisId: 'analysis', message: 'Check again.' }],
  ['where-used', { status: 'usage-error', package: 'pkg', projectId: 'wire-project', sessionId: 'dialog', attemptId: 'usage', generation: 2, error }],
  ['analyze-cleanup', { status: 'cleanup-error', error }],
  ['analyze-smart-cleanup-metadata', { status: 'smart-cleanup-metadata-error', requestId: 'metadata', error }],
  ['analyze-removal-impact', { status: 'removal-impact-error', requestId: 'impact', packages: ['pkg'], error }],
  ['retry-upgrade-enrichment', { status: 'upgrade-enrichment-result', refreshId: 'refresh', package: 'pkg', outcome: 'failed', error }],
  ['restore-smart-cleanup', { status: 'smart-cleanup-backup', analysisId: 'backup', outcome: 'unavailable' }],
  ['apply-recovery', { status: 'recovery', recovery: { state: 'none', message: '', files: [], claim: null, canDismiss: false, canApply: false } }],
  ['query-operation-status', { status: 'operation-status', operationId: 'operation', operationKind: 'change', outcome: 'settled', admission: 'blocked' }],
  ['reveal-check-terminal', { status: 'check-terminal', commandId: 'check', available: false }],
];

test('outbound regression cases cover every reply family', () => {
  assert.deepEqual(new Set(cases.map(([action]) => REQUEST_FAMILIES[action])), new Set(Object.keys(REPLY_FLOWS)));
});

for (const [action, payload] of cases) for (const malformed of [false, true]) {
  test(`${REQUEST_FAMILIES[action]} validates before completion and caching, malformed ${malformed}`, async () => {
    const history = new RequestHistory(), logs = [];
    const delivery = new RequestDelivery(() => createHash('sha256').update('raw-project').digest('hex'), () => 'allowed', history);
    const request = { type: action, request: { id: randomUUID(), epoch: delivery.epoch }, attemptId: 'usage' };
    const context = delivery.context(request), change = isOperationRequest(request);
    history.register(context, '/project', change);
    if (change) history.settle(history.operation(context.id), 'settled');
    await delivery.run(context, async () => {
      const message = malformed ? { ...payload, unexpected: 'private payload must never enter logs' } : payload;
      const prepared = delivery.prepare(message, issue => logs.push(issue));
      assert.ok(isHostToWebviewMessage(prepared));
      assert.equal(prepared.delivery.context.id, context.id);
      assert.equal(delivery.answered(), true);
      const { delivery: envelope, sessionEpoch, ...actual } = prepared;
      if (!malformed) assert.deepEqual(actual, payload);
      else {
        assert.equal(prepared.status, 'display-unavailable');
        assert.deepEqual(prepared.request, context);
        assert.equal(prepared.facts.outcome, action === 'query-operation-status' || change ? 'settled' : 'running');
        assert.equal(prepared.facts.admission, action === 'query-operation-status' ? 'blocked' : 'allowed');
        assert.deepEqual(logs, [{ type: payload.status, family: context.family, fieldPath: '$' }]);
      }
      if (change) {
        assert.deepEqual(history.reply(context.id), prepared);
        assert.equal(history.operation(context.id).outcome, 'settled');
      } else assert.equal(history.facts(context.id, 'read-only', 'allowed').outcome, 'answered');
    }, request);
  });
}

for (const bad of [
  { status: 'cleanup-analyzing', scanned: NaN, total: 1 },
  { status: 'cleanup-analyzing', scanned: 0, total: Infinity },
  Object.defineProperty({ status: 'cleanup-analyzing' }, 'scanned', { enumerable: true, get() { throw new Error('private getter'); } }),
]) test('invalid progress and a throwing logger never answer the attempt', async () => {
  const history = new RequestHistory(), delivery = new RequestDelivery(() => 'wire', () => 'allowed', history);
  const context = delivery.context({ type: 'analyze-cleanup' });
  history.register(context, '/project', false);
  await delivery.run(context, async () => {
    assert.doesNotThrow(() => assert.equal(delivery.prepare(bad, () => { throw new Error('private log error'); }), undefined));
    assert.equal(delivery.answered(), false);
    assert.equal(history.facts(context.id, 'read-only', 'allowed').outcome, 'running');
    assert.equal(delivery.prepare({ status: 'cleanup-error', error }).status, 'cleanup-error');
  });
});

test('cyclic replies use a fallback even when admission lookup and logging throw', async () => {
  const delivery = new RequestDelivery(() => 'wire', () => { throw new Error('private admission'); });
  const context = delivery.context({ type: 'upgrade' });
  await delivery.run(context, async () => {
    const payload = { status: 'upgrade-error', package: 'pkg' }; payload.error = payload;
    const result = delivery.prepare(payload, () => { throw new Error('private log'); });
    assert.equal(result.status, 'display-unavailable');
    assert.equal(result.facts, undefined);
    assert.ok(isHostToWebviewMessage(result));
  });
});

test('explicit envelopes validate outside an active request without reclassifying progress or broadcasts', () => {
  const delivery = new RequestDelivery(() => 'wire', () => 'allowed');
  const context = delivery.context({ type: 'upgrade' });
  const envelope = { kind: 'reply', context };
  const terminal = delivery.prepare({ status: 'upgrade-error', error: null, delivery: envelope });
  assert.equal(terminal.status, 'display-unavailable');
  assert.deepEqual(terminal.request, context);
  assert.equal(delivery.prepare({ status: 'upgrade-analyzing', phase: null, delivery: envelope }), undefined);
  assert.equal(delivery.prepare({ status: 'upgrade-error', delivery: { kind: 'broadcast', projectId: 'wire', epoch: delivery.epoch } }), undefined);
});

for (const findings of [new Array(1), [undefined], Object.assign(new Array(1), { privateKey: 'private value' })]) {
  test('arrays that JSON would change are rejected before serialization', async () => {
    const delivery = new RequestDelivery(() => 'wire', () => 'allowed');
    const context = delivery.context({ type: 'analyze-cleanup' });
    await delivery.run(context, async () => {
      assert.equal(delivery.prepare({ status: 'cleanup-result', findings, analyzedAt: 'now', cacheExpiresAt: 'later' }).status, 'display-unavailable');
    });
  });
}

test('unknown broadcast types and extra keys never enter bounded diagnostic metadata', () => {
  const delivery = new RequestDelivery(() => 'wire', () => 'allowed'), logs = [];
  assert.equal(delivery.prepare({ status: 'private payload sentinel', privateKey: 'private value' }, issue => logs.push(issue)), undefined);
  assert.deepEqual(logs, [{ type: 'unknown', family: 'broadcast', fieldPath: '$' }]);
});

test('an accessor-backed explicit context cannot classify a reply outside an active request', () => {
  const delivery = new RequestDelivery(() => 'wire', () => 'allowed');
  const context = delivery.context({ type: 'upgrade' });
  let reads = 0;
  const supplied = Object.defineProperty({ ...context }, 'family', { enumerable: true, get() { reads++; return context.family; } });
  const result = delivery.prepare({ status: 'upgrade-error', error: null, delivery: { kind: 'reply', context: supplied } });
  assert.equal(result, undefined);
  assert.equal(reads, 0);
});

for (const [field, invalid] of [
  ['attemptId', 42], ['attemptId', ''], ['attemptId', null], ['attemptId', undefined],
  ['projectId', 42], ['sessionId', null], ['generation', -1], ['generation', '2'],
]) test(`malformed usage correlation ${field}=${invalid} answers the foreground attempt`, async () => {
  const history = new RequestHistory();
  const delivery = new RequestDelivery(() => 'wire-project', () => 'allowed', history);
  const request = { type: 'where-used', attemptId: 'foreground' };
  const context = delivery.context(request);
  history.register(context, '/project', false);
  await delivery.run(context, async () => {
    const result = delivery.prepare({ status: 'usage-result', package: 'pkg', analysis: null,
      projectId: 'wire-project', sessionId: 'dialog', attemptId: 'replacement', generation: 2, [field]: invalid });
    assert.equal(result.status, 'display-unavailable');
    assert.deepEqual(result.delivery, { kind: 'reply', context });
    assert.equal(delivery.answered(), true);
    assert.equal(history.facts(context.id, 'read-only', 'allowed').outcome, 'answered');
  }, request);
});

test('valid replacement correlation stays a broadcast even when its payload is malformed', async () => {
  const history = new RequestHistory();
  const delivery = new RequestDelivery(() => 'wire-project', () => 'allowed', history);
  const request = { type: 'where-used', attemptId: 'foreground' };
  const context = delivery.context(request);
  history.register(context, '/project', false);
  await delivery.run(context, async () => {
    const replacement = { status: 'usage-error', package: 'pkg', error,
      projectId: 'wire-project', sessionId: 'dialog', attemptId: 'replacement', generation: 2 };
    assert.equal(delivery.prepare(replacement).delivery.kind, 'broadcast');
    assert.equal(delivery.prepare({ ...replacement, error: null }), undefined);
    assert.equal(delivery.answered(), false);
    assert.equal(history.facts(context.id, 'read-only', 'allowed').outcome, 'running');
  }, request);
});

test('a throwing correlation accessor also falls back through the foreground request', async () => {
  const history = new RequestHistory();
  const delivery = new RequestDelivery(() => 'wire-project', () => 'allowed', history);
  const request = { type: 'where-used', attemptId: 'foreground' };
  const context = delivery.context(request);
  history.register(context, '/project', false);
  await delivery.run(context, async () => {
    const message = { status: 'usage-result', package: 'pkg', analysis: null,
      projectId: 'wire-project', sessionId: 'dialog', generation: 2 };
    Object.defineProperty(message, 'attemptId', { enumerable: true, get() { throw new Error('private getter'); } });
    assert.equal(delivery.prepare(message).status, 'display-unavailable');
    assert.equal(delivery.answered(), true);
    assert.equal(history.facts(context.id, 'read-only', 'allowed').outcome, 'answered');
  }, request);
});

test('serialization checks memoize shared subtrees per message and still detect back edges', () => {
  const shared = { code: 'UNAVAILABLE', message: 'Try again.' };
  const message = { status: 'fatal-error', error: shared,
    delivery: { kind: 'broadcast', projectId: 'wire', epoch: 'epoch' } };
  // Nested payload extras are accepted by the shared guard and still require
  // serialization checks, including cycles behind a shared DAG.
  message.error.extra = { first: shared };
  assert.equal(isValidOutbound(message), false);
  message.error.extra = { first: { value: 'safe' } };
  message.error.extra.second = message.error.extra.first;
  assert.equal(isValidOutbound(message), true);
  Object.defineProperty(message.error.extra.first, 'value', { enumerable: true, get() { assert.fail('getters must not run'); } });
  assert.equal(isValidOutbound(message), false, 'a new message validation must inspect mutated objects again');
});

test('a shared object is inspected only once in one outbound message', () => {
  let inspections = 0;
  const shared = new Proxy({ value: 'safe' }, {
    getOwnPropertyDescriptor(target, key) { inspections++; return Reflect.getOwnPropertyDescriptor(target, key); },
  });
  const message = { status: 'fatal-error', error: { code: 'UNAVAILABLE', message: 'Try again.',
    nested: Array.from({ length: 500 }, () => shared) },
    delivery: { kind: 'broadcast', projectId: 'wire', epoch: 'epoch' } };
  assert.equal(isValidOutbound(message), true);
  assert.equal(inspections, 1);
});

for (const value of [
  Object.defineProperty({}, 'hidden', { value: 'private' }),
  { [Symbol('private')]: 'private' },
  { nested: () => 'private' }, { nested: 1n }, new Date(),
  Object.defineProperty({}, 'accessor', { enumerable: true, set(_value) {} }),
]) test('non-plain nested payloads still fail serialization validation', () => {
  assert.equal(isValidOutbound({ status: 'fatal-error', error: { code: 'UNAVAILABLE', message: 'Try again.', value },
    delivery: { kind: 'broadcast', projectId: 'wire', epoch: 'epoch' } }), false);
});

test('pipeline snapshots own a deeply frozen copy, isolated from later caller mutations', () => {
  let source;
  const message = outboundSnapshot(1, rows => { source = rows; });
  const expected = structuredClone(message);
  const delivery = new RequestDelivery(() => 'wire', () => 'allowed');
  // DashboardController.postSnapshot copies wrappers when adding badge state.
  message.data = { ...message.data };
  assert.deepEqual(delivery.prepare(message), expected);
  assert.notEqual(message.data.rows, source);
  source[0].advisories[0].advisory.id = NaN;
  source[0].name = 42;
  source[0] = { get name() { assert.fail('source replacements must not be read'); } };
  source.toJSON = () => { assert.fail('source hooks must not run'); };
  assert.deepEqual(delivery.prepare(message), expected);
  assert.doesNotThrow(() => JSON.stringify(message));
  for (const node of [message.data.rows, message.data.rows[0], message.data.rows[0].advisories,
    message.data.rows[0].advisories[0], message.data.rows[0].advisories[0].path,
    message.data.rows[0].advisories[0].patchedVersion, message.data.rows[0].advisories[0].advisory]) {
    assert.ok(Object.isFrozen(node));
    assert.throws(() => { node.toJSON = () => 1n; }, TypeError);
    assert.throws(() => Object.defineProperty(node, 'getter', { get() { assert.fail('must not run'); } }), TypeError);
  }
  assert.throws(() => { message.data.rows[0] = source[0]; }, TypeError);
  assert.throws(() => { message.data.rows[0].name = 42; }, TypeError);
  assert.throws(() => { message.data.rows[0].advisories[0].advisory.id = NaN; }, TypeError);
  message.data.rows = structuredClone(expected.data.rows);
  message.data.rows[0].name = 42;
  assert.equal(delivery.prepare(message), undefined, 'replacement graphs still use the deep walk and shared guard');
});

for (const invalid of [
  value => { value.extra = value; },
  value => { value.extra = Infinity; },
  value => { value.extra = () => {}; },
  value => { value.extra = 1n; },
  value => { value.extra = new Date(); },
  value => { value.extra = new Array(1); },
  value => { value.extra = [undefined]; },
]) test('pipeline snapshot hazards are dropped or answer their request with a fallback', async () => {
  const message = outboundSnapshot(1, rows => invalid(rows[0]));
  const delivery = new RequestDelivery(() => 'wire', () => 'allowed');
  assert.equal(delivery.prepare(message), undefined);
  const { delivery: _broadcast, ...payload } = message;
  const context = delivery.context({ type: 'refresh' });
  await delivery.run(context, async () => {
    const fallback = delivery.prepare(payload);
    assert.equal(fallback.status, 'display-unavailable');
    assert.deepEqual(fallback.request, context);
    assert.equal(delivery.answered(), true);
  });
});

test('snapshot status cannot opt unidentified data out of accessor protection', () => {
  const message = structuredClone(outboundSnapshot(1));
  let reads = 0;
  Object.defineProperty(message.data.rows[0], 'name', {
    enumerable: true, get() { reads++; return 'package-0'; },
  });
  assert.equal(isValidOutbound(message), false);
  assert.equal(reads, 0);
});

test('pipeline provenance does not exempt delivery envelopes from descriptor validation', () => {
  const message = outboundSnapshot(1);
  let reads = 0;
  Object.defineProperty(message.delivery, 'projectId', {
    enumerable: true, get() { reads++; return 'project'; },
  });
  assert.equal(isValidOutbound(message), false);
  assert.equal(reads, 0);
});

test('snapshot metadata keeps accessor protection alongside pipeline rows', () => {
  const message = outboundSnapshot(1);
  let reads = 0;
  Object.defineProperty(message.data.project, 'label', {
    enumerable: true, get() { reads++; return 'project'; },
  });
  assert.equal(isValidOutbound(message), false);
  assert.equal(reads, 0);
});

test('coordinator terminal replies reject nested accessors before reading or caching them', async () => {
  const history = new RequestHistory();
  const delivery = new RequestDelivery(() => 'wire', () => 'allowed', history);
  const context = delivery.context({ type: 'confirm-upgrade' });
  history.register(context, '/project', true);
  await delivery.run(context, async () => {
    let reads = 0;
    const payload = { status: 'upgrade-error', error: { code: 'UNAVAILABLE' } };
    Object.defineProperty(payload.error, 'message', {
      enumerable: true, get() { reads++; return 'Try again.'; },
    });
    const result = delivery.prepare(payload);
    assert.equal(result.status, 'display-unavailable');
    assert.equal(history.reply(context.id).status, 'display-unavailable');
    assert.equal(reads, 0);
  });
});

test('caller-built row getters are rejected by the producer boundary without a read', async () => {
  let reads = 0;
  const message = outboundSnapshot(1, rows => Object.defineProperty(rows[0], 'name', {
    enumerable: true, get() { reads++; return 'package-0'; },
  }));
  assert.equal(isValidOutbound(message), false);
  const delivery = new RequestDelivery(() => 'wire', () => 'allowed');
  const context = delivery.context({ type: 'refresh' });
  const { delivery: _envelope, ...payload } = message;
  await delivery.run(context, async () => {
    assert.equal(delivery.prepare(payload).status, 'display-unavailable');
    assert.equal(delivery.answered(), true);
  });
  assert.equal(reads, 0);
});

for (const select of [rows => rows, rows => rows[0], rows => rows[0].advisories,
  rows => rows[0].advisories[0].advisory, rows => rows[0].advisories[0].path]) {
  for (const enumerable of [false, true]) for (const accessor of [false, true]) {
    test(`producer rejects object/array toJSON hooks (enumerable=${enumerable}, accessor=${accessor})`, async () => {
      let calls = 0;
      const hook = () => { calls++; return 1n; };
      const message = outboundSnapshot(1, rows => Object.defineProperty(select(rows), 'toJSON', {
        enumerable, ...(accessor ? { get() { calls++; return hook; } } : { value: hook }),
      }));
      assert.equal(isValidOutbound(message), false);
      const delivery = new RequestDelivery(() => 'wire', () => 'allowed');
      assert.equal(delivery.prepare(message), undefined);
      const context = delivery.context({ type: 'refresh' });
      const { delivery: _envelope, ...payload } = message;
      await delivery.run(context, async () => {
        const result = delivery.prepare(payload);
        assert.equal(result.status, 'display-unavailable');
        assert.equal(delivery.answered(), true);
        assert.doesNotThrow(() => JSON.stringify(result));
      });
      assert.equal(calls, 0);
    });
  }
}

for (const key of ['valueOf', 'toString', Symbol.toPrimitive, Symbol.iterator]) {
  test(`producer rejects other executable object/array hooks: ${String(key)}`, () => {
    for (const select of [rows => rows, rows => rows[0]]) {
      let calls = 0;
      const message = outboundSnapshot(1, rows => Object.defineProperty(select(rows), key, {
        enumerable: true, value() { calls++; return 'unsafe'; },
      }));
      assert.equal(isValidOutbound(message), false);
      assert.equal(calls, 0);
    }
  });
}

test('frozen row graphs also reject toJSON added to shared prototypes after construction', () => {
  const message = outboundSnapshot(1);
  for (const prototype of [Object.prototype, Array.prototype]) {
    let calls = 0;
    try {
      Object.defineProperty(prototype, 'toJSON', { configurable: true, get() { calls++; return () => 1n; } });
      assert.equal(isValidOutbound(message), false);
      assert.equal(calls, 0);
    } finally {
      delete prototype.toJSON;
    }
    assert.equal(isValidOutbound(message), true);
  }
});

test('unrecognized frozen arrays and mutable replacements keep descriptor protection', () => {
  const message = outboundSnapshot(1);
  for (const frozen of [false, true]) {
    const rows = structuredClone(message.data.rows);
    let reads = 0;
    Object.defineProperty(rows[0], 'name', { enumerable: true, get() { reads++; return 'package-0'; } });
    message.data.rows = frozen ? Object.freeze(rows) : rows;
    assert.equal(isValidOutbound(message), false);
    assert.equal(reads, 0);
  }
});

test('frozen row arrays reject serialization hooks inserted into the shared prototype chain', () => {
  const message = outboundSnapshot(1);
  const original = Object.getPrototypeOf(Array.prototype);
  let calls = 0;
  try {
    Object.setPrototypeOf(Array.prototype, { get toJSON() { calls++; return () => 1n; } });
    assert.equal(isValidOutbound(message), false);
    assert.equal(calls, 0);
  } finally {
    Object.setPrototypeOf(Array.prototype, original);
  }
  assert.equal(isValidOutbound(message), true);
});

test('a sparse array with an expando cannot acquire the frozen graph exemption', () => {
  const message = outboundSnapshot(1, rows => {
    delete rows[0];
    rows.extra = 'not an array slot';
  });
  assert.equal(isValidOutbound(message), false);
});

test('prepare rejects original top-level accessors before classification, spread, fallback, or caching', async () => {
  for (const field of ['error', 'facts', 'delivery']) {
    const history = new RequestHistory();
    const delivery = new RequestDelivery(() => 'wire', () => 'allowed', history);
    const context = delivery.context({ type: 'confirm-upgrade' });
    history.register(context, '/project', true);
    history.settle(history.operation(context.id), 'settled');
    let reads = 0;
    const payload = { status: 'upgrade-error', package: 'pkg', error };
    Object.defineProperty(payload, field, { enumerable: true, get() { reads++; return error; } });
    assert.equal(isValidOutbound(payload), false);
    await delivery.run(context, async () => {
      const prepared = delivery.prepare(payload);
      assert.equal(prepared.status, 'display-unavailable');
      assert.equal(delivery.answered(), true);
      assert.equal(history.reply(context.id).status, 'display-unavailable');
      assert.equal(history.operation(context.id).outcome, 'settled');
    });
    assert.equal(reads, 0, field);
  }
});

test('prepare never executes status or correlation accessors or status coercion hooks', async () => {
  const delivery = new RequestDelivery(() => 'wire', () => 'allowed');
  const context = delivery.context({ type: 'upgrade' });
  let reads = 0;
  await delivery.run(context, async () => {
    assert.equal(delivery.prepare(Object.defineProperty({ error }, 'status', {
      enumerable: true, get() { reads++; return 'upgrade-error'; },
    })), undefined);
    assert.equal(delivery.prepare({ status: { [Symbol.toPrimitive]() { reads++; return 'upgrade-error'; } }, error }), undefined);
    assert.equal(delivery.answered(), false);
  });
  const request = { type: 'where-used', attemptId: 'foreground' };
  const usage = delivery.context(request);
  await delivery.run(usage, async () => {
    const payload = { status: 'usage-error', package: 'pkg', error, projectId: 'wire', sessionId: 'dialog', generation: 2 };
    Object.defineProperty(payload, 'attemptId', { enumerable: true, get() { reads++; return 'replacement'; } });
    assert.equal(delivery.prepare(payload).status, 'display-unavailable');
    assert.equal(delivery.answered(), true);
  }, request);
  assert.equal(reads, 0);
});


test('pipeline factory graphs remain immutable and replacements retain the hazard checks', () => {
  const message = constructPipelineSnapshot(2);
  assert.equal(isValidOutbound(message), true);
  const rows = message.data.rows;
  for (const node of [rows, rows[0], rows[0].advisories, rows[0].advisories[0],
    rows[0].advisories[0].advisory, rows[0].advisories[0].path, rows[0].advisories[0].patchedVersion]) {
    assert.ok(Object.isFrozen(node));
    assert.throws(() => Object.defineProperty(node, 'toJSON', { value() { assert.fail('must not run'); } }), TypeError);
  }
  message.data.rows = [...rows];
  message.data.rows[0] = { ...rows[0], get name() { assert.fail('replacement getter must not run'); } };
  assert.equal(isValidOutbound(message), false);
});

for (const field of ['advisory', 'path', 'patchedVersion']) test(`attribution factories audit unowned ${field} before retaining it`, () => {
  const source = { advisory: { id: 1, severity: 'high', title: 'Title', url: 'https://example.com', vulnerableVersions: '<2' },
    path: ['root', 'leaf'], patchedVersion: { status: 'known', version: '2.0.0' } };
  const list = createImmutableAttributionList();
  list.append(source.advisory, 'leaf', '1.0.0', source.path, source.patchedVersion);
  const entries = list.finish();
  const expected = structuredClone(entries);
  Object.defineProperty(source[field], 'toJSON', { get() { assert.fail('source hook must not run'); } });
  assert.deepEqual(entries, expected);
  assert.doesNotThrow(() => JSON.stringify(entries));
  assert.throws(() => createImmutableAttributionList().append(source.advisory, 'leaf', '1.0.0', source.path, source.patchedVersion));
  assert.throws(() => list.append(source.advisory, 'leaf', '1.0.0', source.path, source.patchedVersion));
});

test('generic frozen copies preserve own prototype-named data and reject executable replacements', () => {
  const source = JSON.parse('{"__proto__":{"safe":true},"constructor":"data"}');
  const copy = immutableJsonCopy(source);
  assert.ok(Object.hasOwn(copy, '__proto__'));
  assert.equal(Object.getPrototypeOf(copy), Object.prototype);
  assert.deepEqual(copy, source);
  const unsafe = Object.defineProperty({}, 'hidden', { get() { assert.fail('must not run'); } });
  assert.throws(() => immutableJsonArray(unsafe));
  assert.throws(() => immutablePatchedVersion('known', unsafe));
});
