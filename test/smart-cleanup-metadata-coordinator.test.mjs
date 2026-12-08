import assert from 'node:assert/strict';
import test from 'node:test';

import { SmartCleanupMetadataCoordinator } from '../out/host/smartCleanupMetadataCoordinator.js';
import { RequestDelivery, RequestHistory } from '../out/host/requestContext.js';
import { isHostToWebviewMessage } from '../out/host/webviewProtocol.js';
import { isValidOutbound } from '../out/host/outboundValidation.js';

function row(name, current) {
  return {
    name,
    current,
    wanted: current,
    latest: current,
    dev: false,
    optional: false,
    range: `^${current}`,
    advisories: [],
    worstSeverity: null,
    upgradeTo: null,
    upgradeReason: null,
  };
}

function harness(responses, overrides = {}) {
  const messages = [];
  let generation = 0;
  const source = {
    manifestText: '{"dependencies":{"old-package":"^1.0.0"}}',
    lockfileText: '{}',
    lockfilePath: '/workspace/package-lock.json',
    registry: 'https://registry.npmjs.org/',
    resolvedRegistry: { url: 'https://registry.npmjs.org/', source: 'default', scoped: {} },
    packageManager: 'npm',
    importerId: '.',
    lockfileName: 'package-lock.json',
  };
  const controller = {
    upgradeSource: source,
    lastResultRows: () => overrides.rows ?? [row('old-package', '1.0.0'), row('healthy-package', '2.0.0')],
  };
  const coordinator = new SmartCleanupMetadataCoordinator({
    sink: { postMessage: (message) => messages.push(message) },
    httpClient: {
      async get(url) {
        if (overrides.get !== undefined) return overrides.get(url);
        const response = responses.get(url);
        if (response === undefined) return { status: 404, headers: {}, body: '', wireBytes: 0 };
        return { status: 200, headers: {}, body: JSON.stringify(response), wireBytes: 100 };
      },
      async post() {
        throw new Error('not used');
      },
    },
    etagStore: { get: () => undefined, set: () => undefined },
    ensureController: async () => {
      if (overrides.ensureController !== undefined) return overrides.ensureController(controller);
      if (overrides.ensureControllerGate !== undefined) await overrides.ensureControllerGate;
      return controller;
    },
    isDisposed: () => false,
    sourceGeneration: () => generation,
    now: overrides.now,
  });
  return {
    coordinator,
    messages,
    source,
    controller,
    advanceSourceGeneration: () => { generation += 1; },
  };
}

test('Smart Cleanup reports deprecation for the exact installed version only', async () => {
  const responses = new Map([
    [
      'https://registry.npmjs.org/old-package/1.0.0',
      { name: 'old-package', version: '1.0.0', deprecated: 'Please use new-package instead' },
    ],
    [
      'https://registry.npmjs.org/healthy-package/2.0.0',
      { name: 'healthy-package', version: '2.0.0' },
    ],
  ]);
  const { coordinator, messages } = harness(responses);

  await coordinator.analyze('cleanup-1');

  const result = messages.at(-1);
  assert.equal(messages.every((message) => message.requestId === 'cleanup-1'), true);
  assert.equal(result.status, 'smart-cleanup-metadata-result');
  assert.equal(result.requestId, 'cleanup-1');
  assert.deepEqual(result.capability, { executionSupported: true });
  assert.deepEqual(result.unavailablePackages, []);
  assert.equal(result.findings.length, 1);
  assert.equal(result.findings[0].packageName, 'old-package');
  assert.equal(result.findings[0].evidence.suggestedReplacement, 'new-package');
  assert.deepEqual(coordinator.currentDeprecationEvidence(), {
    deprecatedPackages: ['old-package'],
    installedVersions: { 'old-package': '1.0.0', 'healthy-package': '2.0.0' },
  });
});

test('retained deprecation evidence is invalidated by source changes and cancellation', async () => {
  const responses = new Map([
    [
      'https://registry.npmjs.org/old-package/1.0.0',
      { name: 'old-package', version: '1.0.0', deprecated: 'No longer maintained' },
    ],
    [
      'https://registry.npmjs.org/healthy-package/2.0.0',
      { name: 'healthy-package', version: '2.0.0' },
    ],
  ]);
  const sourceChanged = harness(responses);
  await sourceChanged.coordinator.analyze('source-change');
  sourceChanged.advanceSourceGeneration();
  assert.equal(sourceChanged.coordinator.currentDeprecationEvidence(), undefined);

  const cancelled = harness(responses);
  await cancelled.coordinator.analyze('cancelled');
  cancelled.coordinator.cancel('cancelled');
  assert.equal(cancelled.coordinator.currentDeprecationEvidence(), undefined);
});

test('partial exact-version metadata never becomes completion-report authority', async () => {
  const responses = new Map([
    [
      'https://registry.npmjs.org/old-package/1.0.0',
      { name: 'old-package', version: '1.0.0', deprecated: 'No longer maintained' },
    ],
  ]);
  const { coordinator } = harness(responses);
  await coordinator.analyze('partial-evidence');
  assert.equal(coordinator.currentDeprecationEvidence(), undefined);
});

test('one exact-version metadata failure stays partial instead of losing successful evidence', async () => {
  const responses = new Map([
    [
      'https://registry.npmjs.org/old-package/1.0.0',
      { name: 'old-package', version: '1.0.0', deprecated: 'No longer maintained' },
    ],
  ]);
  const { coordinator, messages } = harness(responses);

  await coordinator.analyze('cleanup-2');

  const result = messages.at(-1);
  assert.equal(result.status, 'smart-cleanup-metadata-result');
  assert.equal(result.requestId, 'cleanup-2');
  assert.deepEqual(result.unavailablePackages, ['healthy-package']);
  assert.equal(result.findings.length, 1);
});

test('packages without exact registry-checkable installed versions are reported as unavailable', async () => {
  const workspaceRow = { ...row('workspace-package', null), range: 'workspace:*', unresolvable: 'workspace-link' };
  const { coordinator, messages } = harness(new Map(), { rows: [workspaceRow] });

  await coordinator.analyze('cleanup-skipped');

  const result = messages.at(-1);
  assert.equal(result.status, 'smart-cleanup-metadata-result');
  assert.deepEqual(result.unavailablePackages, ['workspace-package']);
  assert.deepEqual(result.findings, []);
});

for (const unavailable of [true, false]) test(`real metadata coordinator delivers more than 500 ${unavailable ? 'unavailable packages' : 'deprecation findings'}`, async () => {
  const rows = Array.from({ length: 601 }, (_, i) => row(`package-${i}`, '1.0.0'));
  const { coordinator, messages } = harness(new Map(), { rows, get: async url => unavailable
    ? { status: 404, headers: {}, body: '', wireBytes: 0 }
    : { status: 200, headers: {}, body: JSON.stringify({ name: url.split('/').at(-2), version: '1.0.0', deprecated: 'Retired' }), wireBytes: 100 } });
  const history = new RequestHistory();
  const delivery = new RequestDelivery(() => 'wire-project', () => 'allowed', history);
  const context = delivery.context({ type: 'analyze-smart-cleanup-metadata' });
  history.register(context, '/project', false);
  const delivered = [];
  coordinator.options.sink.postMessage = message => {
    messages.push(message);
    assert.equal(isHostToWebviewMessage(message), true, 'webview guard accepts coordinator output');
    const prepared = delivery.prepare(message);
    assert.equal(isValidOutbound(prepared), true, 'host outbound guard accepts coordinator output');
    assert.equal(prepared.status, message.status, 'the real result must not become display-unavailable');
    delivered.push(prepared);
  };
  await delivery.run(context, async () => {
    await coordinator.analyze('large-project');
    assert.equal(delivery.answered(), true);
  });
  const result = delivered.at(-1);
  assert.equal(result.status, 'smart-cleanup-metadata-result');
  assert.equal(result.unavailablePackages.length, unavailable ? rows.length : 0);
  assert.equal(result.findings.length, unavailable ? 0 : rows.length);
  if (unavailable) assert.deepEqual(new Set(result.unavailablePackages), new Set(rows.map(row => row.name)));
  assert.equal(history.facts(context.id, 'read-only', 'allowed').outcome, 'answered');
});

test('a watcher generation change rejects metadata even before in-memory source strings change', async () => {
  let release;
  const blocked = new Promise((resolve) => { release = resolve; });
  const responses = new Map();
  const harnessResult = harness(responses, {
    async get(url) {
      await blocked;
      const encodedName = url.includes('old-package') ? 'old-package' : 'healthy-package';
      const version = encodedName === 'old-package' ? '1.0.0' : '2.0.0';
      return {
        status: 200,
        headers: {},
        body: JSON.stringify({ name: encodedName, version }),
        wireBytes: 100,
      };
    },
  });

  const analysis = harnessResult.coordinator.analyze('stale-run');
  await new Promise((resolve) => setImmediate(resolve));
  harnessResult.advanceSourceGeneration();
  release();
  await analysis;

  const terminal = harnessResult.messages.at(-1);
  assert.equal(terminal.status, 'smart-cleanup-metadata-error');
  assert.equal(terminal.requestId, 'stale-run');
  assert.equal(terminal.error.code, 'STALE_SOURCE');
  assert.equal(
    harnessResult.messages.some((message) => message.status === 'smart-cleanup-metadata-result'),
    false
  );
});

test('source generation is captured before asynchronous controller acquisition', async () => {
  let releaseController;
  const controllerGate = new Promise((resolve) => { releaseController = resolve; });
  const harnessResult = harness(new Map(), { ensureControllerGate: controllerGate });

  const analysis = harnessResult.coordinator.analyze('controller-race');
  harnessResult.advanceSourceGeneration();
  releaseController();
  await analysis;

  assert.deepEqual(harnessResult.messages, [{
    status: 'smart-cleanup-metadata-error',
    requestId: 'controller-race',
    error: {
      code: 'STALE_SOURCE',
      message: 'Project dependencies changed during cleanup analysis. Analyze again.',
    },
  }]);
});

test('cancelling one request does not cancel a newer request id', async () => {
  let release;
  const blocked = new Promise((resolve) => { release = resolve; });
  const harnessResult = harness(new Map(), {
    async get(url) {
      await blocked;
      const encodedName = url.includes('old-package') ? 'old-package' : 'healthy-package';
      const version = encodedName === 'old-package' ? '1.0.0' : '2.0.0';
      return {
        status: 200,
        headers: {},
        body: JSON.stringify({ name: encodedName, version }),
        wireBytes: 100,
      };
    },
  });

  const analysis = harnessResult.coordinator.analyze('current-run');
  await new Promise((resolve) => setImmediate(resolve));
  harnessResult.coordinator.cancel('older-run');
  release();
  await analysis;

  assert.equal(harnessResult.messages.at(-1).status, 'smart-cleanup-metadata-result');
  assert.equal(harnessResult.messages.at(-1).requestId, 'current-run');
});

const healthyResponses = () => new Map([
  ['https://registry.npmjs.org/old-package/1.0.0', { name: 'old-package', version: '1.0.0' }],
  ['https://registry.npmjs.org/healthy-package/2.0.0', { name: 'healthy-package', version: '2.0.0' }],
]);
const terminal = (messages) => messages.filter((message) => message.status !== 'smart-cleanup-metadata-analyzing');

test('a newer request replaces a running one instead of being dropped', async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let calls = 0;
  const { coordinator, messages } = harness(healthyResponses(), {
    ensureController: async (controller) => {
      calls += 1;
      if (calls === 1) await gate;
      return controller;
    },
  });
  const first = coordinator.analyze('cleanup-1');
  await coordinator.analyze('cleanup-2');
  release();
  await first;
  assert.deepEqual(terminal(messages).map((message) => [message.status, message.requestId]), [
    ['smart-cleanup-metadata-result', 'cleanup-2'],
  ]);
});

test('a project that cannot be loaded still answers the request', async () => {
  const { coordinator, messages } = harness(healthyResponses(), { ensureController: async () => undefined });
  await coordinator.analyze('cleanup-1');
  assert.deepEqual(terminal(messages).map((message) => [message.status, message.requestId]), [
    ['smart-cleanup-metadata-error', 'cleanup-1'],
  ]);
});

test('a replaced run paused at its final check posts nothing and keeps the newer evidence', async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let calls = 0;
  const { coordinator, messages } = harness(healthyResponses(), {
    ensureController: async (controller) => {
      calls += 1;
      // Call 2 is run A's final check. Runs B's two calls pass straight through.
      if (calls === 2) await gate;
      return controller;
    },
  });
  const first = coordinator.analyze('cleanup-1');
  while (calls < 2) await new Promise((resolve) => setImmediate(resolve));
  await coordinator.analyze('cleanup-2');
  release();
  await first;
  assert.deepEqual(terminal(messages).map((message) => [message.status, message.requestId]), [
    ['smart-cleanup-metadata-result', 'cleanup-2'],
  ]);
  assert.ok(coordinator.currentDeprecationEvidence() !== undefined);
});


test('successful metadata is reused for five minutes with the current request id and no expiry renewal', async () => {
  let now = 1000, calls = 0;
  const f = harness(new Map(), { now: () => now, get: async url => {
    calls++;
    const name = url.includes('old-package') ? 'old-package' : 'healthy-package';
    return { status: 200, headers: {}, wireBytes: 100, body: JSON.stringify({ name, version: name === 'old-package' ? '1.0.0' : '2.0.0' }) };
  } });
  await f.coordinator.analyze('first');
  now += 299999;
  await f.coordinator.analyze('second');
  assert.equal(calls, 2);
  assert.equal(f.messages.at(-1).requestId, 'second');
  now++;
  assert.ok(f.coordinator.currentDeprecationEvidence(), 'an open review retains evidence beyond the reopen TTL');
  await f.coordinator.analyze('expired');
  assert.equal(calls, 4);
});

for (const change of ['project', 'generation', 'version', 'routing']) test(`metadata is fetched again after a ${change} change`, async () => {
  let calls = 0;
  const rows = [row('old-package', '1.0.0')];
  const f = harness(new Map(), { rows, get: async url => {
    calls++;
    return { status: 200, headers: {}, wireBytes: 100, body: JSON.stringify({ name: 'old-package', version: url.endsWith('/1.0.0') ? '1.0.0' : '1.0.1' }) };
  } });
  await f.coordinator.analyze('before');
  if (change === 'project') f.controller.root = '/other-project';
  if (change === 'generation') f.advanceSourceGeneration();
  if (change === 'version') rows[0].current = '1.0.1';
  if (change === 'routing') f.source.resolvedRegistry = { url: 'https://other.example/', scoped: {}, source: 'default' };
  await f.coordinator.analyze('after');
  assert.equal(calls, 2);
  assert.equal(f.messages.at(-1).requestId, 'after');
});

for (const failure of ['partial', 'failed']) test(`${failure} metadata is never reused`, async () => {
  let calls = 0;
  const f = harness(new Map(), { get: async url => {
    calls++;
    if (failure === 'failed' || url.includes('healthy-package')) return { status: 404, headers: {}, wireBytes: 0, body: '' };
    return { status: 200, headers: {}, wireBytes: 100, body: JSON.stringify({ name: 'old-package', version: '1.0.0' }) };
  } });
  await f.coordinator.analyze('first'); await f.coordinator.analyze('retry');
  assert.equal(calls, 4);
  assert.equal(f.messages.at(-1).requestId, 'retry');
  assert.equal(f.coordinator.currentDeprecationEvidence(), undefined);
});

test('an open review keeps exact deprecation completion evidence after five minutes', async () => {
  let now = 1000;
  const f = harness(new Map([
    ['https://registry.npmjs.org/old-package/1.0.0', { name: 'old-package', version: '1.0.0', deprecated: 'Retired' }],
    ['https://registry.npmjs.org/healthy-package/2.0.0', { name: 'healthy-package', version: '2.0.0' }],
  ]), { now: () => now });
  await f.coordinator.analyze('open');
  const evidence = f.coordinator.currentDeprecationEvidence();
  now += 10 * 60_000;
  assert.deepEqual(f.coordinator.currentDeprecationEvidence(), evidence);
  assert.deepEqual(evidence.deprecatedPackages, ['old-package']);
});
