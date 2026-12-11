import { USAGE_FILE_WATCH_GLOB } from '../out/host/usage/workspaceFiles.js';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { appHarness } from './helpers/app-harness.mjs';
import { panel, until, manifest as initialManifest } from './helpers/dashboard-startup.mjs';
import { isHostToWebviewMessage, isWebviewToHostMessage } from '../out/host/webviewProtocol.js';

const manage = view => view.find('ManageDependencyModal')?.props;
const usageReply = (s, request) => s.posted.find(m => m.status === 'usage-result' &&
  m.delivery?.context?.id === request.request.id);

/** Real discovery, App bridge, inbound panel channel, delivery and coordinators. */
async function connected(t) {
  let receive;
  const queued = [];
  const drain = () => { while (receive && queued.length) receive(queued.shift()); };
  const view = appHarness(t, { postMessage(message) {
    assert.ok(isWebviewToHostMessage(message), JSON.stringify(message));
    queued.push(message);
    // Never deliver a host response in the middle of an App effect/render.
    queueMicrotask(drain);
  } });
  const s = await panel(t, { onMessage(message) {
    assert.ok(isHostToWebviewMessage(message), JSON.stringify(message));
    view.event(message);
  } });
  await s.prepared();
  s.gate.resolve();
  receive = s.receive;
  drain();
  await until(() => view.find('Dashboard') && s.posted.some(m => m.status === 'cleanup-result'));
  const rawId = s.current.selectedProject.id;
  // Calculate independently of the production conversion under test.
  const wireId = createHash('sha256').update(rawId).digest('hex');
  assert.notEqual(wireId, rawId);
  assert.equal(s.snapshots().at(-1).data.project.id, wireId);
  let lookups = 0;
  const ensureController = s.current.ensureController.bind(s.current);
  s.current.ensureController = async () => { lookups++; return ensureController(); };
  view.find('Dashboard').props.onOpenManage('clean-pkg'); view.render();
  await until(() => view.sent.some(m => m.type === 'where-used'));
  const initial = view.sent.findLast(m => m.type === 'where-used');
  await until(() => usageReply(s, initial) && manage(view)?.usage.phase === 'done');
  assert.equal(initial.projectId, wireId);
  assert.ok(lookups > 0, 'hashed Manage requests must reach the controller');
  return { ...s, view, rawId, wireId, initial };
}

function assertUsageReply(s, request) {
  const replies = s.posted.filter(m => m.attemptId === request.attemptId && m.status === 'usage-result');
  assert.equal(replies.length, 1);
  const reply = replies[0];
  assert.equal(reply.projectId, s.wireId);
  assert.equal(reply.sessionId, request.sessionId);
  assert.equal(reply.delivery.kind, 'reply');
  assert.equal(reply.delivery.context.id, request.request.id);
  assert.equal(reply.delivery.context.projectId, s.wireId);
  assert.equal(reply.delivery.context.epoch, request.request.epoch);
  assert.equal(s.current.usageCoordinator.analysisState.generation(s.wireId), 0, 'wire IDs never key source generations');
  return reply;
}

test('hashed Manage and Reanalyze requests reach the real coordinator and return accepted replies', async t => {
  const s = await connected(t);
  assertUsageReply(s, s.initial);
  const usageId = manage(s.view).usage.usageId;
  manage(s.view).onReanalyzeUsage('clean-pkg'); s.view.render();
  const request = s.view.sent.findLast(m => m.type === 'reanalyze-usage');
  await until(() => usageReply(s, request) && manage(s.view).usage.phase === 'done');
  assert.notEqual(manage(s.view).usage.usageId, usageId);
  assert.equal(request.projectId, s.wireId);
  assert.notEqual(request.attemptId, s.initial.attemptId);
  const reply = assertUsageReply(s, request);
  assert.equal(reply.analysis.fromCache, false);
  assert.equal(s.posted.some(m => m.status === 'usage-error' && m.error.code === 'STALE_SOURCE'), false);
  const source = path.join(s.root, 'a/index.js');
  await writeFile(source, "import 'clean-pkg';\n");
  s.watchers.findLast(w => w.glob === USAGE_FILE_WATCH_GLOB).listener(source);
  const replacement = s.posted.findLast(m => m.status === 'usage-superseded');
  assert.equal(replacement.supersededAttemptId, request.attemptId);
  assert.equal(manage(s.view).usage.phase, 'analyzing');
  await s.current.usageCoordinator.runPendingUsageReplacements();
  await until(() => manage(s.view).usage.phase === 'done');
  const terminal = s.posted.find(m => m.status === 'usage-result' && m.attemptId === replacement.attemptId);
  assert.equal(terminal.attemptId, replacement.attemptId);
  assert.equal(terminal.projectId, s.wireId);
  assert.equal(terminal.sessionId, request.sessionId);
  assert.equal(terminal.generation, 1);
  assert.equal(terminal.delivery.kind, 'broadcast');
  assert.equal(s.current.usageCoordinator.analysisState.generation(s.rawId), 1);
  assert.equal(s.current.usageCoordinator.analysisState.generation(s.wireId), 0);
});

for (const reloadFails of [false, true]) {
  test(`hashed source replacement retains raw generation and manifest reload ownership, failure ${reloadFails}`, async t => {
    const s = await connected(t);
    const usage = s.current.usageCoordinator;
    const source = path.join(s.root, 'a/index.js');
    await writeFile(source, "import 'clean-pkg';\n");
    s.watchers.findLast(w => w.glob === USAGE_FILE_WATCH_GLOB).listener(source);
    const first = s.posted.findLast(m => m.status === 'usage-superseded');
    assert.equal(manage(s.view).usage.phase, 'analyzing');
    assert.equal(first.projectId, s.wireId);
    assert.equal(first.generation, 1);
    assert.equal(first.supersededAttemptId, s.initial.attemptId);
    assert.equal(first.delivery.kind, 'broadcast');
    // A changed manifest must hold the next generation until its raw-ID reload finishes.
    const manifest = path.join(s.root, 'a/package.json');
    await writeFile(manifest, reloadFails ? '{' : JSON.stringify({ ...JSON.parse(initialManifest), scripts: { test: 'clean-pkg' } }));
    s.watchers.findLast(w => w.request?.files.includes(manifest)).listener(manifest);
    const latest = s.posted.findLast(m => m.status === 'usage-superseded');
    assert.equal(latest.generation, 2);
    assert.equal(latest.supersededAttemptId, first.attemptId);
    assert.equal(usage.analysisState.generation(s.rawId), 2);
    assert.equal(usage.analysisState.generation(s.wireId), 0);
    assert.ok(usage.sourceReloadToken(s.rawId));
    await usage.runPendingUsageReplacements();
    assert.equal(s.posted.some(m => m.status === 'usage-result' && m.attemptId === latest.attemptId), false);
    await s.current.fileChangeCoordinator.flush();
    await until(() => s.posted.some(m => ['usage-result', 'usage-error'].includes(m.status) && m.attemptId === latest.attemptId));
    const terminal = s.posted.filter(m => ['usage-result', 'usage-error'].includes(m.status) && m.attemptId === latest.attemptId);
    assert.equal(terminal.length, 1);
    assert.equal(terminal[0].status, reloadFails ? 'usage-error' : 'usage-result');
    assert.equal(terminal[0].projectId, s.wireId);
    assert.equal(terminal[0].sessionId, s.initial.sessionId);
    assert.equal(terminal[0].generation, 2);
    assert.equal(terminal[0].delivery.kind, 'broadcast');
    if (!reloadFails) {
      assert.equal(manage(s.view).usage.phase, 'done');
      assert.ok(terminal[0].analysis.result.references.some(reference => reference.kind === 'script'));
    }
    else assert.equal(manage(s.view), undefined, 'a fatal manifest load closes Manage');
    assert.equal(s.view.sent.filter(m => m.type === 'where-used').length, 1, 'App leaves replacement ownership with the host');
    if (!reloadFails) {
      // A new explicit request must use the raw generation (2), not the wire-ID default (0).
      manage(s.view).onReanalyzeUsage('clean-pkg'); s.view.render();
      const request = s.view.sent.findLast(m => m.type === 'reanalyze-usage');
      await until(() => usageReply(s, request) && manage(s.view).usage.phase === 'done');
      assert.equal(assertUsageReply(s, request).generation, 2);
    }
  });
}

const plan = { analysisId: 'expired-fix', rootPackage: 'clean-pkg', currentVersion: '1.0.0', outcome: 'full',
  explanation: 'A safe fix is available.', generatedAt: '2026-12-04T10:00:00.000Z', expiresAt: '2026-12-04T11:00:00.000Z',
  packageManager: 'npm', packageManagerVersion: null, lifecycleScriptsEnabled: false, directRootUnchanged: true,
  files: { manifestPath: 'package.json', lockfilePath: 'package-lock.json', manifestChanged: false, lockfileChanged: true },
  changes: [{ packageName: 'nested', fromVersions: ['1.0.0'], toVersions: ['1.0.1'], targeted: true, affectedPaths: [['clean-pkg', 'nested']] }],
  resolvedAdvisories: [{ advisoryId: 'GHSA-example', identifiers: ['GHSA-example'], title: 'Example', severity: 'high',
    flaggedPackage: 'nested', affectedPaths: [['clean-pkg', 'nested']] }],
  remainingAdvisories: [], introducedAdvisories: [], blockingReasons: [],
  verification: { configured: false, suggestedScriptNames: [] } };

for (const action of ['retry', 'confirm']) {
  test(`remediation unavailable reaches the hashed-project App owner through the real ${action} dispatch`, async t => {
    const s = await connected(t);
    // The App still displays a plan that the host has evicted.
    s.current.sink.postMessage({ status: 'remediation-plan', package: 'clean-pkg', plan });
    assert.equal(manage(s.view)?.remediation?.phase, 'plan');
    if (action === 'retry') manage(s.view).onRetryRemediation(plan.analysisId);
    else {
      manage(s.view).onReviewRemediation('clean-pkg', plan.analysisId); s.view.render();
      manage(s.view).onApplyRemediation(plan.analysisId);
    }
    s.view.render();
    const request = s.view.sent.findLast(m => m.type === `${action}-remediation`);
    await until(() => manage(s.view).remediation.phase === 'error');
    const reply = s.posted.findLast(m => m.status === 'remediation-unavailable');
    assert.equal(reply.analysisId, plan.analysisId);
    assert.equal(reply.delivery.context.id, request.request.id);
    assert.equal(reply.delivery.context.projectId, s.wireId);
    assert.equal(reply.delivery.context.epoch, request.request.epoch);
    assert.equal(manage(s.view).remediation.message, reply.message);
    assert.equal(s.current.runtimeFailed, false);
  });
}
