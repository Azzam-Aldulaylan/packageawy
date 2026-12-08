import assert from 'node:assert/strict';
import test from 'node:test';
import { UpgradeAssistantCoordinator } from '../out/host/upgradeAssistantCoordinator.js';
import { failedRequestSettlement } from '../out/host/failedRequestSettlement.js';
import { isChangeStartingMessage, isHostToWebviewMessage } from '../out/host/webviewProtocol.js';
import { appHarness } from './helpers/app-harness.mjs';

for (const action of ['Confirm', 'Retry']) {
  test(`missing stored plan answers ${action.toLowerCase()} by analysis ID without looking up a package`, async t => {
    const messages = [];
    const coordinator = new UpgradeAssistantCoordinator({ platform: {}, sink: { postMessage: message => messages.push(message) },
      ensureController: async () => { assert.fail('a missing plan cannot start work'); }, isDisposed: () => false });
    t.after(() => { coordinator.disposeWhenIdle(); coordinator.stopListeningForSharedRelease(); });
    await coordinator[`handle${action}Remediation`]({ analysisId: 'missing-plan' });
    assert.equal(messages.length, 1);
    assert.equal(isHostToWebviewMessage(messages[0]), true);
    assert.equal(messages[0].status, 'remediation-unavailable');
    assert.equal(messages[0].analysisId, 'missing-plan');
    assert.equal('package' in messages[0], false);
  });
}

test('retry remediation stays read-only in classification and failed-request settlement', () => {
  const request = { type: 'retry-remediation', analysisId: 'missing-plan' };
  assert.equal(isChangeStartingMessage(request), false);
  assert.equal(failedRequestSettlement(request, 'chalk').error.code, 'INTERNAL_ERROR');
  assert.equal(failedRequestSettlement(request).analysisId, 'missing-plan');
});

const row = { name: 'chalk', current: '4.1.2', range: '^4.1.2', wanted: '4.1.2', latest: '4.1.2',
  dev: false, optional: false, advisories: [], worstSeverity: null, upgradeTo: null, upgradeReason: null };
const snapshot = { status: 'ready', data: { rows: [row], generatedAt: 'now',
  availability: { updates: 'complete', advisories: 'complete', unavailableUpdatePackages: [] },
  project: { id: 'project', label: 'fixture', manifestPath: 'package.json' }, canChangeProject: false,
  extensionVersion: 'test', builtAt: 'test', hygieneFindings: [] } };
const advisory = { advisoryId: 'GHSA-example', identifiers: ['GHSA-example'], title: 'Example', severity: 'high', flaggedPackage: 'nested', affectedPaths: [['chalk', 'nested']] };
const plan = { analysisId: 'fix', rootPackage: 'chalk', currentVersion: '4.1.2', outcome: 'full', explanation: 'A safe fix is available.',
  generatedAt: '2026-12-04T10:00:00.000Z', expiresAt: '2026-12-04T11:00:00.000Z', packageManager: 'npm', packageManagerVersion: null,
  lifecycleScriptsEnabled: false, directRootUnchanged: true,
  files: { manifestPath: 'package.json', lockfilePath: 'package-lock.json', manifestChanged: false, lockfileChanged: true },
  changes: [{ packageName: 'nested', fromVersions: ['1.0.0'], toVersions: ['1.0.1'], targeted: true, affectedPaths: [['chalk', 'nested']] }],
  resolvedAdvisories: [advisory], remainingAdvisories: [], introducedAdvisories: [], blockingReasons: [], verification: { configured: false, suggestedScriptNames: [] } };
const manage = view => view.find('ManageDependencyModal').props;
function begin(t) {
  const view = appHarness(t); view.event(snapshot);
  view.find('Dashboard').props.onOpenManage('chalk'); view.render();
  view.event({ status: 'remediation-plan', package: 'chalk', plan });
  return view;
}
for (const action of ['confirm', 'retry']) {
  test(`unavailable plan ends the webview ${action} wait using its local owner`, t => {
    const view = begin(t);
    if (action === 'confirm') {
      manage(view).onReviewRemediation('chalk', plan.analysisId); view.render();
      manage(view).onApplyRemediation(plan.analysisId);
    } else manage(view).onRetryRemediation(plan.analysisId);
    view.render();
    assert.equal(manage(view).remediation.phase, action === 'confirm' ? 'applying' : 'analyzing');
    view.event({ status: 'remediation-unavailable', analysisId: plan.analysisId, message: 'Check the fix again.' });
    assert.equal(manage(view).remediation.phase, 'error');
    assert.equal(manage(view).remediation.message, 'Check the fix again.');
  });
}

for (const newer of ['analysis', 'plan']) {
  test(`delayed unavailable reply cannot overwrite a newer remediation ${newer}`, t => {
    const view = begin(t);
    manage(view).onRetryRemediation(plan.analysisId); view.render();
    if (newer === 'analysis') manage(view).onAnalyzeRemediation('chalk');
    else view.event({ status: 'remediation-plan', package: 'chalk', plan: { ...plan, analysisId: 'new-fix' } });
    view.render();
    const current = manage(view).remediation;
    view.event({ status: 'remediation-unavailable', analysisId: plan.analysisId, message: 'Old reply.' });
    assert.equal(manage(view).remediation, current);
  });
}
