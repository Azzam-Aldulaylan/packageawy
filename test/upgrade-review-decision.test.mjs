import assert from 'node:assert/strict';
import test from 'node:test';
import { build } from 'esbuild';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { deriveUpgradeReviewDecision } from '../out/host/upgradeReviewDecision.js';
import { upgradeConfirmationAction } from '../out/host/actionButtonSemantics.js';

const require = createRequire(import.meta.url);
const bundle = await build({
  stdin: { contents: `
    export { UpgradeReviewPanel } from './webview/src/components/UpgradeReviewPanel.tsx';
    export { UpgradeAnalysisBody } from './webview/src/components/UpgradeAnalysisModal.tsx';
  `, resolveDir: process.cwd(), loader: 'tsx' },
  bundle: true, write: false, format: 'esm', platform: 'browser',
  define: { 'process.env.NODE_ENV': '"production"' },
  plugins: [{ name: 'shared-react', setup(plugin) {
    plugin.onResolve({ filter: /^react(?:-dom)?(?:\/.*)?$/ }, args => ({ path: pathToFileURL(require.resolve(args.path)).href, external: true }));
  } }],
});
const { UpgradeReviewPanel, UpgradeAnalysisBody } = await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text + '\n//# sourceURL=upgrade-review-decision.fixture.js').toString('base64')}`);

const now = Date.parse('2026-08-31T10:00:00Z');
function project(overrides = {}) {
  return {
    identity: { packageName: 'next', currentVersion: '14.2.35', targetVersion: '15.5.24', requestId: 'review', sourceFingerprint: 'source' },
    findings: [], analyzers: ['runtime-compatibility', 'import-compatibility', 'project-source-scan'].map(analyzerId => ({ analyzerId, status: 'complete', findings: [] })),
    startedAt: new Date(now).toISOString(), completedAt: new Date(now).toISOString(), ...overrides,
  };
}
function finding(confidence = 'confirmed') {
  return { id: 'removed-import', category: 'import', confidence, packageName: 'next', targetVersion: '15.5.24', title: 'Import path was removed', explanation: 'Target package does not publish the imported path.', migrationHint: 'Replace the import.', evidence: [], source: 'generic' };
}
function analysis(overrides = {}) {
  return {
    analysisId: 'review', analyzedAt: new Date(now).toISOString(), expiresAt: new Date(now + 3_600_000).toISOString(),
    package: 'next', currentVersion: '14.2.35', targetVersion: '15.5.24', classification: 'prod', majorUpdate: true,
    changes: [{ packageName: 'next', currentVersion: '14.2.35', targetVersion: '15.5.24', classification: 'prod', majorUpdate: true }],
    compatibility: { status: 'compatible', completeness: 'complete', findings: [] },
    projectCompatibility: project(), security: { status: 'not-applicable', resolvedAdvisories: [], remaining: [] }, smartPlan: null,
    verification: { configured: false, suggestedScriptNames: [] }, files: { manifestPath: '/fixture/package.json', lockfilePath: '/fixture/package-lock.json', rollbackAvailable: true },
    ...overrides,
  };
}
const noop = () => {};
function summary(html) {
  return html.match(/<p class="upgrade-decision__reason">([^<]*)<\/p>/)?.[1] ?? '';
}
function manageReview(value, overrides = {}) {
  return renderToStaticMarkup(createElement(UpgradeReviewPanel, {
    row: { name: 'next', installed: '14.2.35', latest: '16.0.0', upgradeTo: '16.0.0', advisories: [], worstSeverity: 'none' },
    active: true, targetVersion: value.targetVersion, targetState: { phase: 'idle' }, analyzingPhase: null, analysis: value, sections: {}, hardStale: false, now, busy: false, error: null, disabled: false, usage: undefined, advisoriesAvailable: true,
    onAnalyzeUpgrade: noop, onTargetChange: noop, onConfirm: noop, onUseSmartPlan: noop, onCancel: noop, onConfigureVerification: noop, onRefresh: noop, onChangeTab: noop,
    ...overrides,
  }));
}

test('unknown dependency checks never become a compatible or safe update', () => {
  const value = analysis({ compatibility: { status: 'unknown', completeness: 'partial', findings: [] }, security: null });
  const decision = deriveUpgradeReviewDecision(value);
  assert.equal(decision.caution, true);
  assert.equal(decision.headline.className, 'unknown');
  assert.match(decision.recommendation, /could not be fully verified/);
  assert.match(decision.recommendation, /Security check unavailable/);
  assert.doesNotMatch(decision.recommendation, /safe update|compatible update/);
});

test('confirmed project findings override clean dependency resolution in headline and action', () => {
  const value = analysis({ projectCompatibility: project({ findings: [finding()] }) });
  const original = structuredClone(value);
  const decision = deriveUpgradeReviewDecision(value);
  assert.equal(decision.projectState, 'confirmed');
  assert.equal(decision.headline.className, 'warning');
  assert.match(decision.headline.label, /Confirmed project compatibility issues/);
  assert.match(decision.recommendation, /required project changes/);
  assert.equal(upgradeConfirmationAction(value).variant, 'caution');
  assert.deepEqual(value, original);
});

test('likely and review findings are caution, not confirmed incompatibilities', () => {
  for (const confidence of ['likely', 'review']) {
    const value = analysis({ projectCompatibility: project({ findings: [finding(confidence)] }) });
    const decision = deriveUpgradeReviewDecision(value);
    assert.equal(decision.projectState, 'review');
    assert.equal(decision.caution, true);
    assert.doesNotMatch(decision.headline.label, /Confirmed/);
    assert.match(decision.recommendation, /migration guidance/);
  }
});

test('partial, cancelled, unavailable, empty and absent coverage cannot certify project compatibility', () => {
  for (const projectCompatibility of [
    undefined, project({ analyzers: [] }), project({ analyzers: [{ analyzerId: 'project-source-scan', status: 'complete', findings: [] }] }),
    ...['partial', 'cancelled', 'unavailable'].map(status => project({ analyzers: [...project().analyzers, { analyzerId: 'tooling-peer-alignment', status, findings: [] }] })),
  ]) {
    const value = analysis({ projectCompatibility });
    assert.equal(deriveUpgradeReviewDecision(value).caution, true);
    assert.notEqual(deriveUpgradeReviewDecision(value).headline.className, 'compatible');
  }
});

test('unsupported deprecated-rule scope is a coverage limit, not an operational failure', () => {
  const value = analysis({ projectCompatibility: project({ analyzers: [...project().analyzers, { analyzerId: 'deprecated-api-compatibility', status: 'unavailable', findings: [], unavailableReason: 'deprecated-api-rules-unavailable' }] }) });
  assert.equal(deriveUpgradeReviewDecision(value).projectState, 'checked');
  assert.equal(deriveUpgradeReviewDecision(value).caution, false);
  assert.match(deriveUpgradeReviewDecision(value).recommendation, /Coverage is limited/);
  assert.doesNotMatch(deriveUpgradeReviewDecision(value).recommendation, /could not be completed/);
  for (const status of ['partial', 'cancelled']) {
    value.projectCompatibility.analyzers.at(-1).status = status;
    assert.equal(deriveUpgradeReviewDecision(value).caution, true);
  }
});

test('dependency conflicts stay blocked and a coordinated plan never promises to fix project code', () => {
  const value = analysis({ compatibility: { status: 'conflict', completeness: 'complete', findings: [] }, projectCompatibility: project({ findings: [finding()] }) });
  assert.equal(upgradeConfirmationAction(value), null);
  assert.equal(deriveUpgradeReviewDecision(value).headline.className, 'conflict');
  value.smartPlan = { changes: [...value.changes, { packageName: 'peer', currentVersion: '1.0.0', targetVersion: '2.0.0' }], reasonFindingIds: [] };
  assert.equal(upgradeConfirmationAction(value).onClick, 'use-smart-plan');
  assert.equal(upgradeConfirmationAction(value).variant, 'caution');
  const html = deriveUpgradeReviewDecision(value, true).recommendation;
  assert.match(html, /does not make source or configuration changes/);
  assert.match(html, /required project changes/);
  assert.doesNotMatch(html, /coordinated upgrade resolves it/);
});

test('a coordinated plan with incomplete dependency checks remains caution even when project checks pass', () => {
  const value = analysis({ compatibility: { status: 'conflict', completeness: 'partial', findings: [] } });
  value.smartPlan = { changes: [...value.changes, { packageName: 'peer', currentVersion: '1.0.0', targetVersion: '2.0.0' }], reasonFindingIds: [] };
  assert.equal(deriveUpgradeReviewDecision(value).projectState, 'checked');
  assert.deepEqual(upgradeConfirmationAction(value), { label: 'Upgrade 2 dependencies', onClick: 'use-smart-plan', variant: 'caution' });
  assert.match(deriveUpgradeReviewDecision(value, true).recommendation, /Some dependency checks could not be completed/);
  value.compatibility.completeness = 'complete';
  assert.equal(upgradeConfirmationAction(value).variant, 'primary');
});

test('confirmed and review findings retain incomplete coverage guidance independently of their headline', () => {
  for (const confidence of ['confirmed', 'likely', 'review']) {
    for (const status of ['partial', 'unavailable', 'cancelled']) {
      const value = analysis({ projectCompatibility: project({
        findings: [finding(confidence)],
        analyzers: [...project().analyzers, { analyzerId: 'tooling-peer-alignment', status, findings: [], unavailableReason: 'project-source-scan-truncated' }],
      }) });
      const decision = deriveUpgradeReviewDecision(value);
      assert.equal(decision.projectState, confidence === 'confirmed' ? 'confirmed' : 'review');
      assert.match(decision.headline.label, confidence === 'confirmed' ? /Confirmed project/ : /Project findings/);
      assert.match(decision.recommendation, /Some project checks could not be completed/);
      assert.match(decision.recommendation, /verify your build and runtime/);
      assert.equal(upgradeConfirmationAction(value).variant, 'caution');
    }
  }
  const noRules = analysis({ projectCompatibility: project({
    findings: [finding()],
    analyzers: [...project().analyzers, { analyzerId: 'deprecated-api-compatibility', status: 'unavailable', findings: [], unavailableReason: 'deprecated-api-rules-unavailable' }],
  }) });
  assert.doesNotMatch(deriveUpgradeReviewDecision(noRules).recommendation, /Some project checks could not be completed/);
});

test('known fixed, remaining and unknown security evidence are reported independently', () => {
  const security = { status: 'unknown', resolvedAdvisories: [{ advisory: { severity: 'high' } }], remaining: [{ status: 'remains' }, { status: 'unknown' }] };
  const text = deriveUpgradeReviewDecision(analysis({ security })).recommendation;
  assert.match(text, /1 known vulnerability is confirmed resolved/);
  assert.match(text, /1 known vulnerability remains/);
  assert.match(text, /Some security outcomes could not be verified/);
  assert.doesNotMatch(text, /all.*resolved|safe update/);
  assert.match(deriveUpgradeReviewDecision(analysis({ security: { ...security, resolvedAdvisories: [], remaining: [] } })).recommendation, /could not be verified/);
});

test('the review has one summary, no separate recommendation card, and one action area', () => {
  const html = manageReview(analysis({ projectCompatibility: project({ findings: [finding()] }) }));
  assert.equal((html.match(/<p class="upgrade-decision__reason">/g) ?? []).length, 1);
  assert.doesNotMatch(html, /Recommended action|upgrade-recommended-heading/);
});

test('missing required project analyzers are shown as incomplete rather than green', () => {
  const value = analysis({
    projectCompatibility: project({
      analyzers: [{ analyzerId: 'project-source-scan', status: 'complete', findings: [] }],
    }),
  });
  const html = manageReview(value);
  const projectSignal = html.match(/<li class="upgrade-decision__signal upgrade-decision__signal--([^"]+)"><button[^>]+aria-label="Project compatibility: ([^"]+)\. View details"/);
  assert.ok(projectSignal);
  assert.equal(projectSignal[1], 'unknown');
  assert.equal(projectSignal[2], '2 incomplete checks');
  assert.doesNotMatch(projectSignal[0], /upgrade-decision__signal--ok/);
});

test('an aggregate dependency conflict without individual findings uses honest singular copy', () => {
  const html = manageReview(analysis({
    compatibility: { status: 'conflict', completeness: 'complete', findings: [] },
  }));
  assert.match(html, /aria-label="Dependency compatibility: Conflict found\. View details"/);
  assert.doesNotMatch(html, /Dependency compatibility: 1 conflict/);
});

test('the review jump action names the first area needing attention', () => {
  const html = manageReview(analysis({ projectCompatibility: project({ findings: [finding()] }) }));
  assert.match(html, /<button[^>]+class="button button--secondary upgrade-decision__review"[^>]*>Start with Project compatibility/);
  assert.doesNotMatch(html, />Review \d+ areas?</);
});

test('all Upgrade Review evidence disclosures start closed even when attention is required', () => {
  const html = manageReview(analysis({
    compatibility: { status: 'warning', completeness: 'partial', findings: [] },
    projectCompatibility: project({ findings: [finding()] }),
    security: null,
    verification: { configured: false, suggestedScriptNames: [] },
  }));
  const disclosures = [...html.matchAll(/<details class="upgrade-review-disclosure[^"]*"([^>]*)>/g)];
  assert.equal(disclosures.length, 5);
  for (const disclosure of disclosures) assert.doesNotMatch(disclosure[1], /\bopen(?:=|\b)/);
  assert.match(html, /Start with Dependency compatibility/);
  assert.match(html, /aria-label="Dependency compatibility: Warning\. View details"/);
});

test('checks that could not fully run are a coverage note, not a finding to review', () => {
  const partial = summary(manageReview(analysis({
    projectCompatibility: project({ analyzers: [...project().analyzers, { analyzerId: 'tooling-peer-alignment', status: 'partial', findings: [], unavailableReason: 'tooling-metadata-incomplete' }] }),
    security: { status: 'fixed', resolvedAdvisories: [{ advisory: { severity: 'high' } }, { advisory: { severity: 'low' } }], remaining: [] },
  })));
  assert.equal(partial, 'Fixes 2 known vulnerabilities. Some checks could not complete. Run your build and tests after upgrading.');

  const conflict = summary(manageReview(analysis({ compatibility: { status: 'conflict', completeness: 'complete', findings: [] } })));
  assert.match(conflict, /^Choose another target or resolve the dependency conflict first\./);

  const clean = summary(manageReview(analysis({ verification: { configured: true, scriptNames: ['test'] } })));
  assert.equal(clean, 'No issues were found. Run your build and tests after upgrading.');
});

test('verification status distinguishes configured checks from missing checks', () => {
  assert.doesNotMatch(manageReview(analysis()), /aria-label="Verification: Install \+ 2 scripts queued/);
  const configuredValue = analysis({ verification: { configured: true, scriptNames: ['test', 'build'] } });
  assert.match(manageReview(configuredValue), /aria-label="Verification: Install \+ 2 scripts queued\. View details"/);
});

test('Manage and standalone review render the same warning; selected target is not labeled latest', () => {
  const value = analysis({ projectCompatibility: project({ findings: [finding()] }) });
  const standalone = renderToStaticMarkup(createElement(UpgradeAnalysisBody, { packageName: 'next', targetVersion: value.targetVersion, analyzingPhase: null, analysis: value, onOpenAdvisory: noop, onConfigureVerification: noop }));
  const manage = manageReview(value);
  for (const html of [standalone, manage]) {
    assert.match(html, /Confirmed project compatibility issues/);
    assert.doesNotMatch(html, /This is a safe update|This is a compatible update/);
  }
  assert.match(standalone, /Review 1 project compatibility finding before upgrading/);
  assert.match(manage, /Review 1 project compatibility finding before upgrading/);
  assert.equal((manage.match(/<section class="upgrade-decision\b/g) ?? []).length, 1);
  assert.match(manage, /<div class="upgrade-decision__versions">[\s\S]*?<code>14\.2\.35<\/code>[\s\S]*?<code>15\.5\.24<\/code>/);
  assert.match(manage, />Start with Project compatibility</);
  for (const label of ['Dependency compatibility', 'Project compatibility', 'Security impact', 'Verification']) {
    assert.match(manage, new RegExp(`aria-label="${label}: [^"]+\\. View details"`));
  }
  assert.doesNotMatch(manage, /<dt>Latest version<\/dt>/);
  assert.equal((manage.match(/>Upgrade to 15\.5\.24/g) ?? []).length, 1, 'the footer is the sole upgrade action area');
  const footer = manage.match(/<div class="dialog-footer__standalone-actions">(.*?)<\/div>/s)?.[1];
  assert.ok(footer);
  assert.match(footer, /class="button button--primary button--upgrade"[^>]*>Upgrade to 15\.5\.24<\/button>/);
});

for (const count of [1, 2]) {
  test(`bulk review labels Publisher LTS alongside ${count} unchanged selected targets`, () => {
    const changes = Array.from({ length: count }, (_, index) => ({
      packageName: `pkg-${index}`, currentVersion: '1.0.0', targetVersion: '3.0.0',
      classification: 'prod', majorUpdate: true,
    }));
    const html = renderToStaticMarkup(createElement(UpgradeAnalysisBody, {
      packageName: 'pkg-0', targetVersion: '3.0.0', analyzingPhase: null,
      analysis: analysis({ changes }),
      publisherLtsByPackage: new Map(changes.map(change => [change.packageName, '2.0.0'])),
      onOpenAdvisory: noop, onConfigureVerification: noop,
    }));
    assert.equal((html.match(/Publisher LTS 2\.0\.0/g) ?? []).length, count);
    assert.equal((html.match(/class="smart-plan__versions">1\.0\.0 → 3\.0\.0/g) ?? []).length, count);
  });
}

function noUpgrade(rowOverrides, panelOverrides = {}) {
  const html = renderToStaticMarkup(createElement(UpgradeReviewPanel, {
    row: { name: 'lodash', current: '4.17.20', wanted: '4.17.20', latest: '4.17.20', range: '4.17.20', upgradeTo: null, upgradeReason: null, advisories: [], worstSeverity: null, ...rowOverrides },
    active: false, targetVersion: null, targetState: { phase: 'idle' }, analyzingPhase: null, analysis: null, sections: {}, hardStale: false, now, busy: false, error: null, disabled: false, usage: undefined, advisoriesAvailable: true,
    onAnalyzeUpgrade: noop, onTargetChange: noop, onConfirm: noop, onUseSmartPlan: noop, onCancel: noop, onConfigureVerification: noop, onRefresh: noop, onChangeTab: noop,
    onRefreshDashboard: noop,
    ...panelOverrides,
  }));
  return html;
}

for (const packageManager of ['npm', 'pnpm']) {
  test(`the Upgrade review points to the ${packageManager} workspace root when the installed version is missing`, () => {
    for (const unresolvable of ['no-lockfile', undefined]) {
      const row = { current: null, wanted: null, latest: null, unresolvable };
      const html = noUpgrade(row, { workspaceRootOutsideFolder: packageManager });
      assert.ok(html.includes('The installed version is unknown. Open the workspace root to check installed versions and which changes are available.'));
      assert.doesNotMatch(html, /Install dependencies|>Refresh</);
    }
  });
}

test('"No newer version" is only said when versions were actually compared', () => {
  const upToDate = noUpgrade({});
  assert.match(upToDate, /No newer version is currently available for lodash\./);
  assert.doesNotMatch(upToDate, />Refresh</);

  const offline = noUpgrade({ wanted: null, latest: null }, { updateResolutionAvailable: false });
  assert.match(offline, /Newer versions of lodash could not be checked\. The Packageawy log has the reason\./);
  assert.match(offline, /button--secondary[^>]*>Refresh</);
  assert.doesNotMatch(offline, /No newer version/);

  const failedOnly = noUpgrade({}, { updateResolutionAvailable: false });
  assert.match(failedOnly, /could not be checked/, 'a failed check in the last scan wins over stale cached versions');

  const noLockfile = noUpgrade({ current: null, wanted: null, latest: null, unresolvable: 'no-lockfile' });
  assert.match(noLockfile, /No lockfile is present, so the installed version is unknown\. Install dependencies, then refresh\./);
  assert.match(noLockfile, />Refresh</);

  const missingEntry = noUpgrade({ current: null, wanted: '4.17.21', latest: '4.17.21' });
  assert.match(missingEntry, /lodash is not in the lockfile yet, so there is no installed version to upgrade from\./);
  assert.doesNotMatch(missingEntry, /not checked/, 'versions may well have been fetched');

  const link = noUpgrade({ current: null, wanted: null, latest: null, unresolvable: 'workspace-link' });
  assert.match(link, /linked from a workspace package, not installed from the registry\./);
  assert.doesNotMatch(link, /Install dependencies|>Refresh</, 'installing cannot make a workspace link upgradeable');

  const guard = noUpgrade({ current: '2.0.0', wanted: '2.1.0', latest: '1.9.0' });
  assert.match(guard, /No safe upgrade target could be determined for lodash\./);
  assert.doesNotMatch(guard, /No newer version/);

  const busy = noUpgrade({ wanted: null, latest: null }, { updateResolutionAvailable: false, disabled: true });
  assert.match(busy, /<button[^>]*disabled=""[^>]*>Refresh</, 'Refresh follows the dialog\'s disabled state');
});

test('Refresh stays usable when upgrades are disabled by an incomplete scan', () => {
  // Found on Windows: the dialog disables upgrade actions after an incomplete
  // scan, and Refresh followed that rule, so the one way out was disabled.
  const html = noUpgrade({ wanted: null, latest: null }, { updateResolutionAvailable: false, disabled: true, refreshDisabled: false });
  assert.match(html, /<button type="button" class="button button--secondary">Refresh</);
  const blocked = noUpgrade({ wanted: null, latest: null }, { updateResolutionAvailable: false, disabled: false, refreshDisabled: true });
  assert.match(blocked, /<button[^>]*disabled=""[^>]*>Refresh</, 'a running change still blocks Refresh');
  const scanIncomplete = renderToStaticMarkup(createElement(UpgradeReviewPanel, {
    row: { name: 'lodash', current: '4.17.20', wanted: '4.17.21', latest: '4.17.21', range: '4.17.20', upgradeTo: '4.17.21', upgradeReason: 'update', advisories: [], worstSeverity: null },
    active: false, targetVersion: '4.17.21', analyzingPhase: null, analysis: null, sections: {}, hardStale: false, now, busy: false, error: null, usage: undefined, advisoriesAvailable: true,
    targetState: { phase: 'error', error: { code: 'scan-incomplete', message: 'Upgrades are paused because the last scan could not check every package. Refresh to scan again.' } },
    disabled: true, refreshDisabled: false,
    onAnalyzeUpgrade: noop, onTargetChange: noop, onConfirm: noop, onUseSmartPlan: noop, onCancel: noop, onConfigureVerification: noop, onRefresh: noop, onChangeTab: noop,
    onRetryTargets: noop, onRefreshDashboard: noop,
  }));
  assert.match(scanIncomplete, /upgrade-target-picker__retry"[^>]*>Refresh</);
  assert.doesNotMatch(scanIncomplete, /upgrade-target-picker__retry" disabled/, 'the version list Refresh is enabled too');
});

test('the dialog uses the dashboard Refresh rule for its Refresh buttons', async () => {
  const { readFile } = await import('node:fs/promises');
  const app = await readFile(new URL('../webview/src/App.tsx', import.meta.url), 'utf8');
  assert.match(app, /onRefreshDashboard: refresh,[\s\S]{0,200}refreshDisabled: actionsDisabled,/);
});

test('version list Retry keeps the upgrade rule, only its Refresh form uses the dashboard rule', () => {
  const render = (error, panel) => renderToStaticMarkup(createElement(UpgradeReviewPanel, {
    row: { name: 'lodash', current: '4.17.20', wanted: '4.17.21', latest: '4.17.21', range: '4.17.20', upgradeTo: '4.17.21', upgradeReason: 'update', advisories: [], worstSeverity: null },
    active: false, targetVersion: '4.17.21', analyzingPhase: null, analysis: null, sections: {}, hardStale: false, now, busy: false, error: null, usage: undefined, advisoriesAvailable: true,
    targetState: { phase: 'error', error }, onAnalyzeUpgrade: noop, onTargetChange: noop, onConfirm: noop, onUseSmartPlan: noop, onCancel: noop,
    onConfigureVerification: noop, onRefresh: noop, onChangeTab: noop, onRetryTargets: noop, onRefreshDashboard: noop, ...panel,
  }));
  const timeout = { code: 'timeout', message: 'Could not reach registry.npmjs.org in time.' };
  // A finished review keeps the dashboard's actions disabled, but Retry only reloads this list.
  assert.match(render(timeout, { disabled: false, refreshDisabled: true }), /upgrade-target-picker__retry">Retry</);
  assert.match(render(timeout, { disabled: true, refreshDisabled: false }), /upgrade-target-picker__retry" disabled="">Retry</);
  const incomplete = { code: 'scan-incomplete', message: 'Upgrades are paused because the last scan could not check every package. Refresh to scan again.' };
  assert.match(render(incomplete, { disabled: false, refreshDisabled: true }), /upgrade-target-picker__retry" disabled="">Refresh</, 'Refresh is blocked while a change runs');
});
