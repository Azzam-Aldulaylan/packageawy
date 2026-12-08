import { USAGE_FILE_WATCH_GLOB } from '../out/host/usage/workspaceFiles.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { appHarness } from './helpers/app-harness.mjs';
import { panel, until, deferred } from './helpers/dashboard-startup.mjs';
import { requestHistory, currentRequestContext } from '../out/host/requestContext.js';
import { projectMutationLocks, canonicalProjectRoot } from '../out/host/projectMutationLock.js';
import { isHostToWebviewMessage, isWebviewToHostMessage } from '../out/host/webviewProtocol.js';
import { prepareJournal } from '../out/host/recovery/journal.js';
import { resolveMutationTarget } from '../out/host/mutationTarget.js';
import { buildUpgradeAnalysisPresentation } from '../out/host/upgradeAnalysisPresentation.js';

const manage = s => s.view.find('ManageDependencyModal')?.props;
const issue = s => s.view.find('DisplayUnavailableReview')?.props;

/** Faults exist only in this test. Requests and replies use the real App bridge and panel channel. */
async function connected(t) {
  let receive;
  const queued = [], logs = [], faults = [];
  const drain = () => { while (receive && queued.length) receive(queued.shift()); };
  const view = appHarness(t, { postMessage(message) {
    assert.ok(isWebviewToHostMessage(message)); queued.push(message); queueMicrotask(drain);
  } });
  const s = await panel(t, { onMessage(message) {
    assert.ok(isHostToWebviewMessage(message)); view.event(message);
  } });
  s.platform.log = line => logs.push(line);
  s.platform.showWarningMessage = () => {};
  s.platform.showErrorMessage = () => {};
  await s.prepared(); s.gate.resolve(); receive = s.receive; drain();
  await until(() => view.find('Dashboard') && s.posted.some(m => m.status === 'cleanup-result'));
  const rawId = s.current.selectedProject.id;
  const wireId = createHash('sha256').update(rawId).digest('hex');
  assert.notEqual(rawId, wireId);
  assert.equal(s.snapshots().at(-1).data.project.id, wireId);
  // Keep the real sink and mutate one coordinator reply before it reaches validation.
  const post = s.current.sink.postMessage;
  let fault;
  s.current.sink.postMessage = message => {
    if (fault && [fault.status].flat().includes(message.status)) {
      const selected = fault; fault = undefined;
      assert.ok(isHostToWebviewMessage(message), 'the coordinator produced a valid reply before injection');
      const context = currentRequestContext();
      const malformed = selected.mutate(message);
      faults.push({ context, original: message, malformed });
      assert.doesNotThrow(() => post(malformed));
      selected.after?.(context);
    } else post(message);
  };
  return { ...s, view, rawId, wireId, logs, faults,
    inject(status, mutate = message => ({ ...message, unexpected: 'private payload sentinel' }), after) {
      fault = { status, mutate, after };
    },
    async fallback(family) {
      try {
        await until(() => faults.length && s.posted.some(m => m.status === 'display-unavailable' && m.request.id === faults.at(-1).context?.id));
      } catch (error) {
        error.message += JSON.stringify({ sent: view.sent.map(m => m.type), replies: s.posted.map(m => [m.status, m.delivery?.kind, m.delivery?.context?.family]), faults: faults.map(f => f.context), logs });
        throw error;
      }
      const reply = s.posted.findLast(m => m.status === 'display-unavailable');
      assert.equal(reply.request.family, family);
      assert.equal(reply.request.projectId, wireId);
      assert.equal(reply.request.epoch, s.current.requests.epoch);
      assert.deepEqual(reply.delivery.context, reply.request);
      assert.equal(s.current.runtimeFailed, false);
      assert.equal(s.current.protocolMismatch, false);
      assert.ok(logs.some(line => line.includes(`family=${family} field=$`)));
      assert.ok(logs.every(line => !line.includes('private payload sentinel')));
      assert.ok(s.current.integrationTestMessages.every(event => event.direction !== 'outbound' || isHostToWebviewMessage(event.message)));
      assert.equal(view.sent.some(m => m.type === 'unhandled-host-message'), false);
      return reply;
    },
    openManage() { view.find('Dashboard').props.onOpenManage('clean-pkg'); view.render(); },
    openBulk() { view.find('Dashboard').props.onOpenBulkActions(); view.render(); },
  };
}

test('malformed dashboard refresh keeps existing rows and ends refreshing through App', async t => {
  const s = await connected(t);
  const rows = s.view.find('Dashboard').props.data.rows;
  s.inject('ready', message => ({ ...message, data: { ...message.data, generatedAt: 42 } }));
  s.view.find('Dashboard').props.onRefresh(); s.view.render();
  await s.fallback('dashboard');
  assert.deepEqual(s.view.find('Dashboard').props.data.rows, rows);
  assert.equal(s.view.find('Dashboard').props.refreshStopped, true);
});

test('malformed targets end the matching Manage wait without a change blocker', async t => {
  const s = await connected(t);
  s.inject(['upgrade-targets', 'upgrade-targets-error']);
  s.openManage();
  await s.fallback('upgrade-targets');
  assert.equal(manage(s).upgrade.targetState.phase, 'error');
  assert.equal(manage(s).upgrade.targetState.error.code, 'DISPLAY_UNAVAILABLE');
  assert.equal(issue(s), undefined);
});

test('malformed usage ends the hashed project owner and leaves raw source generations intact', async t => {
  const s = await connected(t);
  s.inject('usage-result', message => ({ ...message, analysis: { ...message.analysis, usageId: null } }));
  s.openManage();
  await s.fallback('usage');
  assert.equal(manage(s).usage.phase, 'error');
  assert.match(manage(s).usage.message, /not available for display/);
  assert.equal(s.current.usageCoordinator.analysisState.generation(s.rawId), 0);
  assert.equal(s.current.usageCoordinator.analysisState.generation(s.wireId), 0);
});

test('a malformed foreground usage attempt ID ends the real Manage wait', async t => {
  const s = await connected(t);
  s.inject('usage-result', message => ({ ...message, attemptId: 42 }));
  s.openManage();
  const fallback = await s.fallback('usage');
  assert.equal(requestHistory.facts(fallback.request.id, 'read-only', 'allowed').outcome, 'answered');
  assert.equal(manage(s).usage.phase, 'error');
  assert.match(manage(s).usage.message, /not available for display/);
});

test('malformed upgrade analysis ends the real coordinator request in Manage', async t => {
  const s = await connected(t); s.openManage();
  await until(() => manage(s)?.usage.phase === 'done');
  s.inject('upgrade-error');
  manage(s).upgrade.onAnalyze('2.0.0'); s.view.render();
  await s.fallback('upgrade-analysis');
  assert.equal(manage(s).upgrade.analysis, null);
  assert.equal(manage(s).upgrade.busy, false);
  assert.match(manage(s).upgrade.error, /not available for display/);
});

test('malformed removal preparation closes the matching review and releases its read-only reservation', async t => {
  const s = await connected(t); s.openBulk();
  s.inject('remove-analysis', message => ({ ...message, analysis: { ...message.analysis, analysisId: 42 } }));
  s.view.find('ManageDependenciesModal').props.onBulkRemove(['clean-pkg'], new Map()); s.view.render();
  await s.fallback('remove-analysis');
  assert.equal(s.view.find('RemoveAnalysisModal'), undefined);
  assert.equal(s.view.find('Dashboard').props.actionsDisabled, false);
  assert.equal(s.current.upgradeCoordinator.isMutationBusy(), false);
});

test('malformed remediation analysis ends its Manage state through the real eligibility check', async t => {
  const s = await connected(t); s.openManage();
  await until(() => manage(s)?.usage.phase === 'done');
  s.inject('remediation-error');
  manage(s).onAnalyzeRemediation('clean-pkg'); s.view.render();
  await s.fallback('remediation-analysis');
  assert.equal(manage(s).remediation.phase, 'error');
  assert.match(manage(s).remediation.message, /not available for display/);
});

test('malformed cleanup result ends the bulk health wait', async t => {
  const s = await connected(t); s.openBulk();
  s.inject('cleanup-result', message => ({ ...message, findings: [null] }));
  s.view.find('ManageDependenciesModal').props.onRecheckHealth(); s.view.render();
  await s.fallback('cleanup');
  assert.equal(s.view.find('Dashboard').props.cleanupChecking, false);
  assert.ok(s.view.find('StatusBanner').props.children.flat().some(text => typeof text === 'string' && text.includes('not available for display')));
});

test('malformed cleanup metadata ends that Smart Cleanup leg while usage still completes', async t => {
  const s = await connected(t);
  s.inject('smart-cleanup-metadata-result', message => ({ ...message, capability: null }));
  s.view.find('Dashboard').props.onOpenSmartCleanup(); s.view.render();
  await s.fallback('cleanup-metadata');
  await until(() => s.view.find('SmartCleanupWorkspace').props.state.phase !== 'analyzing');
  const state = s.view.find('SmartCleanupWorkspace').props.state;
  assert.equal(state.phase, 'partial');
  assert.match(state.message, /exact deprecation metadata was unavailable/);
});

test('malformed removal impact ends the matching bulk preview', async t => {
  const s = await connected(t); s.openBulk();
  s.inject('removal-impact-result', message => ({ ...message, assessments: [] }));
  s.view.find('ManageDependenciesModal').props.onAnalyzeRemovalImpact(['clean-pkg']); s.view.render();
  await s.fallback('removal-impact');
  assert.equal(s.view.find('ManageDependenciesModal').props.removalImpact.phase, 'error');
  assert.match(s.view.find('ManageDependenciesModal').props.removalImpact.message, /not available for display/);
});

test('invalid progress never completes or records a request and its real terminal still arrives', async t => {
  const s = await connected(t); s.openBulk();
  let progressContext;
  s.inject('cleanup-analyzing', message => ({ ...message, scanned: Infinity }), context => {
    progressContext = context;
    assert.equal(s.current.requests.answered(), false);
    assert.equal(requestHistory.facts(context.id, 'read-only', 'allowed').outcome, 'running');
  });
  const recorded = s.current.integrationTestMessageSequence;
  s.view.find('ManageDependenciesModal').props.onRecheckHealth(); s.view.render();
  await until(() => progressContext && s.posted.some(m => m.status === 'cleanup-result' && m.delivery.context?.id === progressContext.id));
  assert.equal(s.view.find('Dashboard').props.cleanupChecking, false);
  assert.equal(s.posted.some(m => m.status === 'display-unavailable' && m.request.id === progressContext.id), false);
  assert.equal(s.current.integrationTestMessages.some(event => event.sequence > recorded && event.message.status === 'cleanup-analyzing' && event.message.scanned === Infinity), false);
});

test('invalid B1 replacement broadcast is dropped without overwriting the newer usage owner', async t => {
  const s = await connected(t); s.openManage();
  await until(() => manage(s)?.usage.phase === 'done');
  const start = s.posted.length;
  const source = path.join(s.root, 'a/index.js');
  await writeFile(source, "import 'clean-pkg';\n");
  s.inject('usage-result', message => ({ ...message, analysis: null }));
  s.watchers.findLast(w => w.glob === USAGE_FILE_WATCH_GLOB).listener(source);
  const superseded = s.posted.findLast(m => m.status === 'usage-superseded');
  assert.equal(manage(s).usage.phase, 'analyzing');
  await s.current.usageCoordinator.runPendingUsageReplacements();
  await until(() => s.faults.length > 0);
  assert.equal(s.faults.at(-1).context, undefined);
  assert.equal(manage(s).usage.phase, 'analyzing', 'a broadcast cannot synthesize a request failure or retry');
  assert.equal(s.posted.some(m => m.attemptId === superseded.attemptId && m.status === 'usage-result'), false);
  assert.equal(s.posted.slice(start).some(m => m.status === 'display-unavailable'), false);
  assert.ok(s.logs.some(line => line.includes('type=usage-result family=broadcast')));
  assert.equal(s.current.usageCoordinator.analysisState.generation(s.rawId), 1);
});

for (const fault of ['schema', 'throwing-accessor']) test(`a real removal with ${fault} display loss preserves settlement, execution count and F status controls`, async t => {
  const s = await connected(t); s.openBulk();
  let installs = 0, recoveries = 0;
  const recoveryStart = s.current.upgradeCoordinator.recovery.start.bind(s.current.upgradeCoordinator.recovery);
  s.current.upgradeCoordinator.recovery.start = (...args) => { recoveries++; return recoveryStart(...args); };
  s.current.upgradeCoordinator.session.invocationResolver = () => ({ executable: 'node', prefixArgs: ['npm.js'], version: '10.0.0' });
  s.platform.runProcess = async request => {
    assert.ok(request.args.includes('install')); installs++;
    const filename = path.join(request.cwd, 'package-lock.json');
    const lock = JSON.parse(await readFile(filename, 'utf8'));
    lock.packages[''].dependencies = {};
    delete lock.packages['node_modules/clean-pkg'];
    await writeFile(filename, JSON.stringify(lock));
    return { onDidExit(listener) { setImmediate(() => listener(0)); return { dispose() {} }; } };
  };
  s.view.find('ManageDependenciesModal').props.onBulkRemove(['clean-pkg'], new Map()); s.view.render();
  await until(() => s.view.find('RemoveAnalysisModal')?.props.analysis);
  s.inject('remove-result', message => fault === 'schema' ? { ...message, result: { ...message.result, packages: [null] } }
    : Object.defineProperty({ ...message }, 'result', { enumerable: true, get() { throw new Error('private payload sentinel'); } }));
  s.view.find('RemoveAnalysisModal').props.onConfirm(); s.view.render();
  const reply = await s.fallback('remove-change');
  await until(() => !s.current.upgradeCoordinator.isMutationBusy());
  assert.equal(installs, 1);
  assert.equal(requestHistory.operation(reply.request.id).outcome, 'settled');
  assert.equal(reply.facts.outcome, 'settled');
  assert.equal(issue(s).state.blocked, true);
  assert.equal(s.view.find('RemoveAnalysisModal'), undefined);
  assert.equal(projectMutationLocks.holderOf(canonicalProjectRoot(path.join(s.root, 'a'))), undefined);
  assert.equal(requestHistory.reply(reply.request.id).status, 'display-unavailable');
  issue(s).close(); s.view.render();
  assert.equal(s.view.sent.some(m => m.type.startsWith('cancel-')), false);
  // The real status query is malformed before validation, so the bounded query ends unavailable.
  s.inject('operation-status', message => ({ ...message, unexpected: 'private payload sentinel' }));
  issue(s).check(); s.view.render();
  await s.fallback('operation-status');
  assert.equal(issue(s).state.query.phase, 'unavailable');
  assert.equal(issue(s).state.blocked, true);
  issue(s).check(); s.view.render();
  await until(() => issue(s)?.state.blocked === false || issue(s) === undefined);
  assert.equal(s.view.find('Dashboard').props.actionsDisabled, false);
  assert.equal(recoveries, 0);
  assert.equal(installs, 1);
});

test('malformed upgrade confirmation refusal uses F controls without executing an evicted analysis', async t => {
  const s = await connected(t); s.openManage();
  await until(() => manage(s)?.usage.phase === 'done');
  // The screen still holds a review that is absent from the host, as after eviction.
  const gate = deferred(); t.after(() => gate.resolve());
  s.current.ensureController = () => gate.promise;
  manage(s).upgrade.onAnalyze('1.0.1'); s.view.render();
  const request = s.view.sent.findLast(message => message.type === 'upgrade');
  const time = new Date().toISOString();
  const analysis = buildUpgradeAnalysisPresentation({ analysisId: 'evicted-review', analyzedAt: time, expiresAt: new Date(Date.now() + 60_000).toISOString(),
    packageName: 'clean-pkg', currentVersion: '1.0.0', targetVersion: '1.0.1', classification: 'prod',
    compatibility: { status: 'compatible', completeness: 'complete', findings: [] },
    projectCompatibility: { identity: { packageName: 'clean-pkg', currentVersion: '1.0.0', targetVersion: '1.0.1',
      requestId: request.requestId, sourceFingerprint: 'review-source' }, analyzers: [], findings: [], startedAt: time, completedAt: time },
    security: null, smartPlan: null, verificationScriptNames: [], manifestPath: 'package.json', lockfilePath: 'package-lock.json' });
  const snapshot = { status: 'upgrade-analysis', requestId: request.requestId, analysis };
  assert.ok(isHostToWebviewMessage(snapshot));
  s.current.sink.postMessage(snapshot);
  assert.ok(manage(s).upgrade.analysis);
  s.inject(['upgrade-analysis-stale', 'upgrade-error']);
  manage(s).upgrade.onConfirm(); s.view.render();
  const reply = await s.fallback('upgrade-change');
  assert.equal(reply.facts.outcome, 'pending');
  await until(() => requestHistory.operation(reply.request.id).outcome !== 'pending');
  assert.equal(requestHistory.operation(reply.request.id).outcome, 'rejected-before-writing');
  assert.equal(issue(s).state.blocked, true);
  gate.resolve();
  await until(() => !s.current.upgradeCoordinator.isMutationBusy());
});

const plan = { analysisId: 'evicted-fix', rootPackage: 'clean-pkg', currentVersion: '1.0.0', outcome: 'full',
  explanation: 'A safe fix is available.', generatedAt: '2026-12-04T10:00:00.000Z', expiresAt: '2026-12-04T11:00:00.000Z',
  packageManager: 'npm', packageManagerVersion: null, lifecycleScriptsEnabled: false, directRootUnchanged: true,
  files: { manifestPath: 'package.json', lockfilePath: 'package-lock.json', manifestChanged: false, lockfileChanged: true },
  changes: [{ packageName: 'nested', fromVersions: ['1.0.0'], toVersions: ['1.0.1'], targeted: true, affectedPaths: [['clean-pkg', 'nested']] }],
  resolvedAdvisories: [{ advisoryId: 'GHSA-example', identifiers: ['GHSA-example'], title: 'Example', severity: 'high',
    flaggedPackage: 'nested', affectedPaths: [['clean-pkg', 'nested']] }],
  remainingAdvisories: [], introducedAdvisories: [], blockingReasons: [], verification: { configured: false, suggestedScriptNames: [] } };

for (const action of ['retry', 'confirm']) test(`malformed B1 missing-plan ${action} reply ends the correct App owner`, async t => {
  const s = await connected(t); s.openManage();
  await until(() => manage(s)?.usage.phase === 'done');
  s.current.sink.postMessage({ status: 'remediation-plan', package: 'clean-pkg', plan });
  s.inject('remediation-unavailable', message => ({ ...message, analysisId: null }));
  if (action === 'confirm') {
    manage(s).onReviewRemediation('clean-pkg', plan.analysisId); s.view.render();
    manage(s).onApplyRemediation(plan.analysisId);
  } else manage(s).onRetryRemediation(plan.analysisId);
  s.view.render();
  const reply = await s.fallback(action === 'confirm' ? 'remediation-change' : 'remediation-analysis');
  if (action === 'confirm') {
    assert.equal(reply.facts.outcome, 'pending', 'the missing-plan handler has not returned when its display is replaced');
    await until(() => requestHistory.operation(reply.request.id).outcome !== 'pending');
    assert.equal(requestHistory.operation(reply.request.id).outcome, 'rejected-before-writing');
    assert.equal(issue(s).state.blocked, true);
  } else {
    assert.equal(manage(s).remediation.phase, 'error');
    assert.match(manage(s).remediation.message, /not available for display/);
  }
  assert.equal(s.current.upgradeCoordinator.isMutationBusy(), false);
});

test('malformed Undo opening reply clears the local opening state without blocking changes', async t => {
  const s = await connected(t);
  s.current.sink.postMessage({ status: 'smart-cleanup-backups', entries: [{ analysisId: 'evicted-backup', label: 'Project', operation: 'removal' }] });
  s.inject('smart-cleanup-backup');
  const undo = () => s.view.elements().find(element => element.props?.value?.review && 'openingId' in element.props.value).props.value;
  undo().review('evicted-backup', 'dashboard'); s.view.render();
  await s.fallback('undo');
  assert.equal(undo().openingId, null);
  assert.equal(undo().error.id, 'evicted-backup');
  assert.equal(issue(s), undefined);
  assert.equal(s.view.find('Dashboard').props.actionsDisabled, false);
});

test('malformed recovery reply preserves the authoritative refusal and shows F controls', async t => {
  const s = await connected(t);
  const projectDir = path.join(s.root, 'a');
  const resolution = await resolveMutationTarget({ projectDir, folderPath: s.root, packageManager: 'npm' });
  assert.equal(resolution.ok, true);
  await prepareJournal({ workspaceRoot: s.root, root: resolution.target.root, identity: resolution.identity,
    allowlistedPaths: [path.join(projectDir, 'package.json'), resolution.target.lockfilePath], operation: 'upgrade', hostKind: 'vscode' });
  s.current.sink.postMessage({ status: 'recovery', recovery: { state: 'blocked', message: 'Review recovery.',
    files: [], claim: null, canDismiss: false, canApply: false, undoReview: true } });
  s.inject('recovery', message => ({ ...message, recovery: { ...message.recovery, files: [null] } }));
  s.view.find('RecoveryScreen').props.send({ type: 'apply-recovery', choices: [] }); s.view.render();
  const reply = await s.fallback('recovery');
  assert.equal(reply.facts.outcome, 'rejected-before-writing');
  assert.equal(issue(s).state.blocked, true);
  assert.equal(s.view.find('RecoveryScreen'), undefined);
  assert.equal(projectMutationLocks.holderOf(canonicalProjectRoot(path.join(s.root, 'a'))), undefined);
});

test('malformed enrichment retry ends its own refresh state through the real controller', async t => {
  const s = await connected(t); s.openManage();
  await until(() => manage(s)?.usage.phase === 'done');
  const result = { package: 'clean-pkg', refreshId: 'enrichment', application: 'applied', install: 'succeeded',
    verification: 'not-configured', refreshingDerivedData: true, checks: [],
    changes: [{ packageName: 'clean-pkg', previousVersion: '1.0.0', currentVersion: '1.0.1', requestedVersion: '1.0.1', declaredRange: '^1.0.1', classification: 'prod' }] };
  s.current.sink.postMessage({ status: 'upgrade-result', result });
  s.current.sink.postMessage({ status: 'upgrade-enrichment-result', package: 'clean-pkg', refreshId: 'enrichment', outcome: 'failed', error: { code: 'NETWORK', message: 'Try again.' } });
  s.current.mutationEnrichment = { refreshId: 'enrichment', packageName: 'clean-pkg', state: 'failed' };
  s.inject('upgrade-enrichment-result', message => ({ ...message, outcome: null }));
  manage(s).onRetryUpgradeEnrichment(); s.view.render();
  await s.fallback('enrichment');
  assert.equal(manage(s).upgradeEnrichment.phase, 'failed');
  assert.equal(manage(s).upgradeResult.refreshingDerivedData, false);
  assert.equal(issue(s), undefined);
});

test('malformed utility reply leaves dependency actions available', async t => {
  const s = await connected(t);
  const checks = s.view.elements().find(element => element.props?.value?.reveal).props.value;
  s.inject('check-terminal', message => ({ ...message, available: null }));
  checks.reveal('missing-check'); s.view.render();
  await s.fallback('utility');
  assert.equal(s.view.find('Dashboard').props.actionsDisabled, false);
  assert.equal(issue(s), undefined);
});
