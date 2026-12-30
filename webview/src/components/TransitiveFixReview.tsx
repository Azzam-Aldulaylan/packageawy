import { DialogFooterActions } from './DialogFooter.js';
import { AnalysisLoading } from './AnalysisLoading.js';
import { ChangeResult } from './ChangeResult.js';
import { useContext } from 'react';
import { DependencyChangeContext } from './DependencyChangeStatus.js';
import type { ReactElement } from 'react';
import { buildLockfileReconciliationArgs } from '../../../src/core/upgrade/plan.js';
import { compareSeverityAndKev } from '../../../src/host/severityDisplay.js';

import type {
  TransitiveRemediationAdvisorySummary,
  TransitiveRemediationChange,
  TransitiveRemediationPlanSummary,
  TransitiveRemediationProgressPhase,
} from '../../../src/host/webviewProtocol.js';
import type { TransitiveFixUiState } from '../transitiveRemediationState.js';
import {
  IconAlertTriangle,
  IconCheck,
  IconFile,
  IconHelpCircle,
  IconListChecks,
  IconRefresh,
  IconRoute,
  IconShield,
  IconXCircle,
} from '../icons.js';
import { DirectionalButton } from './DirectionalButton.js';
import { KnownExploitedBadge } from './KnownExploited.js';
import { SeverityBadge } from './SeverityBadge.js';
import { StatusBanner } from './StatusBanner.js';
import { VulnerabilityIdentifierLinks } from './VulnerabilityCard.js';
import type { OpenAdvisoryHandler } from './VulnerabilityCard.js';
import { useVerificationOptIn, VerificationSuggestions } from './VerificationSuggestions.js';

const PROGRESS_LABEL: Record<TransitiveRemediationProgressPhase, string> = {
  preparing: 'Preparing the reviewed lockfile change…',
  installing: 'Installing the reviewed dependency tree…',
  'verifying-security': 'Checking that the vulnerabilities are resolved…',
  'verifying-project': 'Running project verification…',
  'rolling-back': 'Restoring the previous dependency state…',
};

function versionSet(versions: readonly string[], emptyLabel: string): string {
  return versions.length === 0 ? emptyLabel : versions.join(', ');
}

function ChangeSummary({ change }: { change: TransitiveRemediationChange }): ReactElement {
  return (
    <li className="transitive-review__change">
      <div className="transitive-review__change-line">
        <code>{change.packageName}</code>
        <span className="transitive-review__version"><code>{versionSet(change.fromVersions, 'Not installed')}</code></span>
        <span>to</span>
        <span className="transitive-review__version transitive-review__version--target"><code>{versionSet(change.toVersions, 'Removed')}</code></span>
        {change.targeted ? <span className="status-badge">Security target</span> : null}
      </div>
      {change.affectedPaths.length > 0 ? (
        <details className="transitive-review__paths">
          <summary>{change.affectedPaths.length} affected dependency {change.affectedPaths.length === 1 ? 'path' : 'paths'}</summary>
          <ul>
            {change.affectedPaths.map((path) => <li key={path.join('\u0000')}><code>{path.join(' then ')}</code></li>)}
          </ul>
        </details>
      ) : (
        <p className="transitive-review__related-change">Additional lockfile change</p>
      )}
    </li>
  );
}

function AdvisoryList({
  title,
  advisories,
  tone,
  rootPackage,
  onOpenAdvisory,
}: {
  title: string;
  advisories: readonly TransitiveRemediationAdvisorySummary[];
  tone: 'resolved' | 'remaining' | 'introduced';
  rootPackage: string;
  onOpenAdvisory: OpenAdvisoryHandler;
}): ReactElement | null {
  if (advisories.length === 0) return null;
  return (
    <section className={`transitive-review__advisories transitive-review__advisories--${tone}`}>
      <h5>{title} <span>{advisories.length}</span></h5>
      <ul>
        {[...advisories].sort((a, b) => compareSeverityAndKev(a.severity, b.severity, a.kevMatch, b.kevMatch)).map((advisory) => (
          <li key={`${advisory.advisoryId}:${advisory.flaggedPackage}`}>
            <SeverityBadge severity={advisory.severity} />
            {advisory.kevMatch !== undefined ? <KnownExploitedBadge /> : null}
            <span className="transitive-review__advisory-copy">
              <VulnerabilityIdentifierLinks
                identifiers={advisory.identifiers}
                onOpen={(identifier) => onOpenAdvisory(
                  rootPackage,
                  identifier,
                  advisory.affectedPaths[0] ?? [rootPackage],
                  identifier
                )}
              />
              <span>{advisory.flaggedPackage}: {advisory.title}</span>
            </span>
          </li>
        ))}
      </ul>
    </section>
  );
}

function SafetyFacts({ plan, selectable }: { plan: TransitiveRemediationPlanSummary; selectable: boolean }): ReactElement {
  const { selected } = useVerificationOptIn(plan.analysisId, plan.verification);
  const installCommand = plan.packageManager === null ? null
    : [plan.packageManager, ...buildLockfileReconciliationArgs(plan.packageManager, { ignoreScripts: false })].join(' ');
  return (
    <div className="transitive-review__facts">
      <section>
        <h5><IconShield /> Safety checks</h5>
        <dl>
          <div><dt>Direct dependency</dt><dd><code>{plan.rootPackage}@{plan.currentVersion}</code> unchanged</dd></div>
          <div><dt>New vulnerabilities</dt><dd>{plan.introducedAdvisories.length === 0 ? 'None found' : plan.introducedAdvisories.length}</dd></div>
        </dl>
      </section>
      <section>
        <h5><IconFile /> Files</h5>
        <dl>
          <div><dt>{plan.files.manifestPath}</dt><dd>{plan.files.manifestChanged ? 'Changes' : 'Unchanged'}</dd></div>
          <div><dt>{plan.files.lockfilePath}</dt><dd>{plan.files.lockfileChanged ? 'Changes' : 'Unchanged'}</dd></div>
        </dl>
      </section>
      <section>
        <h5><IconListChecks /> Verification</h5>
        {selectable ? (
          <VerificationSuggestions analysisId={plan.analysisId} verification={plan.verification} actionLabel="this fix" />
        ) : null}
        <p>
          {plan.verification.configured
            ? `Security rescan plus ${plan.verification.scriptNames.join(', ')}`
            : selected.length > 0
              ? `Security rescan plus ${selected.join(', ')}`
              : 'Security rescan only. No project verification scripts configured.'}
        </p>
        <p>
          {installCommand === null ? null : <>Packageawy runs <code>{installCommand}</code> using the reviewed lockfile.{' '}</>}
          Lifecycle scripts are{' '}
          {plan.lifecycleScriptsEnabled ? 'enabled' : 'disabled'}.
        </p>
      </section>
    </div>
  );
}

function DetailedPlan({
  plan,
  onOpenAdvisory,
  selectable = false,
}: {
  plan: TransitiveRemediationPlanSummary;
  onOpenAdvisory: OpenAdvisoryHandler;
  /** True only on the reviewed plan, before Apply. */
  selectable?: boolean;
}): ReactElement {
  return (
    <div className="transitive-review__details">
      <section>
        <h4>Dependency changes</h4>
        <ul className="transitive-review__changes">
          {plan.changes.map((change) => <ChangeSummary key={`${change.packageName}:${change.affectedPaths.map((path) => path.join('>')).join('|')}`} change={change} />)}
        </ul>
      </section>
      <section>
        <h4>Security impact</h4>
        <div className="transitive-review__advisory-groups">
          <AdvisoryList title="Resolved" advisories={plan.resolvedAdvisories} tone="resolved" rootPackage={plan.rootPackage} onOpenAdvisory={onOpenAdvisory} />
          <AdvisoryList title="Still present" advisories={plan.remainingAdvisories} tone="remaining" rootPackage={plan.rootPackage} onOpenAdvisory={onOpenAdvisory} />
          <AdvisoryList title="Introduced" advisories={plan.introducedAdvisories} tone="introduced" rootPackage={plan.rootPackage} onOpenAdvisory={onOpenAdvisory} />
        </div>
      </section>
      <SafetyFacts plan={plan} selectable={selectable} />
    </div>
  );
}

function PlanUnavailable({
  plan,
  onRetry,
  onOpenAdvisory,
  disabled,
}: {
  plan: TransitiveRemediationPlanSummary;
  onRetry: (analysisId: string) => void;
  disabled: boolean;
  onOpenAdvisory: OpenAdvisoryHandler;
}): ReactElement {
  const unsafe = plan.outcome === 'unsafe';
  return (
    <div className="transitive-review">
      <StatusBanner
        tone={unsafe ? 'warning' : 'info'}
        icon={unsafe ? <IconAlertTriangle /> : plan.outcome === 'unavailable' ? <IconHelpCircle /> : <IconXCircle />}
      >
        <strong>{unsafe ? 'Automatic fix blocked' : plan.outcome === 'unavailable' ? 'Could not verify a fix' : 'No compatible fix found'}</strong>
        <span>{plan.explanation}</span>
      </StatusBanner>
      {plan.blockingReasons.length > 0 ? (
        <ul className="transitive-review__reasons">
          {plan.blockingReasons.map((reason) => <li key={reason}>{reason}</li>)}
        </ul>
      ) : null}
      {plan.changes.length > 0 ? <DetailedPlan plan={plan} onOpenAdvisory={onOpenAdvisory} /> : null}
      <DialogFooterActions>
        <button type="button" className="button button--primary" onClick={() => onRetry(plan.analysisId)} disabled={disabled}>
          <IconRefresh /> Check again
        </button>
      </DialogFooterActions>
    </div>
  );
}

export function TransitiveFixReview({
  rootPackage,
  subject,
  dependencyPath,
  state,
  disabled,
  onAnalyze,
  onReview,
  onApply,
  onCancel,
  onRetry,
  onOpenAdvisory,
}: {
  rootPackage: string;
  subject: string;
  dependencyPath: readonly string[];
  state: TransitiveFixUiState | undefined;
  disabled: boolean;
  onAnalyze: () => void;
  onReview: (analysisId: string) => void;
  onApply: (analysisId: string) => void;
  onCancel: (analysisId: string) => void;
  onRetry: (analysisId: string) => void;
  onOpenAdvisory: OpenAdvisoryHandler;
}): ReactElement {
  const change = useContext(DependencyChangeContext);
  if (state === undefined) {
    return (
      <div className="transitive-review">
        <p className="transitive-review__context"><code>{subject}</code> is introduced through <code>{dependencyPath.join(' then ')}</code>.</p>
        <DialogFooterActions><DirectionalButton direction="forward" className="button button--primary" disabled={disabled} onClick={onAnalyze}>
          Check transitive fixes
        </DirectionalButton></DialogFooterActions>
      </div>
    );
  }

  if (state.phase === 'analyzing') {
    return (
      <div className="transitive-review" role="status" aria-live="polite">
        <p className="transitive-review__progress"><IconRefresh className="banner__icon--spin" /> Checking compatible lockfile changes and security impact…</p>
      </div>
    );
  }

  if (state.phase === 'error') {
    return (
      <div className="transitive-review">
        <StatusBanner tone="error">
          <strong>Couldn’t check transitive fixes</strong>
          <span>{state.message}</span>
        </StatusBanner>
        <DialogFooterActions>
          <button type="button" className="button button--primary" onClick={onAnalyze} disabled={disabled}>
            <IconRefresh /> Try again
          </button>
        </DialogFooterActions>
      </div>
    );
  }

  if (state.phase === 'not-needed') {
    return (
      <div className="transitive-review">
        <StatusBanner tone="info" icon={<IconCheck />}>
          <strong>No transitive fix needed</strong>
          <span>{state.message}</span>
        </StatusBanner>
      </div>
    );
  }

  if (state.phase === 'legacy-result') {
    return (
      <div className="transitive-review">
        <StatusBanner
          tone="warning"
          icon={<IconRefresh />}
        >
          <strong>Reload the Extension Development Host</strong>
          <span>
            This panel received the older transitive-check response for <code>{rootPackage}</code>. Reload the development host,
            reopen the dashboard, and check the fix again to build an actionable plan.
          </span>
        </StatusBanner>
      </div>
    );
  }

  const plan = state.plan;
  if (state.phase === 'stale') {
    return (
      <div className="transitive-review">
        <StatusBanner tone="warning">
          <strong>Fix review is out of date</strong>
          <span>{state.message}</span>
        </StatusBanner>
        <DialogFooterActions>
          <button type="button" className="button button--primary" onClick={() => onRetry(plan.analysisId)} disabled={disabled}>
            <IconRefresh /> Re-check fix
          </button>
        </DialogFooterActions>
      </div>
    );
  }

  if (state.phase === 'applying') {
    return (
      <div className="transitive-review">
        <AnalysisLoading headingId="transitive-running-heading" label={state.cancelRequested ? 'Stopping at a safe point, then restoring if needed…' : `Applying dependency fix for ${plan.rootPackage}...`}
          paused={change.task === 'still-running' || change.blocked}
          announcement={state.cancelRequested ? 'Stopping at a safe point, then restoring if needed…' : PROGRESS_LABEL[state.progress]} />
        <DialogFooterActions><button type="button" className="button button--secondary" disabled={state.cancelRequested} onClick={() => onCancel(plan.analysisId)}>
          {state.cancelRequested ? 'Cancelling…' : 'Cancel fix'}
        </button></DialogFooterActions>
      </div>
    );
  }

  if (state.phase === 'result') {
    const result = state.result;
    const recovery = result.outcome === 'recovery-required';
    const success = result.outcome === 'verified';
    const kept = ['verified', 'partial', 'unverified'].includes(result.outcome) && result.rollback === 'not-needed';
    const restored = !recovery && (result.rollback === 'succeeded' || (result.outcome === 'cancelled' && result.rollback === 'not-needed'));
    return <ChangeResult flow="Transitive fix" headingId="transitive-result-heading"
      title={success ? 'Transitive fix done' : recovery ? 'Recovery required' : result.outcome === 'rolled-back' ? 'Changes rolled back' : result.outcome === 'cancelled' ? 'Fix cancelled' : 'Transitive fix done with a warning'}
      summary={result.message} warning={!success} error={recovery} blocked={recovery}
      noProjectChecks={result.noProjectChecks === true || result.verification === 'not-configured'}
      packages={plan.changes.map(change => kept
        ? { name: change.packageName, from: versionSet(change.fromVersions, 'not installed'), to: versionSet(change.toVersions, 'removed') }
        : { name: change.packageName, ...(restored ? { from: versionSet(change.fromVersions, 'not installed') } : {}), status: restored ? result.rollback === 'succeeded' ? 'Restored' : 'Unchanged' : 'Current version unknown' })}
      {...(result.checks === undefined ? {} : { checks: result.checks })} {...(result.undoId === undefined ? {} : { undoId: result.undoId })}
      facts={[
        { label: 'Security verification', value: result.verification.replaceAll('-', ' ') },
        { label: 'Rollback', value: result.rollback.replaceAll('-', ' ') },
        { label: 'Manifest', value: plan.files.manifestPath },
        { label: 'Lockfile', value: plan.files.lockfilePath },
      ]}>
      {recovery && result.reason !== 'install-inputs-changed' ? <section className="transitive-review__recovery"><h5>Recover the installed dependency state</h5><p>
        Select Start recovery and choose which dependency files to keep or restore first.
        {' '}node_modules may not match the dependency files. To reinstall by hand, review the dependency files and run{' '}
        <code>{plan.packageManager} install</code> in the project directory.
      </p></section> : null}
      <AdvisoryList title="Resolved" advisories={result.resolvedAdvisories} tone="resolved" rootPackage={plan.rootPackage} onOpenAdvisory={onOpenAdvisory} />
      <AdvisoryList title="Still present" advisories={result.remainingAdvisories} tone="remaining" rootPackage={plan.rootPackage} onOpenAdvisory={onOpenAdvisory} />
      <AdvisoryList title="Introduced" advisories={result.introducedAdvisories} tone="introduced" rootPackage={plan.rootPackage} onOpenAdvisory={onOpenAdvisory} />
    </ChangeResult>;
  }

  if (plan.outcome === 'no-fix' || plan.outcome === 'unsafe' || plan.outcome === 'unavailable') {
    return <PlanUnavailable plan={plan} onRetry={onRetry} disabled={disabled} onOpenAdvisory={onOpenAdvisory} />;
  }

  const targeted = plan.changes.filter((change) => change.targeted);
  const headlineChanges = targeted.length > 0 ? targeted : plan.changes;
  return (
    <div className="transitive-review">
      <StatusBanner tone={plan.outcome === 'partial' ? 'warning' : 'info'} icon={plan.outcome === 'partial' ? <IconAlertTriangle /> : <IconRoute />}>
        <strong>{plan.outcome === 'partial' ? 'Partial transitive fix available' : 'Transitive fix available'}</strong>
        <span>
          {headlineChanges.map(({ packageName, fromVersions, toVersions }) => {
            if (toVersions.length === 0) return `${packageName} will be removed.`;
            if (fromVersions.length === 0) return `${packageName} will be installed at ${toVersions.join(', ')}.`;
            return `${packageName} changes from ${fromVersions.join(', ')} to ${toVersions.join(', ')}.`;
          }).join(' ')}
          {' '}This does not change <code>{plan.rootPackage}</code> from <code>{plan.currentVersion}</code>.
        </span>
      </StatusBanner>
      {state.reviewed ? (
        <>
          <DetailedPlan plan={plan} onOpenAdvisory={onOpenAdvisory} selectable />
          <DialogFooterActions>
            <button type="button" className="button button--secondary" disabled={disabled} onClick={() => onRetry(plan.analysisId)}>
              <IconRefresh /> Re-check plan
            </button>
            <DirectionalButton direction="forward" className="button button--primary" disabled={disabled} onClick={() => onApply(plan.analysisId)}>
              {plan.outcome === 'partial' ? 'Apply partial fix' : 'Apply fix'}
            </DirectionalButton>
          </DialogFooterActions>
        </>
      ) : (
        <DialogFooterActions><DirectionalButton direction="forward" className="button button--primary" disabled={disabled} onClick={() => onReview(plan.analysisId)}>
          Review fix
        </DirectionalButton></DialogFooterActions>
      )}
    </div>
  );
}
