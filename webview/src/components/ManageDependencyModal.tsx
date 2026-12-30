import { DialogFooter, DialogFooterScope } from './DialogFooter.js';
import { UpgradeChangeResult } from './ChangeResult.js';
import { TransitiveFixReview } from './TransitiveFixReview.js';
import { DependencyChangeStatus } from './DependencyChangeStatus.js';
import { useEffect, useRef } from 'react';
import type { KeyboardEvent as ReactKeyboardEvent, MouseEvent as ReactMouseEvent, ReactElement, ReactNode } from 'react';

import type { PackageRow, Severity } from '../../../src/core/types.js';
import type { DependencyFinding } from '../../../src/core/hygiene/types.js';
import type {
  RemoveAnalysisPresentation,
  RemoveProgressPhase,
  RemoveResultPresentation,
  SupportedPackageManager,
  UpgradeAnalysisPresentation,
  UpgradeResultPresentation,
} from '../../../src/host/webviewProtocol.js';
import type { UpgradeAnalysisSections } from '../../../src/host/upgradeAnalysisSections.js';
import {
  shouldQuarantineUpgradeDerivedData,
  shouldShowUpgradeVulnerabilitySeverity,
} from '../../../src/host/upgradeReviewUiState.js';
import type { UpgradeEnrichmentUiState } from '../../../src/host/upgradeReviewUiState.js';
import { isTopmostTrap, trapFocus } from '../focusTrap.js';
import { CLASSIFICATION_LABEL, classificationOf } from '../dependencyClassification.js';
import { IconFolder, IconInfo, IconRefresh, IconShield, IconSliders, IconTrash, IconTrendUp, IconX } from '../icons.js';
import type { RemovalImpactState } from '../removalImpactState.js';
import type { TransitiveFixUiState } from '../transitiveRemediationState.js';
import { OverviewPanel } from './OverviewPanel.js';
import { PackageIcon } from './PackageIcon.js';
import {
  RemovalErrorPanel,
  RemovalResultPanel,
  RemovalRunningPanel,
  removalViewFocusTarget,
} from './RemovalProgressPanels.js';
import type { RemovalView } from './RemovalProgressPanels.js';
import { RemovalReviewPanel } from './RemovalReviewPanel.js';
import { StatusBadge } from './StatusBadge.js';
import { UpgradeReviewPanel } from './UpgradeReviewPanel.js';
import type { UpgradeTargetLoadState } from './UpgradeTargetSelector.js';
import { UsageReferencesPanel } from './UsageReferencesPanel.js';
import type { UsageRequestState } from './UsageReferencesPanel.js';
import { VulnerabilitiesPanel } from './VulnerabilitiesPanel.js';
import { DirectionalButton } from './DirectionalButton.js';
import { CurrentVersionCell } from './VersionCell.js';

export type ManageTabId = 'overview' | 'vulnerabilities' | 'usage' | 'upgrade' | 'removal';

interface UpgradeReviewState {
  /** The upgrade target this row currently offers, or null when none. */
  targetVersion: string | null;
  targetState: UpgradeTargetLoadState;
  /** True exactly when this row's upgrade is the one App.tsx currently has loaded. */
  active: boolean;
  analysis: UpgradeAnalysisPresentation | null;
  /** Streamed progress. Only the final analysis reveals review results. */
  sections: UpgradeAnalysisSections;
  /** True when the host has flagged `analysis` as structurally stale (manifest/lockfile changed since it ran): a non-authoritative UX hint that blocks Confirm/Use-smart-plan until Refresh. */
  hardStale: boolean;
  busy: boolean;
  error: string | null;
  confirmRefreshing?: boolean;
  onAnalyze: (target: string) => void;
  onTargetChange: (target: string) => void;
  onConfirm: (securityAcknowledged?: boolean) => void;
  onUseSmartPlan: (securityAcknowledged?: boolean) => void;
  onCancel: () => void;
  onConfigureVerification: () => void;
  /** Re-runs analysis for the same row/target: Cancel followed immediately by a fresh Analyze, not a new mechanism. */
  onRefresh: () => void;
  /** Loads the version list again with a new request after it failed. */
  onRetryTargets?: () => void;
  /** Refreshes the whole dashboard (not this analysis) when the version list needs revalidated data. */
  onRefreshDashboard?: () => void;
  /** Whether a dashboard refresh is allowed right now (the dashboard's own Refresh rule). */
  refreshDisabled?: boolean;
}

interface RemovalReviewState {
  /** True exactly when this row's removal is the one App.tsx currently has loaded. */
  active: boolean;
  analysis: RemoveAnalysisPresentation | null;
  busy: boolean;
  error: { code: string; message: string } | null;
  onAnalyze: () => void;
  onConfirm: () => void;
  onConfigureVerification: () => void;
}

/** A removal this dialog started: running, or finished with the host's result. */
export type ManageRemovalRun =
  | { phase: 'running'; progress: RemoveProgressPhase | null }
  | { phase: 'result'; result: RemoveResultPresentation }
  | { phase: 'error'; error: { code: string; message: string }; details?: import('../../../src/host/webviewProtocol.js').RemovalFailureDetails };

/**
 * The Manage dialog footer line. The read-only promise holds only until a
 * change runs from this dialog. After that, say what happened instead.
 */
export function manageFooterNote(
  result: UpgradeResultPresentation | null,
  removal: ManageRemovalRun | null = null
): string | null {
  if (removal !== null) {
    if (removal.phase !== 'result') return null;
    return removal.result.outcome === 'rolled-back'
      ? 'Your dependency files were restored.'
      : 'Changes were applied to package.json and the lockfile.';
  }
  if (result === null) {
    return 'Analysis does not modify your project. Registry metadata and the local package manager may be used during analysis.';
  }
  if (result.application === 'applied') return 'Changes were applied to package.json and the lockfile.';
  if (result.application === 'rolled-back') return 'Your dependency files were restored.';
  return null;
}

function DerivedDataQuarantinePanel({
  label,
  row,
  enrichment,
  onRetryEnrichment,
}: {
  label: string;
  row?: PackageRow | undefined;
  enrichment: UpgradeEnrichmentUiState;
  onRetryEnrichment: () => void;
}): ReactElement {
  return (
    <section
      className="analysis-card analysis-card--full"
      role={enrichment.phase === 'refreshing' ? 'status' : 'alert'}
      aria-live="polite"
    >
      <h3 className="analysis-card__title">
        {enrichment.phase === 'refreshing'
          ? 'Refreshing dependency data'
          : enrichment.phase === 'failed'
            ? 'Dependency data refresh failed'
            : 'Dependency data refresh superseded'}
      </h3>
      {row !== undefined ? (
        <dl className="manage-glance">
          <div className="manage-glance__row"><dt>Current version</dt><dd><code>{row.current ?? 'Not resolved'}</code></dd></div>
          <div className="manage-glance__row"><dt>Declared range</dt><dd><code>{row.range}</code></dd></div>
          <div className="manage-glance__row"><dt>Dependency type</dt><dd>{CLASSIFICATION_LABEL[classificationOf(row)]}</dd></div>
        </dl>
      ) : null}
      {enrichment.phase === 'refreshing' ? (
        <p className="analysis-card__pending-label">
          <IconRefresh className="banner__icon--spin" aria-hidden="true" /> {label}
        </p>
      ) : (
        <div className="upgrade-enrichment-warning">
          <p>
            <IconInfo aria-hidden="true" /> {enrichment.message} Registry and vulnerability details remain unavailable until a refresh succeeds.
          </p>
          {enrichment.phase === 'failed' ? (
            <button type="button" className="button button--secondary" onClick={onRetryEnrichment}>
              Retry dependency data refresh
            </button>
          ) : null}
        </div>
      )}
    </section>
  );
}

function TabButton({
  id,
  label,
  icon,
  active,
  dotTone,
  onSelect,
}: {
  id: ManageTabId;
  label: string;
  icon: ReactElement;
  active: boolean;
  /** A quiet, glanceable status dot, never a second announcement of information the tab's content already states in full. Absent when there's nothing worth flagging. */
  dotTone?: 'neutral' | 'active' | Severity | undefined;
  onSelect: (id: ManageTabId) => void;
}): ReactElement {
  const onKeyDown = (event: ReactKeyboardEvent<HTMLButtonElement>): void => {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
    const tabList = event.currentTarget.closest<HTMLElement>('[role="tablist"]');
    if (tabList === null) return;
    const tabs = Array.from(tabList.querySelectorAll<HTMLButtonElement>('[role="tab"]'));
    const currentIndex = tabs.indexOf(event.currentTarget);
    if (currentIndex < 0) return;

    let nextIndex: number;
    if (event.key === 'Home') nextIndex = 0;
    else if (event.key === 'End') nextIndex = tabs.length - 1;
    else if (event.key === 'ArrowRight') nextIndex = (currentIndex + 1) % tabs.length;
    else nextIndex = (currentIndex - 1 + tabs.length) % tabs.length;

    const nextTab = tabs[nextIndex];
    if (nextTab === undefined) return;
    event.preventDefault();
    nextTab.focus({ preventScroll: true });
    nextTab.click();
  };

  return (
    <button
      id={`manage-tab-${id}`}
      type="button"
      className={`manage-tabs__tab manage-tabs__tab--${id}${active ? ' manage-tabs__tab--active' : ''}`}
      role="tab"
      aria-controls="manage-panel"
      aria-selected={active}
      tabIndex={active ? 0 : -1}
      onClick={() => onSelect(id)}
      onKeyDown={onKeyDown}
    >
      <span className="manage-tabs__icon" aria-hidden="true">
        {icon}
      </span>
      <span className="manage-tabs__label">{label}</span>
      {dotTone !== undefined ? <span className={`manage-tabs__dot manage-tabs__dot--${dotTone}`} aria-hidden="true" /> : null}
    </button>
  );
}

/**
 * The unified "Manage dependency" workspace: one modal shell hosting five
 * sections (Overview, Vulnerabilities, Usage & references, Upgrade review,
 * Removal review) rather than a grid of action cards plus a separate
 * "Dependency details" drawer. Switching sections never closes or reopens
 * the modal, and never re-triggers analysis that already ran this session,
 * see OverviewPanel.tsx on how each action card hands off to its
 * dedicated tab instead of a second dialog.
 *
 * Every mutating flow this workspace offers reuses an existing, unchanged
 * host-owned pipeline end to end: this shell only ever routes to a tab and
 * forwards a callback, never re-derives eligibility or constructs a second
 * analyzer:
 *  - Upgrade review: the same `{ type: 'upgrade' }` preflight/confirm
 *    pipeline the row's former button already used, rendered inline via
 *    UpgradeAnalysisBody instead of a separate UpgradeAnalysisModal.
 *  - Removal review: the same analyze-removal-impact preview plus the real
 *    bulk-remove/confirm-remove transaction (one package), rendered inline
 *    via RemoveAnalysisBody instead of a separate RemoveAnalysisModal.
 *  - Vulnerabilities / Usage & references: the scan's advisory and
 *    usage-analysis data, rendered with VulnerabilityCard and the
 *    usage-reference components.
 */
export function ManageDependencyModal({
  requestNotice,
  row,
  allRows,
  remediation,
  removalImpact,
  usage,
  hygieneFindings,
  activeTab,
  onChangeTab,
  actionsDisabled,
  upgradeDisabled,
  updateResolutionAvailable,
  workspaceRootOutsideFolder,
  packageManagerReadOnlyReason,
  advisoriesAvailable,
  advisoriesOff = false,
  blockClose,
  upgradeResult,
  upgradeEnrichment,
  upgrade,
  removal,
  removalRun = null,
  onAnalyzeRemediation,
  onDismissRemediation,
  onReviewRemediation,
  onApplyRemediation,
  onCancelRemediation,
  onRetryRemediation,
  onOpenAdvisory,
  onReanalyzeUsage,
  onOpenUsageReference,
  onRetryUpgradeEnrichment,
  now,
  onClose,
  closeLabel = 'Close',
}: {
  requestNotice?: ReactNode;
  row: PackageRow;
  /** Every host-issued row in the same completed scan, used only to aggregate graph-proven vulnerability roots and paths. */
  allRows: readonly PackageRow[];
  remediation: TransitiveFixUiState | undefined;
  removalImpact: RemovalImpactState;
  usage: UsageRequestState | undefined;
  hygieneFindings: readonly DependencyFinding[];
  activeTab: ManageTabId;
  onChangeTab: (tab: ManageTabId) => void;
  /** True while another upgrade/removal/remediation holds the panel-wide lock elsewhere: disables mutating CTAs, never the modal itself (opening Manage is always fast). */
  actionsDisabled: boolean;
  /** Upgrade-only gate for incomplete Stage-1 update/advisory data. */
  upgradeDisabled: boolean;
  updateResolutionAvailable: boolean;
  workspaceRootOutsideFolder?: SupportedPackageManager | undefined;
  packageManagerReadOnlyReason?: string | undefined;
  advisoriesAvailable: boolean;
  /** The project turned the advisory check off. Panels say so instead of reporting missing data. */
  advisoriesOff?: boolean;
  /** True only while a protected, hard-to-reverse operation this modal itself started is actually running (a file-mutating install/removal, or the removal-impact scan): X/Escape refuse to close until it settles, same discipline the modal already had. */
  blockClose: boolean;
  upgradeResult: UpgradeResultPresentation | null;
  upgradeEnrichment: UpgradeEnrichmentUiState | null;
  upgrade: UpgradeReviewState;
  removal: RemovalReviewState;
  /** Set while a removal started here runs and while its result is shown. */
  removalRun?: ManageRemovalRun | null;
  onAnalyzeRemediation: (packageName: string) => void;
  onDismissRemediation: () => void;
  onReviewRemediation: (packageName: string, analysisId: string) => void;
  onApplyRemediation: (analysisId: string) => void;
  onCancelRemediation: (analysisId: string) => void;
  onRetryRemediation: (analysisId: string) => void;
  onOpenAdvisory: (packageName: string, advisoryId: string | number, path: string[], reference?: string) => void;
  onReanalyzeUsage: (packageName: string) => void;
  onOpenUsageReference: (usageId: string, referenceIndex: number) => void;
  onRetryUpgradeEnrichment: () => void;
  now: number;
  onClose: () => void;
  /** When opened from another workspace, closing returns there instead of abandoning the task. */
  closeLabel?: string;
}): ReactElement {
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const footerNote = manageFooterNote(upgradeResult, removalRun);
  const closeButtonRef = useRef<HTMLButtonElement | null>(null);
  const previouslyFocused = useRef<Element | null>(null);

  useEffect(() => {
    previouslyFocused.current = document.activeElement;
    const returnButton = dialogRef.current?.querySelector<HTMLButtonElement>('[data-smart-cleanup-return]');
    if (returnButton !== undefined && returnButton !== null && !returnButton.disabled) {
      returnButton.focus();
      return () => {
        if (previouslyFocused.current instanceof HTMLElement) previouslyFocused.current.focus();
      };
    }
    const closeButton = closeButtonRef.current;
    if (closeButton !== null && !closeButton.disabled) closeButton.focus();
    else {
      const activeTabButton = dialogRef.current?.querySelector<HTMLButtonElement>('[role="tab"][aria-selected="true"]');
      if (activeTabButton !== undefined && activeTabButton !== null) activeTabButton.focus();
      else dialogRef.current?.focus();
    }
    return () => {
      if (previouslyFocused.current instanceof HTMLElement) previouslyFocused.current.focus();
    };
  }, []);

  useEffect(() => {
    const node = dialogRef.current;
    return node === null ? undefined : trapFocus(node);
  }, []);

  // Listens on the document, like the focus trap, so Escape still closes the
  // dialog when a view swap removed the focused control and focus fell out.
  useEffect(() => {
    const node = dialogRef.current;
    if (node === null) return;
    const ownerDocument = node.ownerDocument;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape' || event.defaultPrevented || !isTopmostTrap(node)) return;
      if (blockClose) return;
      event.preventDefault();
      onClose();
    };
    ownerDocument.addEventListener('keydown', onKeyDown);
    return () => ownerDocument.removeEventListener('keydown', onKeyDown);
  }, [blockClose, onClose]);

  // When the removal view changes, the control that had focus (for example
  // the Remove button) is gone. Move focus to the new view's heading.
  const removalView: RemovalView =
    removalRun !== null ? removalRun.phase : removal.error !== null ? 'review-error' : 'review';
  const previousRemovalView = useRef<RemovalView>(removalView);
  useEffect(() => {
    const target = removalViewFocusTarget(previousRemovalView.current, removalView);
    previousRemovalView.current = removalView;
    if (target === null || activeTab !== 'removal') return;
    dialogRef.current?.querySelector<HTMLElement>(`#${target}`)?.focus();
  }, [activeTab, removalView]);

  const resultKey = activeTab === 'upgrade' ? upgradeResult?.refreshId : (activeTab === 'vulnerabilities' || activeTab === 'overview') && remediation?.phase === 'result' ? remediation.plan.analysisId : undefined;
  const previousResultKey = useRef(resultKey);
  useEffect(() => {
    if (resultKey !== undefined && resultKey !== previousResultKey.current) {
      dialogRef.current?.querySelector<HTMLElement>(activeTab === 'upgrade' ? '#upgrade-result-heading' : '#transitive-result-heading')?.focus();
    } else if (resultKey === undefined && previousResultKey.current !== undefined) {
      dialogRef.current?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')?.focus();
    }
    previousResultKey.current = resultKey;
  }, [activeTab, resultKey]);

  const onOverlayClick = (event: ReactMouseEvent<HTMLDivElement>): void => {
    if (event.target === event.currentTarget && !blockClose) onClose();
  };

  // Entering Upgrade review starts its first analysis. Changing a target
  // inside that review still requires Analyze, and never applies a change.
  const autoReviewStarted = useRef(false);
  const canReviewUpgrade = workspaceRootOutsideFolder === undefined && packageManagerReadOnlyReason === undefined;
  const startingUpgradeReview = activeTab === 'upgrade' && !autoReviewStarted.current &&
    !upgrade.active && upgradeResult === null && upgrade.error === null &&
    canReviewUpgrade && !upgradeDisabled && row.upgradeTo !== null && upgrade.targetVersion !== null;
  useEffect(() => {
    if (activeTab !== 'upgrade') {
      autoReviewStarted.current = false;
      return;
    }
    if (upgrade.active) autoReviewStarted.current = true;
    if (!startingUpgradeReview || upgrade.targetState.phase === 'loading' || upgrade.targetVersion === null) return;
    autoReviewStarted.current = true;
    upgrade.onAnalyze(upgrade.targetVersion);
  }, [activeTab, startingUpgradeReview, upgrade]);

  const startUpgradeReview = (_packageName: string, target: string): void => {
    if (canReviewUpgrade) {
      autoReviewStarted.current = true;
      upgrade.onTargetChange(target);
      if (!upgrade.active || upgrade.targetVersion !== target) upgrade.onAnalyze(target);
    }
    onChangeTab('upgrade');
  };
  const startRemovalReview = (_packageName: string): void => {
    removal.onAnalyze();
    onChangeTab('removal');
  };
  const cancelUpgradeReview = (): void => {
    upgrade.onCancel();
    onChangeTab('overview');
  };
  const startTransitiveCheckFromVulnerabilities = (): void => {
    onAnalyzeRemediation(row.name);
  };

  const quarantineDerivedData = shouldQuarantineUpgradeDerivedData(upgradeEnrichment);
  let content: ReactNode;
  if ((activeTab === 'overview' || activeTab === 'vulnerabilities') && remediation?.phase === 'result') {
    content = <>
      <div className="change-result__dismiss"><button type="button" className="modal__close" aria-label="Dismiss fix result" onClick={onDismissRemediation}><IconX /></button></div>
      <TransitiveFixReview rootPackage={row.name} subject={row.name} dependencyPath={[row.name]}
      state={remediation} disabled={upgradeDisabled} onAnalyze={() => onAnalyzeRemediation(row.name)}
      onReview={analysisId => onReviewRemediation(row.name, analysisId)} onApply={onApplyRemediation}
      onCancel={onCancelRemediation} onRetry={onRetryRemediation} onOpenAdvisory={onOpenAdvisory} />
    </>;
  } else if (activeTab === 'overview' && upgradeEnrichment !== null) {
    content = (
      <DerivedDataQuarantinePanel
        row={row}
        enrichment={upgradeEnrichment}
        onRetryEnrichment={onRetryUpgradeEnrichment}
        label="Refreshing security and available-version information…"
      />
    );
  } else if (activeTab === 'overview') {
    content = (
      <OverviewPanel
        row={row}
        remediation={remediation}
        removalImpact={removalImpact}
        usage={usage}
        actionsDisabled={actionsDisabled}
        upgradeDisabled={upgradeDisabled}
        updateResolutionAvailable={quarantineDerivedData ? false : updateResolutionAvailable}
        advisoriesAvailable={quarantineDerivedData ? false : advisoriesAvailable}
        advisoriesOff={!quarantineDerivedData && advisoriesOff}
        onStartUpgradeReview={startUpgradeReview}
        onStartRemovalReview={startRemovalReview}
        onAnalyzeRemediation={onAnalyzeRemediation}
        onReviewRemediation={onReviewRemediation}
        onApplyRemediation={onApplyRemediation}
        onCancelRemediation={onCancelRemediation}
        onRetryRemediation={onRetryRemediation}
        onOpenAdvisory={onOpenAdvisory}
        onChangeTab={onChangeTab}
      />
    );
  } else if (activeTab === 'vulnerabilities' && upgradeEnrichment !== null) {
    content = (
      <DerivedDataQuarantinePanel
        enrichment={upgradeEnrichment}
        onRetryEnrichment={onRetryUpgradeEnrichment}
        label="Refreshing vulnerability data…"
      />
    );
  } else if (activeTab === 'vulnerabilities') {
    content = (
      <VulnerabilitiesPanel
        row={row}
        allRows={allRows}
        remediation={remediation}
        actionsDisabled={upgradeDisabled}
        advisoriesAvailable={quarantineDerivedData ? false : advisoriesAvailable}
        advisoriesOff={!quarantineDerivedData && advisoriesOff}
        onOpenAdvisory={onOpenAdvisory}
        onStartUpgradeReview={(target) => startUpgradeReview(row.name, target)}
        onAnalyzeRemediation={startTransitiveCheckFromVulnerabilities}
        onReviewRemediation={(analysisId) => onReviewRemediation(row.name, analysisId)}
        onApplyRemediation={onApplyRemediation}
        onCancelRemediation={onCancelRemediation}
        onRetryRemediation={onRetryRemediation}
      />
    );
  } else if (activeTab === 'usage') {
    content = (
      <UsageReferencesPanel
        row={row}
        hygieneFindings={hygieneFindings}
        usage={usage}
        onReanalyzeUsage={onReanalyzeUsage}
        onOpenUsageReference={onOpenUsageReference}
        onChangeTab={onChangeTab}
        now={now}
      />
    );
  } else if (activeTab === 'upgrade' && upgradeResult !== null) {
    content = (
      <UpgradeChangeResult
        result={upgradeResult}
        enrichment={upgradeEnrichment}
      />
    );
  } else if (activeTab === 'upgrade') {
    content = (
      <UpgradeReviewPanel
        row={row}
        active={upgrade.active || startingUpgradeReview}
        targetVersion={upgrade.targetVersion}
        targetState={upgrade.targetState}
        analysis={upgrade.analysis}
        sections={upgrade.sections}
        hardStale={upgrade.hardStale}
        now={now}
        busy={upgrade.busy}
        error={upgrade.error}
        confirmRefreshing={upgrade.confirmRefreshing ?? false}
        disabled={upgradeDisabled}
        usage={usage}
        advisoriesAvailable={quarantineDerivedData ? false : advisoriesAvailable}
        advisoriesOff={!quarantineDerivedData && advisoriesOff}
        onAnalyzeUpgrade={upgrade.onAnalyze}
        onTargetChange={upgrade.onTargetChange}
        onConfirm={upgrade.onConfirm}
        onUseSmartPlan={upgrade.onUseSmartPlan}
        onCancel={cancelUpgradeReview}
        onConfigureVerification={upgrade.onConfigureVerification}
        onRefresh={upgrade.onRefresh}
        onRetryTargets={upgrade.onRetryTargets}
        onRefreshDashboard={upgrade.onRefreshDashboard}
        refreshDisabled={upgrade.refreshDisabled ?? upgradeDisabled}
        updateResolutionAvailable={quarantineDerivedData ? false : updateResolutionAvailable}
        workspaceRootOutsideFolder={workspaceRootOutsideFolder}
        packageManagerReadOnlyReason={packageManagerReadOnlyReason}
        onChangeTab={onChangeTab}
        onOpenAdvisory={onOpenAdvisory}
        onOpenUsageReference={onOpenUsageReference}
      />
    );
  } else if (removalRun?.phase === 'running') {
    content = <RemovalRunningPanel row={row} progress={removalRun.progress} />;
  } else if (removalRun?.phase === 'result') {
    content = <RemovalResultPanel row={row} result={removalRun.result} />;
  } else if (removalRun?.phase === 'error') {
    content = <RemovalErrorPanel row={row} error={removalRun.error} {...(removalRun.details === undefined ? {} : { details: removalRun.details })} />;
  } else {
    content = (
      <RemovalReviewPanel
        row={row}
        active={removal.active}
        analysis={removal.analysis}
        busy={removal.busy}
        error={removal.error}
        removalImpact={removalImpact}
        usage={usage}
        advisoriesAvailable={quarantineDerivedData ? false : advisoriesAvailable}
        advisoriesOff={!quarantineDerivedData && advisoriesOff}
        now={now}
        onAnalyzeRemoval={removal.onAnalyze}
        onConfirm={removal.onConfirm}
        onViewReferences={() => onChangeTab('usage')}
        onConfigureVerification={removal.onConfigureVerification}
      />
    );
  }

  const showResultFooter = (activeTab === 'upgrade' && upgradeResult !== null) ||
    (activeTab === 'removal' && removalRun !== null && removalRun.phase !== 'running') ||
    ((activeTab === 'overview' || activeTab === 'vulnerabilities') && remediation?.phase === 'result');
  // Preserve the original footer's note visibility after moving notes into the body.
  const showFooterNote = !showResultFooter &&
    !(activeTab === 'upgrade' && upgrade.analysis !== null) &&
    !(activeTab === 'removal' && removal.analysis !== null && removalRun === null);
  // Match the idle review with a target, including the shell's automatic start.
  const showUpgradeIdleNote = activeTab === 'upgrade' && upgradeResult === null &&
    !upgrade.active && !startingUpgradeReview && !upgrade.busy &&
    upgrade.analysis === null && upgrade.error === null &&
    canReviewUpgrade && row.upgradeTo !== null && upgrade.targetVersion !== null;
  const upgradeOwnsNavigation = activeTab === 'upgrade' && upgradeResult === null &&
    canReviewUpgrade && (upgrade.active || startingUpgradeReview) && upgrade.targetVersion !== null;

  const worstSeverity = row.worstSeverity;
  const usageChecking = usage === undefined || usage.phase === 'analyzing';

  return (
    <DialogFooterScope>
    <div className="modal-overlay modal-overlay--manage" onClick={onOverlayClick}>
      <div
        className="modal manage-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="manage-dependency-title"
        tabIndex={-1}
        ref={dialogRef}
      >
        <div className="manage-modal__scroll">
          {requestNotice}
          <header className="modal__header">
            <div className="modal__header-text">
              <span className="manage-modal__header-icon" aria-hidden="true">
                <IconSliders />
              </span>
              <div className="manage-modal__header-copy">
                <h2 className="modal__title" id="manage-dependency-title">
                  Manage dependency
                </h2>
                <p className="modal__subtitle">Choose an action or review package details.</p>
                <div className="manage-modal__identity">
                  <PackageIcon name={row.name} />
                  <span className="manage-modal__identity-name">{row.name}</span>
                  <span><CurrentVersionCell row={row} /></span>
                  <StatusBadge label={CLASSIFICATION_LABEL[classificationOf(row)]} tone="accent" />
                </div>
                {row.description !== undefined ? (
                  <p className="manage-modal__identity-description">{row.description}</p>
                ) : null}
              </div>
            </div>
            <div className="manage-modal__header-actions">
              {closeLabel === 'Close' ? null : (
                <DirectionalButton
                  direction="back"
                  className="button button--small button--secondary"
                  onClick={onClose}
                  disabled={blockClose}
                  data-smart-cleanup-return
                >
                  {closeLabel}
                </DirectionalButton>
              )}
              <button type="button" className="modal__close" onClick={onClose} ref={closeButtonRef} aria-label="Close dialog" disabled={blockClose}>
                <IconX />
              </button>
            </div>
          </header>

          <nav className="manage-tabs" role="tablist" aria-label="Manage dependency sections" aria-orientation="horizontal">
            <TabButton id="overview" label="Overview" icon={<IconInfo />} active={activeTab === 'overview'} onSelect={onChangeTab} />
            <TabButton
              id="vulnerabilities"
              label="Vulnerabilities"
              icon={<IconShield />}
              active={activeTab === 'vulnerabilities'}
              dotTone={shouldShowUpgradeVulnerabilitySeverity(upgradeEnrichment) ? worstSeverity ?? undefined : undefined}
              onSelect={onChangeTab}
            />
            <TabButton
              id="usage"
              label="Usage & references"
              icon={<IconFolder />}
              active={activeTab === 'usage'}
              dotTone={usageChecking ? 'active' : undefined}
              onSelect={onChangeTab}
            />
            <TabButton
              id="upgrade"
              label="Upgrade review"
              icon={<IconTrendUp />}
              active={activeTab === 'upgrade'}
              dotTone={upgrade.active ? 'active' : undefined}
              onSelect={onChangeTab}
            />
            <TabButton
              id="removal"
              label="Removal review"
              icon={<IconTrash />}
              active={activeTab === 'removal'}
              dotTone={removal.error !== null ? 'critical' : removal.active || removalRun?.phase === 'running' ? 'active' : undefined}
              onSelect={onChangeTab}
            />
          </nav>

          <div
            className="manage-modal__body"
            id="manage-panel"
            role="tabpanel"
            aria-labelledby={`manage-tab-${activeTab}`}
          >
            <div className="manage-modal__content">
              <DependencyChangeStatus />
              {content}
            </div>
            {showUpgradeIdleNote || (showFooterNote && footerNote !== null) ? (
              <div className="manage-modal__footer-notes">
                {showUpgradeIdleNote ? (
                  <p className="manage-modal__footer-note">
                    <IconInfo className="manage-modal__footer-note-icon" aria-hidden="true" />
                    Checks registry and security information and may run npm or pnpm in a temporary folder. Your project files are unchanged.
                  </p>
                ) : null}
                {showFooterNote && footerNote !== null ? (
                  <p className="manage-modal__footer-note">
                    <IconShield className="manage-modal__footer-note-icon" aria-hidden="true" />
                    {footerNote}
                  </p>
                ) : null}
              </div>
            ) : null}
          </div>

        </div>

        <DialogFooter
          secondary={!showResultFooter && !upgradeOwnsNavigation ? <>
            {closeLabel === 'Close' ? (
              <button type="button" className="button button--secondary" onClick={onClose} disabled={blockClose}>
                Close
              </button>
            ) : (
              <DirectionalButton
                direction="back"
                className="button button--secondary"
                onClick={onClose}
                disabled={blockClose}
              >
                {closeLabel}
              </DirectionalButton>
            )}
          </> : null}
          primary={showResultFooter ? (
            closeLabel === 'Close' ? <button type="button" className="button button--primary" onClick={onClose} disabled={blockClose}>Close</button> : (
              <DirectionalButton direction="back" className="button button--primary" onClick={onClose} disabled={blockClose}>{closeLabel}</DirectionalButton>
            )
          ) : null}
        />
      </div>
    </div>
    </DialogFooterScope>
  );
}
