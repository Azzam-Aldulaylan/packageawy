import { ChangeResultContext } from './components/ChangeResult.js';
import { ChangeResultModal, RemovalChangeResultModal, DisplayUnavailableReview } from './components/ChangeResultModal.js';
import { useCallback, useContext, useEffect, useMemo, useReducer, useRef, useState } from 'react';
import type { ReactElement } from 'react';
import { createSnapshotRenderTracker } from './snapshotRender.js';

import type { PackageRow } from '../../src/core/types.js';
import type { DependencyFinding } from '../../src/core/hygiene/types.js';
import type { DependencyTypeFilter as DependencyTypeFilterValue } from '../../src/host/dependencyTypeFilter.js';
import { dependencyTypeFilterCounts, dependencyTypeFilterPredicate } from '../../src/host/dependencyTypeFilter.js';
import { dependencyCountLabel } from '../../src/host/dependencySummary.js';
import { criteriaFromDashboardFilters } from '../../src/host/dependencyCriteria.js';
import { filterEmptyStateTitle } from '../../src/host/emptyStateCopy.js';
import type { HygieneFilterId } from '../../src/host/hygieneFilter.js';
import { hygieneFilterCounts, hygieneFilterPredicate } from '../../src/host/hygieneFilter.js';
import { manageRemovalReadyPackage } from '../../src/host/manageRemovalFlow.js';
import { dashboardReadOnlyReason, partialResultsText } from '../../src/host/partialResultsCopy.js';
import { ADVISORY_CHECK_OFF_TEXT } from '../../src/host/severityDisplay.js';
import { rowHasKev, type KevMatches, type KevPresentation } from '../../src/host/kevPresentation.js';
import { KevContext } from './components/KnownExploited.js';
import { signInHostsByPackage, updatesSettled } from '../../src/host/registrySignIn.js';
import type { PageSize } from '../../src/host/pagination.js';
import { DEFAULT_PAGE_SIZE, paginate } from '../../src/host/pagination.js';
import type { SummaryFilterId } from '../../src/host/summaryMetrics.js';
import { summaryFilterPredicate, summaryMetrics } from '../../src/host/summaryMetrics.js';
import { dependencyRowMatchesSearch } from '../../src/host/vulnerabilityUiState.js';
import type { SortColumn, TableSortState } from '../../src/host/tableSort.js';
import { nextColumnSortState, sortRows } from '../../src/host/tableSort.js';
import {
  applyUpgradeResultLocalFacts,
  completedManageReviewCanCoexist,
  targetChangeInvalidatesManageAnalysis,
  upgradeAnalysisMessageMatchesRequest,
  upgradeAnalysisRequestIsAllowed,
  upgradeErrorClearsActiveState,
  upgradeErrorIsUserVisible,
} from '../../src/host/upgradeUiState.js';
import {
  advisoryNavigationRequest,
  applyUpgradeEnrichmentTerminal,
  beginUpgradeEnrichment,
  completedDashboardSnapshotAbandonsUpgradeEnrichment,
  retryUpgradeEnrichment,
  shouldQuarantineUpgradeDerivedData,
  upgradeReviewDashboardEffect,
} from '../../src/host/upgradeReviewUiState.js';
import type { UpgradeEnrichmentUiState } from '../../src/host/upgradeReviewUiState.js';
import type {
  DashboardData,
  DependencyTaskState,
  HostToWebviewMessage,
  RemoveAnalysisPresentation,
  RemoveProgressPhase,
  RecoveryEntry,
  RecoveryPresentation,
  ScanProgressStage,
  SmartCleanupExecutionCapability,
  UpgradeAnalysisPresentation,
  UpgradeResultPresentation,
  UndoBackupEntry,
} from '../../src/host/webviewProtocol.js';
import { readHostMessage, unhandledHostMessage, UNHANDLED_HOST_MESSAGE_TEXT } from './hostMessage.js';
import { sameUpdateAdvisoryContext } from '../../src/host/updateAdvisoryState.js';
import { UpdateAdvisoryContext } from './components/UpdateVersionWarning.js';
import type { UpgradeAnalysisSections } from '../../src/host/upgradeAnalysisSections.js';
import { applyPartialSection, markPhaseLoading, WAITING_UPGRADE_ANALYSIS_SECTIONS } from '../../src/host/upgradeAnalysisSections.js';
import { DependencyChangeContext, DependencyChangeStatus } from './components/DependencyChangeStatus.js';
import { dependencyChangesBlocked, isUnknownChangeMessage } from '../../src/host/dependencyChangePresentation.js';
import { keptChangeLabel, recoveryActionLabel, undoLabel, RECOVERY_MESSAGES } from '../../src/host/recoveryCopy.js';
import { UndoBackupContext, UndoChangeFeedback } from './components/UndoChangeButton.js';
import { RecoveryScreen } from './components/RecoveryScreen.js';
import { DashboardToolbar } from './components/DashboardToolbar.js';
import { DependencyEmptyState } from './components/DependencyEmptyState.js';
import { DependencyLoadingState } from './components/DependencyLoadingState.js';
import { DependencySearch } from './components/DependencySearch.js';
import { DependencyTypeFilter } from './components/DependencyTypeFilter.js';
import { HygieneFilter } from './components/HygieneFilter.js';
import { ManageDependenciesModal } from './components/ManageDependenciesModal.js';
import type { BulkUpgradeCandidate } from './components/ManageDependenciesModal.js';
import { ManageDependencyModal } from './components/ManageDependencyModal.js';
import type { ManageTabId } from './components/ManageDependencyModal.js';
import { Pagination } from './components/Pagination.js';
import { PackageTable } from './components/PackageTable.js';
import { RegistrySignInBanners } from './components/RegistrySignInBanners.js';
import { RemoveAnalysisModal } from './components/RemoveAnalysisModal.js';
import { SummaryCards } from './components/SummaryCards.js';
import { SmartCleanupWorkspace } from './components/SmartCleanupWorkspace.js';
import { StatusBanner } from './components/StatusBanner.js';
import { UpgradeAnalysisModal } from './components/UpgradeAnalysisModal.js';
import {
  confirmVerificationFields,
  EMPTY_VERIFICATION_OPT_IN,
  VerificationOptInContext,
} from './components/VerificationSuggestions.js';
import type { VerificationOptInSelection, VerificationOptInStore } from './components/VerificationSuggestions.js';
import type { UpgradeTargetLoadState } from './components/UpgradeTargetSelector.js';
import type { UsageRequestState } from './components/UsageReferencesPanel.js';
import { IconBrand, IconBroom, IconHistory, IconListChecks, IconRefresh, IconSliders } from './icons.js';
import type { RemovalImpactState } from './removalImpactState.js';
import { remediationPlanFromState, remediationUnavailable } from './transitiveRemediationState.js';
import type { TransitiveFixUiState } from './transitiveRemediationState.js';
import {
  beginManageRemoval,
  dashboardProjectKey,
  dialogsAfterOpenRequest,
  manageDialogRow,
  manageRemovalAfterError,
  manageRemovalAfterProgress,
  manageRemovalAfterResult,
  manageRemovalAfterSnapshot,
  manageRemovalHeldPackage,
  manageRowAfterSnapshot,
} from './manageDialogState.js';
import type { ManageRemovalHold } from './manageDialogState.js';
import { buildSmartCleanupPlan } from './smartCleanupPlanAdapter.js';
import {
  createSmartCleanupState,
  smartCleanupReducer,
} from './smartCleanupState.js';
import type { SmartCleanupResult } from './smartCleanupState.js';
import { READ_UNAVAILABLE } from './pendingRequests.js';
import type { PendingRead } from './pendingRequests.js';
import { ReadRequestNotice } from './components/ReadRequestNotice.js';
import { vscode, requestIdentity, pendingRequests, watchReadRequests } from './vscodeApi.js';
import { unavailableChange, applyStatusAnswer, type ChangeDisplayState } from './changeDisplayState.js';
import { isOperationRequest, UPGRADE_CONFIRM_REFRESHING } from '../../src/host/webviewProtocol.js';
import { failedRequestSettlement } from '../../src/host/failedRequestSettlement.js';

function formatTime(iso: string): string {
  const parsed = new Date(iso);
  return Number.isNaN(parsed.getTime()) ? iso : parsed.toLocaleTimeString();
}

/** The project's own choice, so it never counts as missing data. */
function advisoryFactsSettled(data: DashboardData): boolean {
  return data.availability.advisories === 'complete' || data.availability.advisories === 'off';
}

function requestConfigureAdvisoryCheck(): void {
  vscode.postMessage({ type: 'configure-advisory-check' });
}

function requestShowLog(): void {
  vscode.postMessage({ type: 'show-log' });
}

function smartCleanupProjectKey(data: DashboardData): string {
  return dashboardProjectKey(data.project);
}

interface SmartCleanupExecutionSnapshot {
  before: DashboardData;
  actionIds: readonly string[];
  packages: readonly string[];
  analysisId: string | null;
  confirmed: boolean;
  /** Smart Cleanup analysis request, used to cancel the combined review. */
  requestId: string;
  removalRequestId: string;
}

const CLEANUP_STEP_LABELS: Record<RemoveProgressPhase, string> = {
  installing: 'Installing dependencies',
  verifying: 'Verifying the project',
  refreshing: 'Refreshing dependency data',
};

type UpgradeOrigin = 'dashboard' | 'manage-dependency';

interface UpgradeRequestOwner {
  origin: UpgradeOrigin;
  packageName: string;
  dismissed: boolean;
}

interface UpgradeErrorState {
  origin: UpgradeOrigin | null;
  package: string;
  code: string;
  message: string;
}

export function App(): ReactElement {
  const [message, setMessage] = useState<HostToWebviewMessage | undefined>(undefined);
  const [kev, setKev] = useState<KevPresentation | null | undefined>();
  // Once the dashboard has been used, keep the displayed order until the next snapshot or sort.
  const [kevOrdering, setKevOrdering] = useState<{ order: KevMatches | undefined; lateAttention: readonly string[] }>({
    order: undefined, lateAttention: [],
  });
  const dashboardUsed = useRef(false);
  useEffect(() => {
    const events = ['pointerdown', 'click', 'keydown', 'scroll'] as const;
    const markUsed = () => { dashboardUsed.current = true; };
    for (const event of events) window.addEventListener(event, markUsed, { capture: true, passive: true });
    return () => {
      for (const event of events) window.removeEventListener(event, markUsed, { capture: true });
    };
  }, []);
  const [observationCheckedAt, setObservationCheckedAt] = useState<string | undefined>();
  const [observationPending, setObservationPending] = useState(false);
  const [unavailableReads, setUnavailableReads] = useState<PendingRead[]>([]);
  const [recovery, setRecovery] = useState<RecoveryPresentation | null>(null);
  const recoveryDiscoveryRequest = useRef<string | null>(null);
  const [recoveryDiscoveryUnavailable, setRecoveryDiscoveryUnavailable] = useState<{ id: string; message: string } | null>(null);
  const recoveryVersionRef = useRef(0);
  const unavailableRecoveryVersionRef = useRef(0);
  const [recoveryEntries, setRecoveryEntries] = useState<RecoveryEntry[]>([]);
  const [cleanupBackups, setCleanupBackups] = useState<UndoBackupEntry[]>([]);
  const [recoveryOpen, setRecoveryOpen] = useState(false);
  const [recoveryNotice, setRecoveryNotice] = useState('');
  const recoveryVisible = recoveryOpen && recovery !== null && recovery.state !== 'none';
  const wasRecoveryVisible = useRef(false);
  const undoFocus = useRef<{ id: string; location: string } | null>(null);
  const [openingUndo, setOpeningUndo] = useState<string | null>(null);
  const [undoError, setUndoError] = useState<{ id: string; message: string } | null>(null);
  const openingUndoRef = useRef<string | null>(null);
  const dismissUndoOpening = useCallback(() => {
    pendingRequests.retireWhere(read => read.context.family === 'undo');
    recoveryDiscoveryRequest.current = null;
    openingUndoRef.current = null;
    setOpeningUndo(null);
    setUnavailableReads(previous => previous.filter(read => read.context.family !== 'undo'));
  }, []);
  const dashboardHeading = useRef<HTMLHeadingElement | null>(null);
  useEffect(() => {
    const returning = wasRecoveryVisible.current && !recoveryVisible;
    wasRecoveryVisible.current = recoveryVisible;
    if (!returning || undoFocus.current === null) return;
    // Recovery replaces the whole dashboard. Wait for its controls and any
    // result dialog to remount before restoring focus to the current node.
    const focus = undoFocus.current;
    undoFocus.current = null;
    const frame = requestAnimationFrame(() => {
      const buttons = [...(document.querySelectorAll?.<HTMLButtonElement>('[data-undo-id]') ?? [])];
      const matching = buttons.filter(button => button.dataset.undoId === focus.id && !button.disabled);
      const opener = matching.find(button => button.dataset.undoLocation === focus.location) ?? matching[0];
      const heading = document.querySelector?.<HTMLElement>('[role="dialog"] h1, [role="dialog"] h2, [role="dialog"] h3') ?? dashboardHeading.current;
      if (opener !== undefined) opener.focus();
      else if (heading !== null) { heading.tabIndex = -1; heading.focus(); }
    });
    return () => cancelAnimationFrame(frame);
  }, [recoveryVisible]);
  const [dependencyTask, setDependencyTask] = useState<DependencyTaskState>('idle');
  const [protocolMismatch, setProtocolMismatch] = useState(false);
  const protocolMismatchRef = useRef(false);
  const [displayIssue, setDisplayIssueState] = useState<ChangeDisplayState | null>(null);
  const displayIssueRef = useRef<ChangeDisplayState | null>(null);
  const setDisplayIssue = useCallback((state: ChangeDisplayState | null) => {
    displayIssueRef.current = state;
    setDisplayIssueState(state);
  }, []);
  const closeUnavailableReview = useCallback(() => {
    const current = displayIssueRef.current;
    if (current === null) return;
    requestIdentity.dismiss(current.request.id);
    setDisplayIssue(current.blocked ? { ...current, open: false } : null);
  }, [setDisplayIssue]);
  const checkUnavailableStatus = useCallback(() => {
    const current = displayIssueRef.current;
    if (current === null || current.query.phase === 'checking') return;
    const request = requestIdentity.next();
    setDisplayIssue({ ...current, query: { phase: 'checking', id: request.id } });
    vscode.postMessage({ type: 'query-operation-status', operationId: current.request.id, operationKind: 'change', request });
  }, [setDisplayIssue]);
  const displayBlocked = displayIssue?.blocked === true;
  const recoveryBlocked = dependencyChangesBlocked(recovery) || protocolMismatch || displayBlocked;
  // Per-analysis choices among host-suggested verification scripts. Keyed by
  // host-issued analysis id, so a new review always starts unchecked.
  const [verificationOptIns, setVerificationOptIns] = useState<ReadonlyMap<string, VerificationOptInSelection>>(
    () => new Map()
  );
  const verificationOptInsRef = useRef(verificationOptIns);
  verificationOptInsRef.current = verificationOptIns;
  const verificationOptInStore = useMemo<VerificationOptInStore>(() => ({
    selectionFor: (analysisId) => verificationOptIns.get(analysisId) ?? EMPTY_VERIFICATION_OPT_IN,
    update: (analysisId, selection) => {
      setVerificationOptIns((previous) =>
        previous.get(analysisId)?.locked === true ? previous : new Map(previous).set(analysisId, selection)
      );
    },
  }), [verificationOptIns]);
  // Called as a confirm message is sent. The host reads the choice only
  // once, so the checkboxes lock to match what will actually run.
  const optInFor = useCallback((analysisId: string): VerificationOptInSelection => {
    const selection = verificationOptInsRef.current.get(analysisId) ?? EMPTY_VERIFICATION_OPT_IN;
    setVerificationOptIns((previous) => new Map(previous).set(analysisId, { ...selection, locked: true }));
    return selection;
  }, []);
  const [scanProgress, setScanProgress] = useState<{
    stage: ScanProgressStage;
    completed?: number;
    total?: number;
  } | undefined>(undefined);
  const initialRenderStartedAt = useRef<number | null>(null);
  const initialRenderMeasured = useRef(false);
  const [trackSnapshotRender] = useState(() => createSnapshotRenderTracker(
    // Recovery discovery waits for this paint acknowledgment in every host.
    true,
    (message) => vscode.postMessage(message)
  ));
  // The anchor package for the upgrade flow this webview most recently
  // requested, or null. A coordinated request may contain more changes, but
  // the host still owns one project-wide transaction/lock and identifies the
  // flow by its first, host-validated change.
  const [activeUpgrade, setActiveUpgrade] = useState<string | null>(null);
  // The anchor target plus the selected set let the modal show honest loading
  // copy before the host's `upgrade-analysis` reply carries the real analysis.
  const [activeTarget, setActiveTarget] = useState<string | null>(null);
  const [activeUpgradeChanges, setActiveUpgradeChanges] = useState<readonly BulkUpgradeCandidate[]>([]);
  const [publisherLtsByPackage, setPublisherLtsByPackage] = useState<ReadonlyMap<string, string>>(() => new Map());
  const [upgradeError, setUpgradeError] = useState<UpgradeErrorState | null>(null);
  // Set once by the host after an internal error. Kept until the panel closes:
  // later snapshots never clear it, and the host refuses new changes meanwhile.
  const [runtimeErrorText, setRuntimeErrorText] = useState<string | null>(null);
  // The host stops refreshing after an internal error. Stale rows stay stale,
  // only the refreshing indicator ends. The next snapshot resets it.
  const [refreshStopped, setRefreshStopped] = useState(false);
  // The host-owned analysis for `activeUpgrade`, once it arrives, never
  // constructed or edited here, only ever stored as received and echoed
  // back by its `analysisId` on confirm/cancel/use-smart-plan.
  const [analysis, setAnalysis] = useState<UpgradeAnalysisPresentation | null>(null);
  // Per-section progressive state for the active analysis attempt. See
  // src/host/upgradeAnalysisSections.ts. Reset to WAITING_UPGRADE_ANALYSIS_SECTIONS
  // every time a fresh `upgrade`/`bulk-upgrade` request is issued. Superseded
  // (not read) once `analysis` itself is non-null.
  const [analysisSections, setAnalysisSections] = useState<UpgradeAnalysisSections>(WAITING_UPGRADE_ANALYSIS_SECTIONS);
  // Non-null exactly when the host has flagged the currently-displayed
  // `analysis` as structurally stale (its `analysisId` matches). See
  // `upgrade-analysis-stale` in webviewProtocol.ts. A pure UX hint; Confirm/
  // Use-smart-plan still always re-validate host-side regardless.
  const [hardStaleAnalysisId, setHardStaleAnalysisId] = useState<string | null>(null);
  // True from the moment Confirm/Use coordinated upgrade is clicked until a
  // terminal message (upgrade-error, or any fresh dashboard snapshot
  // following success) arrives: disables the modal's buttons so a
  // second click can't fire a second confirm-upgrade for the same analysis.
  const [confirmBusy, setConfirmBusy] = useState(false);
  // Mirrors `activeUpgrade` for the message handler below, which is
  // registered once (empty dependency array) and would otherwise only ever
  // see the `null` it closed over on the first render.
  const activeUpgradeRef = useRef<string | null>(null);
  useEffect(() => {
    activeUpgradeRef.current = activeUpgrade;
  }, [activeUpgrade]);
  // Mirrors `analysis?.analysisId` for the message handler below, same
  // reason as activeUpgradeRef: lets the (registered-once) `upgrade-
  // analysis-stale` handler ignore a hint about an analysis this webview
  // isn't even displaying anymore.
  const analysisIdRef = useRef<string | null>(null);
  useEffect(() => {
    analysisIdRef.current = analysis?.analysisId ?? null;
  }, [analysis]);
  // A monotonic, client-minted correlation id for the current analysis
  // attempt. See webviewProtocol.ts's doc on `requestId`. Distinguishes
  // two sequential analyses for the same package (e.g. Cancel then
  // Analyze again) the way `activeUpgradeRef`'s package-name-only guard
  // alone cannot. Every `upgrade-analyzing`/`upgrade-analysis-partial`/
  // `upgrade-analysis` message not matching `activeRequestIdRef.current` is
  // dropped as stale/superseded. A plain incrementing counter, not
  // `crypto.randomUUID()`: this is a pure local-session correlation nonce
  // with no security requirement for unguessability.
  const nextRequestIdRef = useRef(0);
  const activeRequestIdRef = useRef<string | null>(null);
  // Keep ownership after cancellation so late failures cannot move to another surface.
  const upgradeRequestOwnersRef = useRef(new Map<string, UpgradeRequestOwner>());
  const upgradeAnalysisOwnersRef = useRef(new Map<string, UpgradeRequestOwner>());

  // Same anchor/lock discipline as the upgrade state above, for a
  // coordinated removal: the two share one host-side panel-wide lock, so
  // Completed Manage reviews may coexist. Each active field still tracks only
  // one package for its review type.
  const [activeRemove, setActiveRemove] = useState<string | null>(null);
  const [activeRemoveChanges, setActiveRemoveChanges] = useState<readonly string[]>([]);
  // "Why matched" tags from the criteria picker's selection at the
  // moment Remove was clicked: display-only, computed client-side, never
  // sent to or trusted from the host.
  const [removeMatchTags, setRemoveMatchTags] = useState<ReadonlyMap<string, readonly string[]>>(() => new Map());
  const [removeAnalysis, setRemoveAnalysis] = useState<RemoveAnalysisPresentation | null>(null);
  const [removeBusy, setRemoveBusy] = useState(false);
  const [removeError, setRemoveError] = useState<Omit<UpgradeErrorState, 'origin'> | null>(null);
  // Set only when this removal review was opened from the Manage dependency
  // modal (requestRemoveFromManage): lets the review show "← Back" instead
  // of "Cancel" and return to Manage rather than the dashboard. Starting a
  // removal from Manage never clears `manageRow`, so "closing" this review
  // is enough to reveal Manage again with its state intact.
  const [removeOrigin, setRemoveOrigin] = useState<'dashboard' | 'manage-dependency' | 'smart-cleanup' | null>(null);
  const removeOriginRef = useRef<'dashboard' | 'manage-dependency' | 'smart-cleanup' | null>(null);
  const activeRemoveRef = useRef<string | null>(null);
  const activeRemovalRequestRef = useRef<string | null>(null);
  const setRemovalRequest = useCallback((id: string | null) => {
    const previous = activeRemovalRequestRef.current;
    if (previous !== null && previous !== id) requestIdentity.dismiss(previous);
    activeRemovalRequestRef.current = id;
  }, []);
  useEffect(() => {
    activeRemoveRef.current = activeRemove;
  }, [activeRemove]);
  useEffect(() => {
    removeOriginRef.current = removeOrigin;
  }, [removeOrigin]);

  // UI-only, entirely derived from data already on screen. See
  // src/host/{summaryMetrics,dependencyTypeFilter,tableSort,pagination}.ts.
  // None of this ever triggers a re-scan or a postMessage. All of it simply
  // narrows/reorders/slices `data.rows` for PackageTable. Lifted up here
  // (rather than living inside <Dashboard>) so it survives an intermediate
  // loading/fatal-error blip that unmounts <Dashboard>: the whole point of
  // "persist while the panel session is open" is that these do not depend
  // on `message` still carrying data.
  const [search, setSearch] = useState('');
  const [selectedFilter, setSelectedFilter] = useState<SummaryFilterId>('all');
  const [dependencyType, setDependencyType] = useState<DependencyTypeFilterValue>('all');
  const [hygieneFilter, setHygieneFilter] = useState<HygieneFilterId>('all');
  // The dashboard opens sorted by vulnerability severity, worst first: the
  // one piece of information most worth seeing before any interaction, even
  // matching the default "all" card's implied order (see
  // cardDefaultComparator). A real column sort state, not `null`, so the
  // Vulnerabilities header shows its descending indicator immediately on
  // first render rather than only after a manual click. Selecting a summary
  // card still resets to that card's default (handleSelectFilter below):
  // this initial value only governs the very first render.
  const [sortState, setSortState] = useState<TableSortState>({ column: 'vulnerabilities', direction: 'desc' });
  const [pageSize, setPageSize] = useState<PageSize>(DEFAULT_PAGE_SIZE);
  const [page, setPage] = useState(1);

  // This webview session's record of which packages it has asked the
  // host to run "Analyze remediation" for, and what came back, never a
  // fact about the dependency itself (PackageRow carries none of this), so
  // it is cleared, like every other optimistic upgrade-adjacent state below,
  // the moment a fresh scan supersedes it.
  const [remediationByPackage, setRemediationByPackage] = useState<ReadonlyMap<string, TransitiveFixUiState>>(
    () => new Map()
  );
  const [remediationError, setRemediationError] = useState<{ package: string; message: string } | null>(null);
  const [bulkActionsOpen, setBulkActionsOpen] = useState(false);

  // The row this webview session currently has "Manage dependency" open
  // for, and its on-demand usage-analysis state per package, never a
  // fact from the host's scan. Starting a removal or upgrade review
  // from Manage deliberately leaves this set (rather than clearing it) so
  // the workspace stays open the whole time. See requestRemoveFromManage
  // and the Manage dependency render block below.
  const [manageRow, setManageRow] = useState<string | null>(null);
  // Read by the message handler, which is registered once. Updated wherever
  // `manageRow` changes so a snapshot never sees an older value.
  const manageRowRef = useRef<string | null>(null);
  // Which of Manage's five sections is showing: reset to 'overview'
  // whenever a fresh Manage session opens (openManage) or the underlying
  // scan is superseded. Lifted up here (rather than local to
  // ManageDependencyModal) because Overview's action cards need to
  // switch it from outside the tab they're rendered in.
  const [manageTab, setManageTab] = useState<ManageTabId>('overview');
  // A removal confirmed from Manage, held until the dialog closes so the
  // dialog can show progress and the result after the package leaves the
  // dashboard. See manageDialogState.ts.
  const [manageRemoval, setManageRemovalState] = useState<ManageRemovalHold<PackageRow> | null>(null);
  const manageRemovalRef = useRef<ManageRemovalHold<PackageRow> | null>(null);
  const setManageRemoval = useCallback((next: ManageRemovalHold<PackageRow> | null) => {
    manageRemovalRef.current = next;
    setManageRemovalState(next);
  }, []);
  const [upgradeTargetState, setUpgradeTargetState] = useState<UpgradeTargetLoadState>({ phase: 'idle' });
  const [selectedManageTarget, setSelectedManageTarget] = useState<string | null>(null);
  const targetScopeRef = useRef<string | null>(null);
  const nextTargetRequestIdRef = useRef(0);
  const activeTargetRequestIdRef = useRef<string | null>(null);
  // The load the host may still be working on. Cleared once its answer
  // arrives, so a cancel is only sent for a request that can still be stopped.
  const pendingTargetRequestIdRef = useRef<string | null>(null);
  const [targetReloadCount, setTargetReloadCount] = useState(0);
  // Which surface started the currently-active upgrade: 'manage-dependency'
  // (Manage's Upgrade review tab, reviewed inline, never a second dialog) or
  // 'dashboard' (the bulk "Manage dependencies" flow, which still opens the
  // standalone UpgradeAnalysisModal). Same split removeOrigin already uses
  // for removal below.
  const [upgradeOrigin, setUpgradeOrigin] = useState<'dashboard' | 'manage-dependency' | null>(null);
  const pendingStandaloneRemoval = useRef<string | null>(null);
  const [standaloneRemoval, setStandaloneRemoval] = useState<import('./components/ChangeResultModal.js').RemovalChangeResultOutcome | null>(null);
  const [checkTerminals, setCheckTerminals] = useState<ReadonlyMap<string, boolean>>(new Map());
  const [upgradeResult, setUpgradeResult] = useState<UpgradeResultPresentation | null>(null);
  const upgradeResultRef = useRef<UpgradeResultPresentation | null>(null);
  const upgradeResultProjectKeyRef = useRef<string | null>(null);
  const upgradeResultRowRef = useRef<PackageRow | undefined>(undefined);
  const [upgradeEnrichment, setUpgradeEnrichment] = useState<UpgradeEnrichmentUiState | null>(null);
  const upgradeEnrichmentRef = useRef<UpgradeEnrichmentUiState | null>(null);
  const pendingEnrichmentDashboardMessageRef = useRef<HostToWebviewMessage | null>(null);
  const clearUpgradeResult = useCallback(() => {
    upgradeResultRef.current = null;
    upgradeResultProjectKeyRef.current = null;
    upgradeResultRowRef.current = undefined;
    setUpgradeResult(null);
    upgradeEnrichmentRef.current = null;
    setUpgradeEnrichment(null);
    pendingEnrichmentDashboardMessageRef.current = null;
  }, []);
  const [usageByPackage, setUsageByPackage] = useState<ReadonlyMap<string, UsageRequestState>>(() => new Map());
  const usageSessionPrefix = useRef(`${Date.now()}-${Math.random()}`);
  const usageSessionSequence = useRef(0);
  const usageAttemptSequence = useRef(0);
  const usageDialogSession = useRef<string | null>(null);
  const usageAttempts = useRef(new Map<string, {
    projectId: string; sessionId: string; attemptId: string; requestId: string; generation?: number; generationFloor: number; replacement: boolean; retired?: boolean;
  }>());
  const manageUsageSessionRef = useRef<{ packageName: string | null; opening: boolean }>({ packageName: null, opening: false });
  const [cleanupState, setCleanupState] = useState<
    | { phase: 'idle' }
    | { phase: 'analyzing'; scanned: number; total: number }
    | { phase: 'done'; analyzedAt: string; cacheExpiresAt: string }
  >({ phase: 'idle' });
  const [cleanupFindings, setCleanupFindings] = useState<DependencyFinding[]>([]);
  // Dashboard/background results cannot supply evidence for a different review.
  const [smartCleanupUsage, setSmartCleanupUsage] = useState<{
    requestId: string;
    findings: DependencyFinding[];
  } | null>(null);
  const [cleanupError, setCleanupError] = useState<string | null>(null);
  const [smartCleanupOpen, setSmartCleanupOpen] = useState(false);
  const [smartCleanupState, dispatchSmartCleanup] = useReducer(
    smartCleanupReducer,
    createSmartCleanupState('Current project')
  );
  const [smartCleanupMetadata, setSmartCleanupMetadata] = useState<{
    phase: 'idle' | 'analyzing' | 'done' | 'error';
    findings: DependencyFinding[];
    unavailablePackages: string[];
    capability: SmartCleanupExecutionCapability | null;
    message?: string;
  }>({ phase: 'idle', findings: [], unavailablePackages: [], capability: null });
  const smartCleanupOpenRef = useRef(false);
  const smartCleanupRequestIdRef = useRef(0);
  const activeSmartCleanupRequestIdRef = useRef<string | null>(null);
  const smartCleanupExecutionRef = useRef<SmartCleanupExecutionSnapshot | null>(null);
  const cancelSmartCleanupFinalCheck = useCallback(() => {
    const snapshot = smartCleanupExecutionRef.current;
    setRemovalRequest(null);
    smartCleanupExecutionRef.current = null;
    activeRemoveRef.current = null;
    removeOriginRef.current = null;
    setActiveRemove(null);
    setActiveRemoveChanges([]);
    setRemoveMatchTags(new Map());
    setRemoveAnalysis(null);
    setRemoveBusy(false);
    setRemoveError(null);
    setRemoveOrigin(null);
    if (snapshot !== null) {
      vscode.postMessage({ type: 'cancel-remove', analysisId: snapshot.analysisId, requestId: snapshot.requestId });
    }
  }, [setRemovalRequest]);
  const smartCleanupDrilldownRef = useRef(false);
  const dashboardDataRef = useRef<DashboardData | null>(null);
  const postUsageRequest = useCallback((type: 'where-used' | 'reanalyze-usage', packageName: string) => {
    const projectId = dashboardDataRef.current?.project.id;
    const sessionId = usageDialogSession.current;
    if (projectId === undefined || sessionId === null) return;
    const context = { projectId, sessionId, attemptId: `usage-attempt-${++usageAttemptSequence.current}` };
    const request = requestIdentity.next();
    const previous = usageAttempts.current.get(packageName);
    const generationFloor = previous?.generation ?? previous?.generationFloor ?? -1;
    usageAttempts.current.set(packageName, { ...context, requestId: request.id, generationFloor, replacement: false });
    setUsageByPackage(previous => {
      const next = new Map(previous);
      next.set(packageName, { phase: 'analyzing' });
      return next;
    });
    vscode.postMessage({ type, package: packageName, ...context, request });
  }, []);
  const dashboardSnapshotStatusRef = useRef<'empty' | 'ready' | 'stale' | 'partial-error' | null>(null);
  // The one shared removal-impact preview state. See removalImpactState.ts's
  // own doc for why the bulk Review step and the single-package "Analyze
  // removal" card share it rather than each keeping their copy.
  const [removalImpact, setRemovalImpact] = useState<RemovalImpactState>({ phase: 'idle' });
  const nextRemovalImpactRequestIdRef = useRef(0);
  const activeRemovalImpactRequestRef = useRef<{ requestId: string; packages: readonly string[] } | null>(null);
  // A Manage-tab removal first runs this read-only impact scan. Only its
  // matching result starts the existing removal preflight. Posting both at
  // once would reserve the coordinator and make the host reject the scan.
  const [pendingManageRemoval, setPendingManageRemoval] = useState<string | null>(null);
  const cleanupShouldSelectFilter = useRef(false);
  /** False immediately on Cancel so already-queued progress cannot put the cleanup banner back into analyzing. */
  const cleanupProgressActiveRef = useRef(false);
  const [minuteClock, setMinuteClock] = useState(() => Date.now());

  useEffect(() => {
    smartCleanupOpenRef.current = smartCleanupOpen;
  }, [smartCleanupOpen]);

  useEffect(() => {
    const timer = window.setInterval(() => setMinuteClock(Date.now()), 60_000);
    return () => window.clearInterval(timer);
  }, []);

  // The minute clock is sufficient for the one-hour advisory copy, but the
  // host-provided execution expiry is a real authority boundary. Schedule a
  // dedicated tick at that exact deadline so an open review cannot remain
  // visibly actionable for the remainder of an arbitrary minute interval.
  useEffect(() => {
    const expiries = [analysis?.expiresAt, removeAnalysis?.expiresAt]
      .filter((value): value is string => value !== undefined)
      .map((value) => Date.parse(value));
    if (expiries.length === 0) return;
    if (expiries.some((value) => !Number.isFinite(value))) {
      setMinuteClock(Date.now());
      return;
    }
    const expiresAt = Math.min(...expiries);
    const remaining = expiresAt - Date.now();
    if (remaining <= 0) {
      setMinuteClock(Date.now());
      return;
    }
    const timer = window.setTimeout(() => setMinuteClock(Date.now()), remaining);
    return () => window.clearTimeout(timer);
  }, [analysis, removeAnalysis]);

  useEffect(() => {
    const onMessage = (event: MessageEvent): void => {
      const reportUnhandled = (): void => {
        if (protocolMismatchRef.current) return;
        protocolMismatchRef.current = true;
        setProtocolMismatch(true);
        vscode.postMessage({ type: 'unhandled-host-message' });
      };
      if (event.data?.type === 'packageawy-visibility' && typeof event.data.visible === 'boolean') {
        pendingRequests.visibility('host', event.data.visible);
        return;
      }
      const incoming = readHostMessage(event);
      if (incoming === null) return;
      if (incoming === 'unhandled') { reportUnhandled(); return; }
      if (!requestIdentity.receive(incoming)) return;
      if (!pendingRequests.receive(incoming)) return;
      // Project recovery applies even when the request's dialog was dismissed or replaced.
      if (isUnknownChangeMessage(incoming)) {
        recoveryVersionRef.current++;
        setDependencyTask('idle');
        setRecovery({ state: 'blocked', message: RECOVERY_MESSAGES.blocked, files: [], claim: null, canApply: false, canDismiss: false });
      }
      switch (incoming.status) {
        case 'request-liveness': return; // Consumed by the pending-read helper above.
        case 'operation-status': {
          if (incoming.delivery?.kind !== 'reply') return;
          const current = displayIssueRef.current;
          const next = applyStatusAnswer(current, incoming.delivery.context.id, incoming);
          if (next !== current) {
            requestIdentity.dismiss(incoming.delivery.context.id);
            if (next?.blocked === false && recoveryVersionRef.current === unavailableRecoveryVersionRef.current) {
              setRecovery(null);
            }
          }
          setDisplayIssue(next);
          return;
        }
        case 'display-unavailable':
        case 'stale-session':
        case 'request-rejected': {
          const sent = requestIdentity.lookup(incoming.request.id);
          if (sent === undefined || sent.dismissed) return;
          requestIdentity.dismiss(incoming.request.id);
          if (sent.message.type === 'query-operation-status') {
            const current = displayIssueRef.current;
            if (current?.query.phase === 'checking' && current.query.id === incoming.request.id) {
              setDisplayIssue({ ...current, query: { phase: 'unavailable' } });
            }
            return;
          }
          if (!isOperationRequest(sent.message)) {
            if (sent.message.type === 'bulk-remove' || sent.message.type === 'smart-cleanup-remove') {
              if (activeRemovalRequestRef.current !== incoming.request.id) return;
              activeRemovalRequestRef.current = null;
            }
            // Reuse each read-only screen's existing terminal error transition.
            const target = sent.message.type === 'retry-upgrade-enrichment' && upgradeEnrichmentRef.current?.refreshId === sent.message.refreshId
              ? upgradeEnrichmentRef.current.package : undefined;
            const answer = failedRequestSettlement(sent.message, target, { code: 'DISPLAY_UNAVAILABLE', message: incoming.reason });
            if (answer?.status === 'usage-error') {
              const owner = usageAttempts.current.get(answer.package);
              // B1 may have replaced this request with a newer host-owned attempt.
              if (owner?.attemptId !== answer.attemptId) return;
              owner.retired = true;
              onMessage({ data: { ...answer, generation: owner.generation ?? Math.max(0, owner.generationFloor) } } as MessageEvent);
            } else if (answer !== undefined) onMessage({ data: answer } as MessageEvent);
            else if (sent.message.type === 'ready' || sent.message.type === 'refresh' || sent.message.type === 'change-project') {
              setRefreshStopped(true);
              if (dashboardDataRef.current === null) setMessage({ status: 'fatal-error', error: { code: 'DISPLAY_UNAVAILABLE', message: incoming.reason } });
            } else if (sent.message.type === 'inspect-recovery') {
              if (recoveryDiscoveryRequest.current === incoming.request.id) {
                recoveryDiscoveryRequest.current = null;
                setRecoveryDiscoveryUnavailable({ id: incoming.request.id, message: incoming.reason });
              }
              openingUndoRef.current = null;
              setOpeningUndo(null);
              setUndoError({ id: sent.message.id ?? 'recovery', message: incoming.reason });
            }
            return;
          }
          unavailableRecoveryVersionRef.current = recoveryVersionRef.current;
          setDisplayIssue(unavailableChange(incoming.request, incoming.reason, incoming.facts));
          // Leave host ownership alone. These are local presentation resets.
          setConfirmBusy(false);
          setRemoveBusy(false);
          setAnalysis(null);
          setRemoveAnalysis(null);
          setActiveUpgrade(null);
          activeUpgradeRef.current = null;
          setActiveRemove(null);
          activeRemoveRef.current = null;
          setManageRow(null);
          manageRowRef.current = null;
          setManageRemoval(null);
          setSmartCleanupOpen(false);
          dispatchSmartCleanup({ type: 'reset' });
          smartCleanupExecutionRef.current = null;
          pendingStandaloneRemoval.current = null;
          removeOriginRef.current = null;
          setRemoveOrigin(null);
          setUpgradeOrigin(null);
          setRecoveryOpen(false);
          openingUndoRef.current = null;
          setOpeningUndo(null);
          setRemediationByPackage(previous => new Map([...previous].filter(([, state]) => state.phase !== 'applying')));
          return;
        }
        case 'dependency-task': { setDependencyTask(incoming.state); return; }
        case 'recovery-entries': { setRecoveryEntries(incoming.entries); return; }
        case 'smart-cleanup-backups': { setCleanupBackups(incoming.entries); return; }
        case 'smart-cleanup-backup': {
          if (incoming.analysisId === openingUndoRef.current && incoming.outcome === 'unavailable') {
            openingUndoRef.current = null;
            setOpeningUndo(null);
          }
          // A restore can write partially. The outcome also identifies a
          // backup the host has removed or can no longer open.
          const upgrade = upgradeResultRef.current;
          if (upgrade?.undoId === incoming.analysisId) {
            clearUpgradeResult();
            if (manageRowRef.current === upgrade.package && manageRemovalRef.current === null &&
                !dashboardDataRef.current?.rows.some(row => row.name === upgrade.package)) {
              manageRowRef.current = null;
              setManageRow(null);
            }
          }
          setStandaloneRemoval(previous => previous !== null && 'result' in previous && previous.result.undoId === incoming.analysisId ? null : previous);
          const removal = manageRemovalRef.current;
          if (removal?.phase === 'result' && removal.result?.undoId === incoming.analysisId) setManageRemoval(null);
          setRemediationByPackage(previous => new Map([...previous].filter(([, state]) =>
            state.phase !== 'result' || state.result.undoId !== incoming.analysisId)));
          dispatchSmartCleanup({ type: 'backup-updated', analysisId: incoming.analysisId, outcome: incoming.outcome });
          return;
        }
        case 'recovery': {
          recoveryDiscoveryRequest.current = null;
          setRecoveryDiscoveryUnavailable(null);
          recoveryVersionRef.current++;
          if (incoming.recovery.undoReview === true) {
            openingUndoRef.current = null;
            setOpeningUndo(null);
          }
          setRecovery(incoming.recovery);
          if (incoming.recovery.state === 'none' && incoming.recovery.message) setRecoveryNotice(incoming.recovery.message);
          else if (incoming.recovery.state !== 'none') setRecoveryNotice('');
          if (incoming.recovery.state === 'none') setRecoveryOpen(false);
          if (incoming.recovery.undoReview === true) setRecoveryOpen(true);
          if (incoming.recovery.state !== 'running') setDependencyTask('idle');
          return;
        }

        // Not a dashboard snapshot: the table and any running change stay as they are.
        case 'runtime-error': {
          if (openingUndoRef.current !== null) setUndoError({ id: openingUndoRef.current, message: incoming.message });
          openingUndoRef.current = null;
          setOpeningUndo(null);
          setRuntimeErrorText(incoming.message);
          setRefreshStopped(true);
          return;
        }

        // Sent for each failed load or refresh over stale rows. Ends only the indicator.
        case 'watch-observation': {
          setObservationCheckedAt(incoming.showNote ? incoming.lastCheckedAt : undefined);
          setObservationPending(incoming.pending ?? false);
          return;
        }
        case 'refresh-failed': {
          setRefreshStopped(true);
          return;
        }

        case 'update-advisories': {
          setMessage(previous => {
            if (previous === undefined || !('data' in previous) ||
                previous.data.availability.advisories === 'off' ||
                !sameUpdateAdvisoryContext(previous.data.updateAdvisoryContext, incoming.context)) return previous;
            return { ...previous, data: { ...previous.data, updateAdvisories: incoming.results } };
          });
          return;
        }
        case 'kev-update': {
          const current = dashboardDataRef.current;
          if (current?.project.id === incoming.projectId && current.generatedAt === incoming.generatedAt &&
              current.availability.advisories !== 'off') {
            setKev(incoming.kev);
            if (incoming.kev !== null) {
              const matches = incoming.kev.matches;
              if (!dashboardUsed.current) {
                setKevOrdering({ order: matches, lateAttention: [] });
                return;
              }
              const tagged = current.rows.filter(row => rowHasKev(row, matches)).map(row => row.name);
              if (tagged.length > 0) {
                setKevOrdering(previous => {
                  const names = new Set([...previous.lateAttention, ...tagged]);
                  return names.size === previous.lateAttention.length ? previous : { ...previous, lateAttention: [...names] };
                });
              }
            }
          }
          return;
        }

        case 'scan-progress': {
          setScanProgress({
            stage: incoming.stage,
            ...(incoming.completed === undefined ? {} : { completed: incoming.completed }),
            ...(incoming.total === undefined ? {} : { total: incoming.total }),
          });
          return;
        }

        case 'upgrade-targets-loading': {
          if (upgradeAnalysisMessageMatchesRequest(activeTargetRequestIdRef.current, incoming.requestId)) {
            setUpgradeTargetState({ phase: 'loading' });
          }
          return;
        }

        case 'upgrade-targets': {
          if (upgradeAnalysisMessageMatchesRequest(activeTargetRequestIdRef.current, incoming.requestId)) {
            if (pendingTargetRequestIdRef.current === incoming.requestId) pendingTargetRequestIdRef.current = null;
            setUpgradeTargetState({ phase: 'ready', targets: incoming.targets });
            setSelectedManageTarget(previous => incoming.targets.options.some(option => option.version === previous) ? previous : null);
          }
          if (upgradeAnalysisMessageMatchesRequest(activeRequestIdRef.current, incoming.requestId)) {
            const lts = incoming.targets.options.find(option => option.labels.includes('lts'));
            if (lts !== undefined) {
              setPublisherLtsByPackage(previous => new Map(previous).set(incoming.package, lts.version));
            }
          }
          return;
        }

        case 'upgrade-targets-error': {
          if (upgradeAnalysisMessageMatchesRequest(activeTargetRequestIdRef.current, incoming.requestId)) {
            if (pendingTargetRequestIdRef.current === incoming.requestId) pendingTargetRequestIdRef.current = null;
            setUpgradeTargetState({ phase: 'error', error: incoming.error });
          }
          return;
        }

        case 'check-terminal': {
          setCheckTerminals(previous => new Map(previous).set(incoming.commandId, incoming.available));
          return;
        }

        case 'upgrade-result': {
          upgradeResultProjectKeyRef.current = dashboardDataRef.current === null ? null : smartCleanupProjectKey(dashboardDataRef.current);
          upgradeResultRowRef.current = dashboardDataRef.current?.rows.find(row => row.name === incoming.result.package);
          const enrichment = beginUpgradeEnrichment(incoming.result);
          upgradeEnrichmentRef.current = enrichment;
          setUpgradeEnrichment(enrichment);
          pendingEnrichmentDashboardMessageRef.current = null;
          upgradeResultRef.current = incoming.result;
          setUpgradeResult(incoming.result);
          activeUpgradeRef.current = null;
          activeRequestIdRef.current = null;
          setActiveUpgrade(null);
          setActiveTarget(null);
          setActiveUpgradeChanges([]);
          setAnalysis(null);
          setAnalysisSections(WAITING_UPGRADE_ANALYSIS_SECTIONS);
          setHardStaleAnalysisId(null);
          setConfirmBusy(false);
          setUpgradeError(null);
          setMessage((previous) => {
            if (previous === undefined || !('data' in previous)) return previous;
            return {
              status: 'stale',
              data: applyUpgradeResultLocalFacts(previous.data, incoming.result),
            };
          });
          return;
        }

        case 'upgrade-enrichment-result': {
          const previousEnrichment = upgradeEnrichmentRef.current;
          const nextEnrichment = applyUpgradeEnrichmentTerminal(previousEnrichment, incoming);
          if (nextEnrichment === previousEnrichment) return;
          upgradeEnrichmentRef.current = nextEnrichment;
          setUpgradeEnrichment(nextEnrichment);
          const pendingResult = upgradeResultRef.current;
          if (
            pendingResult !== null &&
            pendingResult.refreshId === incoming.refreshId &&
            pendingResult.package === incoming.package
          ) {
            const completedResult = { ...pendingResult, refreshingDerivedData: false };
            upgradeResultRef.current = completedResult;
            setUpgradeResult(completedResult);
          }
          if (incoming.outcome === 'succeeded') {
            const enrichedDashboard = pendingEnrichmentDashboardMessageRef.current;
            pendingEnrichmentDashboardMessageRef.current = null;
            if (enrichedDashboard !== null && 'data' in enrichedDashboard) setMessage(enrichedDashboard);
          }
          return;
        }

        case 'upgrade-confirm-retry': {
          if (incoming.analysisId !== analysisIdRef.current) return;
          const owner = upgradeAnalysisOwnersRef.current.get(incoming.analysisId);
          if (owner?.dismissed) return;
          setConfirmBusy(false);
          setUpgradeError({ origin: owner?.origin ?? null, package: incoming.package, ...incoming.error });
          return;
        }

        case 'upgrade-error': {
          const upgradeErrorOwner = incoming.requestId !== undefined
            ? upgradeRequestOwnersRef.current.get(incoming.requestId)
            : incoming.analysisId !== undefined
              ? upgradeAnalysisOwnersRef.current.get(incoming.analysisId)
              : undefined;
          // Ownership filters only local errors and dialog state after shared recovery is updated.
          if (upgradeErrorOwner?.dismissed) return;
          const activeOwner = activeRequestIdRef.current === null
            ? undefined
            : upgradeRequestOwnersRef.current.get(activeRequestIdRef.current);
          if (upgradeErrorOwner !== undefined && activeOwner !== undefined && upgradeErrorOwner !== activeOwner) return;
          const activeRequestRejected = incoming.requestId !== undefined && incoming.requestId === activeRequestIdRef.current;
          const activeAnalysisRejected = incoming.analysisId !== undefined && incoming.analysisId === analysisIdRef.current;
          const activeAttemptRejected = activeRequestRejected || activeAnalysisRejected;
          if (incoming.error.code === 'UPGRADE_IN_PROGRESS' && !activeAttemptRejected) return;
          setConfirmBusy(false);
          // Never touches `message`: the rendered table/banners are exactly
          // what they were before this arrived.
          // Confirmation contention keeps the completed review for retry or
          // cancellation. Only rejection of its initial request clears it.
          if (upgradeErrorClearsActiveState(incoming.error.code, activeRequestRejected)) {
            const keepFailedReview = upgradeErrorOwner !== undefined && upgradeErrorOwner === activeOwner &&
              activeRequestIdRef.current !== null && analysisIdRef.current === null &&
              upgradeErrorIsUserVisible(incoming.error.code, activeAttemptRejected);
            // Retire this attempt before showing Retry. Duplicate errors and
            // late results must not replace its terminal state or a retry.
            if (keepFailedReview && upgradeErrorOwner !== undefined) upgradeErrorOwner.dismissed = true;
            activeUpgradeRef.current = null;
            activeRequestIdRef.current = null;
            if (!keepFailedReview) {
              setActiveUpgrade(null);
              setActiveTarget(null);
              setActiveUpgradeChanges([]);
            }
            setAnalysis(null);
            setAnalysisSections(WAITING_UPGRADE_ANALYSIS_SECTIONS);
            setHardStaleAnalysisId(null);
            setConfirmBusy(false);
          }
          if (upgradeErrorIsUserVisible(incoming.error.code, activeAttemptRejected)) {
            setUpgradeError({
              origin: upgradeErrorOwner?.origin ?? null,
              // An expired host review may report "unknown" while its local owner is still known.
              package: upgradeErrorOwner?.origin === 'manage-dependency' ? upgradeErrorOwner.packageName : incoming.package,
              code: incoming.error.code,
              message: incoming.error.message,
            });
          }
          return;
        }

        case 'upgrade-analyzing': {
          if (upgradeAnalysisMessageMatchesRequest(activeRequestIdRef.current, incoming.requestId)) {
            setAnalysisSections((previous) => markPhaseLoading(previous, incoming.phase));
          }
          return;
        }

        case 'upgrade-analysis-partial': {
          // Dropped when it isn't about the attempt this webview is still
          // tracking: a late partial from a superseded/cancelled attempt
          // (re-analyzing the same package, switching rows, etc). See
          // requestUpgrade/requestBulkUpgrade for where a fresh requestId is
          // minted and analysisSections reset.
          if (upgradeAnalysisMessageMatchesRequest(activeRequestIdRef.current, incoming.requestId)) {
            setAnalysisSections((previous) => applyPartialSection(previous, incoming.section));
          }
          return;
        }

        case 'upgrade-analysis': {
          // Ignored if it's not about the flow this webview is still tracking
          // (e.g. a result that arrived just after a client-side cancel). See
          // requestCancelUpgrade below for why this can still legitimately
          // happen even though the host is also told to drop it.
          if (upgradeAnalysisMessageMatchesRequest(activeRequestIdRef.current, incoming.requestId)) {
            const owner = upgradeRequestOwnersRef.current.get(incoming.requestId);
            if (owner !== undefined) upgradeAnalysisOwnersRef.current.set(incoming.analysis.analysisId, owner);
            analysisIdRef.current = incoming.analysis.analysisId;
            setAnalysis(incoming.analysis);
          }
          return;
        }

        case 'upgrade-analysis-stale': {
          // A pure UX hint, never applied to an analysis this webview isn't
          // even showing anymore (e.g. it arrived after Cancel, or after a
          // newer analysis already replaced it).
          if (incoming.analysisId === analysisIdRef.current) setHardStaleAnalysisId(incoming.analysisId);
          return;
        }

        case 'remove-progress': {
          setManageRemoval(manageRemovalAfterProgress(manageRemovalRef.current, incoming.analysisId, incoming.phase));
          const snapshot = smartCleanupExecutionRef.current;
          // A delayed step from another removal must not replace this cleanup's status.
          if (removeOriginRef.current === 'smart-cleanup' && snapshot?.analysisId === incoming.analysisId) {
            dispatchSmartCleanup({
              type: 'execution-progress',
              currentLabel: CLEANUP_STEP_LABELS[incoming.phase],
            });
          }
          return;
        }

        case 'remove-error': {
          const preparationRejected = incoming.delivery?.kind === 'reply' && incoming.delivery.context.family === 'remove-analysis' &&
            incoming.delivery.context.id === activeRemovalRequestRef.current;
          if (incoming.undoId !== undefined) {
            if (incoming.undoId === openingUndoRef.current) {
              setUndoError({ id: incoming.undoId, message: incoming.error.message });
              openingUndoRef.current = null;
              setOpeningUndo(null);
            }
            return;
          }
          if (incoming.details !== undefined && pendingStandaloneRemoval.current === incoming.details.analysisId) {
            setStandaloneRemoval({ error: incoming.error, details: incoming.details });
            pendingStandaloneRemoval.current = null;
          }
          if (incoming.error.code !== 'OUTCOME_UNKNOWN' && manageRemovalRef.current?.phase === 'running') {
            // Show the failure in the Manage dialog that started the removal,
            // even if a rescan during the run reset the review state or the
            // package already left the project.
            setManageRemoval(manageRemovalAfterError(
              manageRemovalRef.current,
              incoming.error,
              dashboardDataRef.current?.rows.map((candidate) => candidate.name) ?? [],
              incoming.details
            ));
            removeOriginRef.current = 'manage-dependency';
            setRemoveOrigin('manage-dependency');
          }

          setRemoveBusy(false);
          if (incoming.error.code === 'OUTCOME_UNKNOWN') setManageRemoval(null);
          const smartCleanupRemoval = removeOriginRef.current === 'smart-cleanup';
          // Same shared-lock discipline as upgrade-error: reused directly
          // since UPGRADE_IN_PROGRESS is the one code both flows post when the
          // panel-wide lock is held by the other, and neither predicate looks
          // at anything but the code string.
          if (upgradeErrorClearsActiveState(incoming.error.code, preparationRejected)) {
            activeRemoveRef.current = null;
            setActiveRemove(null);
            setActiveRemoveChanges([]);
            setRemoveMatchTags(new Map());
            setRemoveAnalysis(null);
            setRemoveBusy(false);
          }
          setPendingManageRemoval(null);
          if (!smartCleanupRemoval && upgradeErrorIsUserVisible(incoming.error.code, preparationRejected)) {
            setRemoveError({ package: incoming.package, code: incoming.error.code, message: incoming.error.message });
          }
          if (smartCleanupRemoval) {
            if (incoming.error.code === 'OUTCOME_UNKNOWN') {
              dispatchSmartCleanup({ type: 'execution-unknown' });
            } else if (incoming.error.code === 'STALE_SOURCE' || incoming.error.code === 'STALE_ANALYSIS') {
              dispatchSmartCleanup({ type: 'source-stale', message: incoming.error.message });
            } else if (
              incoming.error.code !== 'ROLLBACK_CONFLICT' &&
              incoming.error.code !== 'ROLLBACK_FAILED' &&
              incoming.error.code !== 'REMOVE_TRANSACTION_FAILED' &&
              incoming.error.code !== 'UNKNOWN'
            ) {
              dispatchSmartCleanup({
                type: 'operation-rejected',
                message: `${incoming.error.message.replace(/[.!?]?$/, '.')} No cleanup changes were made.`,
              });
            } else {
              const snapshot = smartCleanupExecutionRef.current;
              const failedIds = snapshot?.actionIds ?? [];
              const result: SmartCleanupResult = {
                ...(snapshot?.analysisId ? { analysisId: snapshot.analysisId } : {}),
                metrics: [],
                completedActionIds: [],
                skippedActionIds: [],
                failedActionIds: [...failedIds],
                resolvedAdvisories: [],
                introducedAdvisories: [],
                verification: 'not-run',
                rollback: 'incomplete',
                detail: incoming.error.message,
              };
              dispatchSmartCleanup({ type: 'execution-incomplete', result, message: incoming.error.message });
            }
            smartCleanupExecutionRef.current = null;
            activeSmartCleanupRequestIdRef.current = null;
            activeRemoveRef.current = null;
            removeOriginRef.current = null;
            setActiveRemove(null);
            setActiveRemoveChanges([]);
            setRemoveMatchTags(new Map());
            setRemoveAnalysis(null);
            setRemoveBusy(false);
            setRemoveError(null);
            setRemoveOrigin(null);
          }
          return;
        }

        case 'remove-analyzing': {
          // Already reflected by removeAnalysis === null while activeRemove is
          // set: this flow has no observable multi-phase preflight the way an
          // upgrade's compatibility/smart-plan check does, so there's nothing
          // further to update here.
          return;
        }

        case 'remove-analysis': {
          const smartSnapshot = smartCleanupExecutionRef.current;
          const smartPackagesMatch = smartSnapshot !== null &&
            incoming.analysis.changes.length === smartSnapshot.packages.length &&
            incoming.analysis.changes.every((change, index) => change.packageName === smartSnapshot.packages[index]);
          if (
            incoming.analysis.package === activeRemoveRef.current &&
            (removeOriginRef.current !== 'smart-cleanup' || smartPackagesMatch)
          ) {
            setRemoveAnalysis(incoming.analysis);
            if (removeOriginRef.current === 'smart-cleanup') {
              smartCleanupExecutionRef.current = smartSnapshot === null
                ? null
                : { ...smartSnapshot, analysisId: incoming.analysis.analysisId };
              setRemoveBusy(false);
            }
          }
          return;
        }

        case 'remove-result': {
          if (pendingStandaloneRemoval.current === incoming.result.analysisId) {
            setStandaloneRemoval({ result: incoming.result });
            pendingStandaloneRemoval.current = null;
            activeRemoveRef.current = null;
            removeOriginRef.current = null;
            setActiveRemove(null);
            setActiveRemoveChanges([]);
            setRemoveMatchTags(new Map());
            setRemoveAnalysis(null);
            setRemoveBusy(false);
            setRemoveError(null);
            setRemoveOrigin(null);
            return;
          }
          if (manageRemovalRef.current?.analysisId === incoming.result.analysisId) {
            setManageRemoval(manageRemovalAfterResult(manageRemovalRef.current, incoming.result));
            activeRemoveRef.current = null;
            removeOriginRef.current = null;
            setActiveRemove(null);
            setActiveRemoveChanges([]);
            setRemoveMatchTags(new Map());
            setRemoveAnalysis(null);
            setRemoveBusy(false);
            setRemoveError(null);
            setRemoveOrigin(null);
            return;
          }

          if (removeOriginRef.current === 'smart-cleanup') {
            const snapshot = smartCleanupExecutionRef.current;
            const resultPackagesMatch = snapshot !== null &&
              incoming.result.analysisId === snapshot.analysisId &&
              incoming.result.packages.length === snapshot.packages.length &&
              incoming.result.packages.every((name, index) => name === snapshot.packages[index]);
            if (!resultPackagesMatch) return;
            const hostCompletion = incoming.result.smartCleanup;
            if (snapshot !== null && hostCompletion !== undefined) {
              const kept = incoming.result.outcome !== 'rolled-back';
              const result: SmartCleanupResult = {
                analysisId: incoming.result.analysisId,
                metrics: hostCompletion.metrics,
                completedActionIds: kept ? hostCompletion.completedActionIds : [],
                skippedActionIds: kept ? hostCompletion.skippedActionIds : [...snapshot.actionIds],
                failedActionIds: kept ? hostCompletion.failedActionIds : [],
                resolvedAdvisories: hostCompletion.removedAdvisories,
                introducedAdvisories: hostCompletion.introducedAdvisories,
                verification: incoming.result.verification,
                ...(incoming.result.projectScriptsPresent === undefined ? {} : { projectScriptsPresent: incoming.result.projectScriptsPresent }),
                rollback: incoming.result.outcome === 'rolled-back' ? 'restored' : 'not-needed',
                ...(hostCompletion.status === 'verified' || hostCompletion.reason === undefined ? {} : { metricsNote: hostCompletion.reason }),
                detail: [incoming.result.message, hostCompletion.reason].filter((part) => part !== undefined).join(' '),
              };
              dispatchSmartCleanup(incoming.result.outcome === 'rolled-back'
                ? { type: 'execution-cancelled-and-restored', result }
                : incoming.result.outcome === 'verified' && hostCompletion.failedActionIds.length === 0 &&
                  snapshot.actionIds.every(actionId => hostCompletion.completedActionIds.includes(actionId))
                  ? { type: 'execution-complete', result }
                  : {
                      type: 'execution-incomplete',
                      result,
                      message: hostCompletion.status === 'stale'
                        ? 'Cleanup finished, but the final project source changed before results could be verified.'
                        : 'Cleanup finished, but some refreshed result evidence was unavailable.',
                    });
              if (incoming.result.restoreAvailable === true && kept) {
                dispatchSmartCleanup({ type: 'restore-available', analysisId: incoming.result.analysisId });
              }
            } else {
            const after = dashboardDataRef.current;
            const afterStatus = dashboardSnapshotStatusRef.current;
            if (
              snapshot !== null &&
              (after === null || after === snapshot.before || afterStatus === null || afterStatus === 'stale')
            ) {
              const kept = incoming.result.outcome !== 'rolled-back';
              const result: SmartCleanupResult = {
                analysisId: incoming.result.analysisId,
                metrics: [],
                completedActionIds: kept ? [...snapshot.actionIds] : [],
                skippedActionIds: kept ? [] : [...snapshot.actionIds],
                failedActionIds: [],
                resolvedAdvisories: [],
                introducedAdvisories: [],
                verification: incoming.result.verification,
                ...(incoming.result.projectScriptsPresent === undefined ? {} : { projectScriptsPresent: incoming.result.projectScriptsPresent }),
                rollback: incoming.result.outcome === 'rolled-back' ? 'restored' : 'not-needed',
                detail: `${incoming.result.message} Fresh dashboard evidence was unavailable, so before/after metrics could not be verified.`,
              };
              dispatchSmartCleanup(
                incoming.result.outcome === 'rolled-back'
                  ? { type: 'execution-cancelled-and-restored', result }
                  : {
                      type: 'execution-incomplete',
                      result,
                      message: 'Cleanup finished, but the refreshed project state could not be verified.',
                    }
              );
            } else if (snapshot !== null && after !== null) {
              const kept = incoming.result.outcome !== 'rolled-back';
              const metrics: SmartCleanupResult['metrics'] = [
                {
                  id: 'dependencies',
                  label: 'Direct dependencies',
                  before: snapshot.before.rows.length,
                  after: after.rows.length,
                  detail: kept
                    ? `${Math.max(0, snapshot.before.rows.length - after.rows.length)} removed`
                    : 'Dependency files were restored',
                },
                ...(snapshot.before.availability.advisories === 'complete' && after.availability.advisories === 'complete'
                  ? [
                      {
                        id: 'vulnerable-dependencies' as const,
                        label: 'Affected packages',
                        before: summaryMetrics(snapshot.before.rows).vulnerable,
                        after: summaryMetrics(after.rows).vulnerable,
                        detail: 'Your direct dependencies affected by a known vulnerability, directly or through their own dependencies.',
                      },
                      {
                        id: 'advisory-findings' as const,
                        label: 'Known vulnerabilities',
                        before: summaryMetrics(snapshot.before.rows).advisoryFindings,
                        after: summaryMetrics(after.rows).advisoryFindings,
                        detail: 'Separate published security reports that apply, counted once even when several packages reach them.',
                      },
                    ]
                  : []),
              ];
              const result: SmartCleanupResult = {
                analysisId: incoming.result.analysisId,
                metrics,
                completedActionIds: kept ? [...snapshot.actionIds] : [],
                skippedActionIds: kept ? [] : [...snapshot.actionIds],
                failedActionIds: [],
                resolvedAdvisories: [],
                introducedAdvisories: [],
                verification: incoming.result.verification,
                ...(incoming.result.projectScriptsPresent === undefined ? {} : { projectScriptsPresent: incoming.result.projectScriptsPresent }),
                rollback: incoming.result.outcome === 'rolled-back' ? 'restored' : 'not-needed',
                detail: incoming.result.message,
              };
              dispatchSmartCleanup(incoming.result.outcome === 'rolled-back'
                ? { type: 'execution-cancelled-and-restored', result }
                : incoming.result.outcome === 'verified'
                  ? { type: 'execution-complete', result }
                  : {
                      type: 'execution-incomplete',
                      result,
                      message: 'Cleanup was kept, but configured verification did not prove the result.',
                    });
            }
            }
            smartCleanupExecutionRef.current = null;
            activeSmartCleanupRequestIdRef.current = null;
            activeRemoveRef.current = null;
            removeOriginRef.current = null;
            setActiveRemove(null);
            setActiveRemoveChanges([]);
            setRemoveMatchTags(new Map());
            setRemoveAnalysis(null);
            setRemoveBusy(false);
            setRemoveOrigin(null);
          }
          return;
        }

        case 'remediation-analyzing': {
          setRemediationByPackage((previous) => {
            const next = new Map(previous);
            next.set(incoming.package, { phase: 'analyzing' });
            return next;
          });
          return;
        }

        case 'remediation-result': {
          setRemediationByPackage((previous) => {
            const next = new Map(previous);
            next.set(incoming.package, { phase: 'legacy-result', status: incoming.result.status });
            return next;
          });
          return;
        }

        case 'remediation-plan': {
          setRemediationError(null);
          setRemediationByPackage((previous) => {
            const next = new Map(previous);
            next.set(incoming.package, { phase: 'plan', plan: incoming.plan, reviewed: false });
            return next;
          });
          return;
        }

        case 'remediation-applying': {
          setRemediationByPackage((previous) => {
            const prior = previous.get(incoming.package);
            const plan = remediationPlanFromState(prior);
            if (plan === null || plan.analysisId !== incoming.analysisId) return previous;
            const next = new Map(previous);
            next.set(incoming.package, {
              phase: 'applying',
              plan,
              progress: incoming.phase,
              cancelRequested: incoming.cancelRequested ?? false,
            });
            return next;
          });
          return;
        }

        case 'remediation-stale': {
          setRemediationByPackage((previous) => {
            const prior = previous.get(incoming.package);
            const plan = remediationPlanFromState(prior);
            if (plan === null || plan.analysisId !== incoming.analysisId) return previous;
            const next = new Map(previous);
            next.set(incoming.package, { phase: 'stale', plan, message: incoming.message });
            return next;
          });
          return;
        }

        case 'remediation-apply-result': {
          setRemediationByPackage((previous) => {
            const prior = previous.get(incoming.package);
            const plan = remediationPlanFromState(prior);
            if (plan === null || plan.analysisId !== incoming.analysisId) return previous;
            const next = new Map(previous);
            next.set(incoming.package, { phase: 'result', plan, result: incoming.result });
            return next;
          });
          return;
        }

        case 'remediation-unavailable': {
          setRemediationByPackage(previous => remediationUnavailable(previous, incoming.analysisId, incoming.message));
          return;
        }

        case 'remediation-error': {
          if (incoming.error.code === 'OUTCOME_UNKNOWN') {
            setRemediationByPackage(previous => { const next = new Map(previous); next.delete(incoming.package); return next; });
            return;
          }
          setRemediationByPackage((previous) => {
            const next = new Map(previous);
            next.set(
              incoming.package,
              incoming.error.code === 'NO_REMEDIATION_NEEDED'
                ? {
                    phase: 'not-needed',
                    message: 'The current dependency tree has no transitive vulnerabilities that need a fix.',
                  }
                : { phase: 'error', message: incoming.error.message }
            );
            return next;
          });
          setRemediationError(null);
          return;
        }

        case 'usage-superseded':
        case 'usage-analyzing':
        case 'usage-result':
        case 'usage-error': {
          const owner = usageAttempts.current.get(incoming.package);
          if (owner === undefined || manageRowRef.current !== incoming.package ||
            owner.projectId !== incoming.projectId || owner.sessionId !== incoming.sessionId ||
            usageDialogSession.current !== incoming.sessionId || incoming.generation < owner.generationFloor) return;
          if (incoming.status === 'usage-superseded') {
            if (owner.retired || incoming.supersededAttemptId !== owner.attemptId ||
              incoming.generation <= (owner.generation ?? owner.generationFloor)) return;
            // Register host-owned work without posting another scan.
            pendingRequests.replace(owner.requestId, () => requestIdentity.prepare({ type: 'where-used', package: incoming.package,
              projectId: incoming.projectId, sessionId: incoming.sessionId, attemptId: incoming.attemptId,
              request: { id: incoming.attemptId, epoch: requestIdentity.epoch() } }));
            usageAttempts.current.set(incoming.package, {
              projectId: incoming.projectId, sessionId: incoming.sessionId, attemptId: incoming.attemptId,
              requestId: incoming.attemptId,
              generation: incoming.generation, generationFloor: incoming.generation, replacement: true,
            });
          } else {
            if (owner.attemptId !== incoming.attemptId ||
              (owner.generation !== undefined && owner.generation !== incoming.generation)) return;
            owner.generation = incoming.generation;
          }
          if (owner.replacement && incoming.status !== 'usage-superseded' && incoming.delivery?.kind === 'broadcast') {
            const replacementReply: HostToWebviewMessage = { ...incoming, delivery: { kind: 'reply', context: {
              id: incoming.attemptId, epoch: requestIdentity.epoch(), action: 'where-used', family: 'usage', projectId: incoming.projectId,
            } } };
            if (!requestIdentity.receive(replacementReply)) return;
            if (!pendingRequests.receive(replacementReply)) return;
          }
          setUsageByPackage((previous) => {
            const next = new Map(previous);
            if (incoming.status === 'usage-result') {
              next.set(incoming.package, {
                phase: 'done', usageId: incoming.analysis.usageId, result: incoming.analysis.result,
                cacheExpiresAt: incoming.analysis.cacheExpiresAt, fromCache: incoming.analysis.fromCache,
              });
            } else if (incoming.status === 'usage-error') {
              next.set(incoming.package, { phase: 'error', message: incoming.error.message });
            } else {
              next.set(incoming.package, { phase: 'analyzing' });
            }
            return next;
          });
          return;
        }

        case 'cleanup-analyzing': {
          if (activeSmartCleanupRequestIdRef.current !== null && incoming.requestId !== activeSmartCleanupRequestIdRef.current) return;
          if (cleanupProgressActiveRef.current) {
            setCleanupState({ phase: 'analyzing', scanned: incoming.scanned, total: incoming.total });
          }
          return;
        }

        case 'cleanup-result': {
          const matchesReview = incoming.requestId !== undefined && incoming.requestId === activeSmartCleanupRequestIdRef.current;
          if (matchesReview && incoming.requestId !== undefined) setSmartCleanupUsage({ requestId: incoming.requestId, findings: incoming.findings });
          if (activeSmartCleanupRequestIdRef.current === null || matchesReview) cleanupProgressActiveRef.current = false;
          setCleanupState({
            phase: 'done',
            analyzedAt: incoming.analyzedAt,
            cacheExpiresAt: incoming.cacheExpiresAt,
          });
          setCleanupFindings(incoming.findings);
          if ((incoming.requestId === undefined || matchesReview) && Date.parse(incoming.cacheExpiresAt) <= Date.now()) {
            if (activeSmartCleanupRequestIdRef.current !== null) {
              dispatchSmartCleanup({
                type: 'source-invalidated',
                message: 'Project source changed after this cleanup review. Analyze again to refresh the evidence.',
              });
            }
          }
          if (cleanupShouldSelectFilter.current) {
            cleanupShouldSelectFilter.current = false;
            setHygieneFilter('likely-unused');
            setPage(1);
          }
          return;
        }

        case 'cleanup-error': {
          if (activeSmartCleanupRequestIdRef.current !== null && incoming.requestId !== activeSmartCleanupRequestIdRef.current) return;
          cleanupProgressActiveRef.current = false;
          cleanupShouldSelectFilter.current = false;
          setCleanupState({ phase: 'idle' });
          setCleanupError(incoming.error.message);
          if (smartCleanupOpenRef.current) {
            dispatchSmartCleanup({
              type: incoming.error.code === 'CANCELLED' ? 'analysis-cancelled' : 'analysis-failed',
              requestId: `smart-cleanup-${smartCleanupRequestIdRef.current}`,
              message: incoming.error.message,
            });
          }
          return;
        }

        case 'smart-cleanup-metadata-analyzing': {
          if (incoming.requestId !== activeSmartCleanupRequestIdRef.current) return;
          setSmartCleanupMetadata((previous) => ({
            ...previous,
            phase: 'analyzing',
          }));
          return;
        }

        case 'smart-cleanup-metadata-result': {
          if (incoming.requestId !== activeSmartCleanupRequestIdRef.current) return;
          setSmartCleanupMetadata({
            phase: 'done',
            findings: incoming.findings,
            unavailablePackages: incoming.unavailablePackages,
            capability: incoming.capability,
          });
          return;
        }

        case 'smart-cleanup-metadata-error': {
          if (incoming.requestId !== activeSmartCleanupRequestIdRef.current) return;
          setSmartCleanupMetadata({
            phase: 'error',
            findings: [],
            unavailablePackages: [],
            capability: {
              executionSupported: false,
              reason: 'Smart Cleanup could not verify whether this project supports automated removal.',
            },
            message: incoming.error.message,
          });
          if (incoming.error.code === 'STALE_SOURCE') {
            dispatchSmartCleanup({ type: 'source-invalidated', message: incoming.error.message });
          }
          return;
        }

        case 'removal-impact-analyzing': {
          const active = activeRemovalImpactRequestRef.current;
          if (
            active !== null &&
            active.requestId === incoming.requestId &&
            active.packages.length === incoming.packages.length &&
            active.packages.every((name, index) => name === incoming.packages[index])
          ) {
            setRemovalImpact({
              phase: 'analyzing',
              requestId: incoming.requestId,
              packages: incoming.packages,
              scanned: incoming.scanned,
              total: incoming.total,
            });
          }
          return;
        }

        case 'removal-impact-result': {
          const active = activeRemovalImpactRequestRef.current;
          if (
            active !== null &&
            active.requestId === incoming.requestId &&
            active.packages.length === incoming.packages.length &&
            active.packages.every((name, index) => name === incoming.packages[index])
          ) {
            setRemovalImpact({
              phase: 'done',
              requestId: incoming.requestId,
              packages: incoming.packages,
              assessments: new Map(
                incoming.assessments.map((entry) => [entry.packageName, { assessment: entry.assessment, usageId: entry.usageId }])
              ),
              generatedAt: incoming.generatedAt,
            });
          }
          return;
        }

        case 'removal-impact-error': {
          const active = activeRemovalImpactRequestRef.current;
          if (
            active !== null &&
            active.requestId === incoming.requestId &&
            active.packages.length === incoming.packages.length &&
            active.packages.every((name, index) => name === incoming.packages[index])
          ) {
            setPendingManageRemoval(null);
            setRemovalImpact({
              phase: 'error',
              requestId: incoming.requestId,
              packages: incoming.packages,
              message: incoming.error.message,
            });
            if (incoming.error.code === 'STALE_SOURCE') {
              dispatchSmartCleanup({ type: 'source-invalidated', message: incoming.error.message });
            }
            if (smartCleanupOpenRef.current) {
              if (incoming.error.code !== 'STALE_SOURCE') {
                dispatchSmartCleanup({
                  type: 'analysis-failed',
                  requestId: `smart-cleanup-${smartCleanupRequestIdRef.current}`,
                  message: incoming.error.message,
                });
              }
            }
          }
          return;
        }

        case 'loading':
        case 'fatal-error':
        case 'empty':
        case 'ready':
        case 'stale':
        case 'partial-error': {
          if (incoming.status === 'fatal-error') setObservationPending(false);
          // A new snapshot, including a later stale announcement, shows its own state again.
          setRefreshStopped(false);
          // A dashboard snapshot is not necessarily a change
          // to the review the user is reading. Background enrichment must not
          // discard its results, target choice, or request correlation.
          const reviewEffect = upgradeReviewDashboardEffect(activeUpgradeRef.current, dashboardDataRef.current, incoming);
          const cleanup = smartCleanupExecutionRef.current;
          const finalCheckDiscarded = cleanup !== null && !cleanup.confirmed;
          const invalidateCleanup = finalCheckDiscarded || ('data' in incoming &&
            smartCleanupOpenRef.current && activeSmartCleanupRequestIdRef.current !== null && cleanup === null);
          let projectChanged = false;
          let nextMessage = incoming;
          if ('data' in incoming) {
            // Keep Manage open for a result even if its package leaves the table.
            const previousData = dashboardDataRef.current;
            const previousProjectKey = previousData === null ? null : smartCleanupProjectKey(previousData);
            const projectKey = smartCleanupProjectKey(incoming.data);
            projectChanged = previousProjectKey !== null && previousProjectKey !== projectKey;
            const nextKev = incoming.data.availability.advisories === 'off' ? null : incoming.data.kev;
            setKev(nextKev);
            if (previousData === null || projectChanged) dashboardUsed.current = false;
            if (projectChanged || previousData?.generatedAt !== incoming.data.generatedAt) {
              setKevOrdering({ order: nextKev?.matches, lateAttention: [] });
            }
            if (projectChanged) {
              usageAttempts.current.clear();
              usageDialogSession.current = null;
              pendingStandaloneRemoval.current = null;
              setStandaloneRemoval(null);
              setRemediationByPackage(new Map());
              setCheckTerminals(new Map());
            }
            if (projectChanged || (upgradeResultProjectKeyRef.current !== null && upgradeResultProjectKeyRef.current !== projectKey)) {
              clearUpgradeResult();
              setUpgradeOrigin(null);
            }
            const rememberedManageRow = manageRowRef.current;
            const removalHold = manageRemovalAfterSnapshot(manageRemovalRef.current, projectKey);
            if (removalHold !== manageRemovalRef.current) setManageRemoval(removalHold);
            const heldUpgradePackage = upgradeResultRowRef.current?.name === rememberedManageRow ? rememberedManageRow : null;
            if (
              rememberedManageRow !== null &&
              manageRowAfterSnapshot(
                rememberedManageRow,
                previousProjectKey,
                projectKey,
                incoming.data.rows.map((row) => row.name),
                heldUpgradePackage ?? manageRemovalHeldPackage(removalHold)
              ) === null
            ) {
              setManageRemoval(null);
              usageDialogSession.current = null;
              usageAttempts.current.clear();
              manageRowRef.current = null;
              setManageRow(null);
              setManageTab('overview');
              smartCleanupDrilldownRef.current = false;
            }
            dashboardDataRef.current = incoming.data;
            dashboardSnapshotStatusRef.current = incoming.status;
          }
          if (finalCheckDiscarded) {
            activeSmartCleanupRequestIdRef.current = null;
            cancelSmartCleanupFinalCheck();
          }
          if (invalidateCleanup) {
            dispatchSmartCleanup({
              type: 'source-invalidated',
              dashboardRefreshed: !projectChanged,
              message: projectChanged
                ? 'The project dependency snapshot changed. Analyze Smart Cleanup again before removing anything.'
                : finalCheckDiscarded
                  ? 'The dashboard refreshed during the final check. Analyze again before removing anything.'
                  : 'The dashboard refreshed. Analyze Smart Cleanup again before removing anything.',
            });
          }
          const pendingUpgradeResult = upgradeResultRef.current;
          if (pendingUpgradeResult !== null && 'data' in incoming) {
            const enrichment = upgradeEnrichmentRef.current;
            if (completedDashboardSnapshotAbandonsUpgradeEnrichment(enrichment, incoming.status)) {
              // The completed reload replaces the targeted refresh's data
              // and availability flags. The operation result still describes
              // the completed change.
              upgradeEnrichmentRef.current = null;
              setUpgradeEnrichment(null);
              pendingEnrichmentDashboardMessageRef.current = null;
            } else if (shouldQuarantineUpgradeDerivedData(enrichment)) {
              // Keep every derived-data snapshot quarantined until the exact
              // targeted lifecycle reports success. The original message is
              // retained privately so that correlated success can publish it;
              // unrelated dashboard traffic can neither end refreshing nor make
              // its registry/security values appear current in the meantime.
              pendingEnrichmentDashboardMessageRef.current = incoming;
              nextMessage = {
                status: 'stale',
                data: applyUpgradeResultLocalFacts(incoming.data, pendingUpgradeResult),
              };
            }
          }
          if (reviewEffect === 'reset') {
            activeUpgradeRef.current = null;
            activeRequestIdRef.current = null;
            analysisIdRef.current = null;
            setActiveUpgrade(null);
            setActiveTarget(null);
            setActiveUpgradeChanges([]);
            setAnalysis(null);
            setAnalysisSections(WAITING_UPGRADE_ANALYSIS_SECTIONS);
            setHardStaleAnalysisId(null);
            setConfirmBusy(false);
            setUpgradeError(null);
            if (upgradeResultRef.current === null) setUpgradeOrigin(null);
            // Reset the whole request lifecycle together, then ask the targets
            // effect to run again. A repeated snapshot with the same generatedAt
            // would not rerun it on its own, leaving the list idle with Retry blocked.
            const previousTargets = activeTargetRequestIdRef.current;
            if (previousTargets !== null) vscode.postMessage({ type: 'cancel-upgrade-targets', requestId: previousTargets });
            activeTargetRequestIdRef.current = null;
            pendingTargetRequestIdRef.current = null;
            setUpgradeTargetState({ phase: 'idle' });
            setTargetReloadCount((count) => count + 1);
          } else if (reviewEffect === 'mark-stale') {
            // Keep the evidence readable. A fresh ready snapshot must not clear
            // this warning or re-authorize a host-revoked analysis.
            setHardStaleAnalysisId(analysisIdRef.current);
          }
          if (!finalCheckDiscarded) {
            activeRemoveRef.current = null;
            setActiveRemove(null);
            setActiveRemoveChanges([]);
            setRemoveMatchTags(new Map());
            setRemoveAnalysis(null);
            setRemoveBusy(false);
            setRemoveError(null);
            if (!(removeOriginRef.current === 'smart-cleanup' && smartCleanupExecutionRef.current !== null)) {
              removeOriginRef.current = null;
              setRemoveOrigin(null);
            }
          }
          // A post-remediation dependency refresh is expected while the task is
          // applying or immediately after it reaches a verified/restored result.
          // Preserve those host-issued transaction states so the modal does not
          // flash back to "Check transitive fixes" before the user can read the
          // outcome. Read-only plans and old errors are intentionally discarded.
          setRemediationByPackage((previous) => new Map(
            [...previous.entries()].filter(([, state]) => state.phase === 'applying' || state.phase === 'result')
          ));
          setRemediationError(null);
          setBulkActionsOpen(false);
          // `manageRow`/`manageTab` deliberately survive this reset: this branch
          // also fires for `status: 'stale'`, which announces structural/manual
          // revalidation and the explicit post-mutation derived-data refresh.
          // Cache-age-only timer refreshes deliberately stay `ready`. Closing
          // the Manage dependency modal or
          // snapping it back to Overview on every one of those would fight the
          // user out of a tab they're actively reading.
          // Usage-analysis results and unused findings are relative to the rows
          // a scan just replaced, never carried forward as if they still
          // describe the current dependency set. `cleanupState` itself is left
          // alone: a running "Analyze cleanup" scan is independent host-side
          // work this message doesn't affect. Host-owned usage replacements
          // also keep waiting across a same-project dependency reload.
          if (!shouldQuarantineUpgradeDerivedData(upgradeEnrichmentRef.current)) setUsageByPackage(previous => new Map(
            [...previous].filter(([packageName, state]) => state.phase === 'analyzing' && usageAttempts.current.get(packageName)?.replacement === true)
          ));
          setCleanupFindings([]);
          setCleanupError(null);
          cleanupShouldSelectFilter.current = false;
          activeRemovalImpactRequestRef.current = null;
          setRemovalImpact({ phase: 'idle' });
          setPendingManageRemoval(null);
          setCleanupState((previous) => previous.phase === 'analyzing' ? previous : { phase: 'idle' });
          setScanProgress(undefined);
          if (
            initialRenderStartedAt.current === null &&
            'data' in incoming &&
            document.body.dataset['performanceDebug'] === 'true'
          ) {
            initialRenderStartedAt.current = performance.now();
          }
          setMessage(nextMessage);
          return;
        }
        default:
          unhandledHostMessage(incoming, reportUnhandled);
      }
    };

    // Listen before announcing readiness, so the host's reply cannot be missed.
    const stopWatching = watchReadRequests(read => {
      if (read.message.type === 'smart-cleanup-remove') read.selection = smartCleanupExecutionRef.current?.actionIds ?? [];
      if (read.message.type === 'retry-remediation') {
        const id = read.message.analysisId;
        const entry = [...remediationByPackageRef.current].find(([, state]) => state.phase === 'analyzing' && state.analysisId === id);
        if (entry !== undefined) read.packageName = entry[0];
      }
      if (read.context.family !== 'operation-status') setUnavailableReads(previous => [...previous.filter(item => item.context.family !== read.context.family), read]);
      // The same reducer transitions handle unavailable replies and local silence.
      onMessage({ data: { status: 'display-unavailable', request: read.context, reason: READ_UNAVAILABLE } } as MessageEvent);
    }, family => setUnavailableReads(previous => previous.some(read => read.context.family === family) ? previous.filter(read => read.context.family !== family) : previous));

    window.addEventListener('message', onMessage);
    vscode.postMessage({ type: 'ready' });
    return () => {
      stopWatching();
      window.removeEventListener('message', onMessage);
    };
  }, []);

  useEffect(() => {
    if (message === undefined || !('data' in message)) return;
    const measure = !initialRenderMeasured.current && initialRenderStartedAt.current !== null;
    return trackSnapshotRender(message.data.generatedAt, measure ? () => {
      if (initialRenderMeasured.current) return;
      const durationMs = performance.now() - (initialRenderStartedAt.current ?? performance.now());
      initialRenderMeasured.current = true;
      console.debug('Packageawy webview initial render', {
        operation: 'webview initial render',
        durationMs,
        metadata: { rows: message.data.rows.length },
      });
    } : undefined);
  }, [message, trackSnapshotRender]);

  const refresh = useCallback(() => {
    setRemediationByPackage(previous => new Map([...previous].filter(([, state]) => state.phase !== 'result')));
    vscode.postMessage({ type: 'refresh' });
  }, []);

  const dismissRemediationResult = useCallback((packageName: string) => {
    setRemediationByPackage(previous => {
      if (previous.get(packageName)?.phase !== 'result') return previous;
      const next = new Map(previous);
      next.delete(packageName);
      return next;
    });
  }, []);

  const requestRetryUpgradeEnrichment = useCallback(() => {
    const current = upgradeEnrichmentRef.current;
    if (current === null || current.phase !== 'failed') return;
    const retrying = retryUpgradeEnrichment(current);
    upgradeEnrichmentRef.current = retrying;
    setUpgradeEnrichment(retrying);
    pendingEnrichmentDashboardMessageRef.current = null;
    const result = upgradeResultRef.current;
    if (result !== null) {
      const refreshingResult = { ...result, refreshingDerivedData: true };
      upgradeResultRef.current = refreshingResult;
      setUpgradeResult(refreshingResult);
    }
    vscode.postMessage({ type: 'retry-upgrade-enrichment', refreshId: current.refreshId });
  }, []);

  const closeStandaloneRemoval = useCallback(() => { dismissUndoOpening(); setStandaloneRemoval(null); }, [dismissUndoOpening]);
  const closeStandaloneResult = useCallback(() => {
    dismissUndoOpening();
    pendingRequests.retireWhere(read => read.context.family === 'enrichment');
    setUnavailableReads([]);
    clearUpgradeResult();
    setUpgradeOrigin(null);
  }, [clearUpgradeResult, dismissUndoOpening]);

  const changeProject = useCallback(() => {
    pendingRequests.clear();
    setUnavailableReads([]);
    pendingStandaloneRemoval.current = null;
    setStandaloneRemoval(null);
    vscode.postMessage({ type: 'change-project' });
  }, []);

  // Always the Manage dependency workspace's Upgrade review tab now: the
  // row's former per-row Upgrade button is gone (see PackageTable.tsx),
  // and this never runs as part of a bulk request (see requestBulkUpgrade
  // below for that path). Reviewed inline in Manage rather than opening a
  // second dialog. See the ManageDependencyModal render block's doc.
  const requestUpgrade = useCallback((packageName: string, target: string) => {
    // Keep one cached upgrade review per webview flow. The host releases the
    // read-only reservation after analysis, but replacing this tracked id with
    // a duplicate would still orphan the result the user is reading.
    if (!upgradeAnalysisRequestIsAllowed(activeUpgradeRef.current)) return;
    const requestId = String(++nextRequestIdRef.current);
    upgradeRequestOwnersRef.current.set(requestId, { origin: 'manage-dependency', packageName, dismissed: false });
    activeUpgradeRef.current = packageName;
    analysisIdRef.current = null;
    clearUpgradeResult();
    activeRequestIdRef.current = requestId;
    setActiveUpgrade(packageName);
    setActiveTarget(target);
    setActiveUpgradeChanges([{ packageName, currentVersion: '', targetVersion: target, major: false }]);
    setPublisherLtsByPackage(new Map());
    setAnalysis(null);
    setAnalysisSections(WAITING_UPGRADE_ANALYSIS_SECTIONS);
    setHardStaleAnalysisId(null);
    setConfirmBusy(false);
    setUpgradeError(null);
    setUpgradeOrigin('manage-dependency');
    vscode.postMessage({ type: 'upgrade', package: packageName, target, requestId });
  }, [clearUpgradeResult]);

  const requestBulkUpgrade = useCallback((changes: readonly BulkUpgradeCandidate[]) => {
    const first = changes[0];
    if (first === undefined) return;
    const requestId = String(++nextRequestIdRef.current);
    upgradeRequestOwnersRef.current.set(requestId, { origin: 'dashboard', packageName: first.packageName, dismissed: false });
    activeUpgradeRef.current = first.packageName;
    analysisIdRef.current = null;
    clearUpgradeResult();
    activeRequestIdRef.current = requestId;
    setActiveUpgrade(first.packageName);
    setActiveTarget(first.targetVersion);
    setActiveUpgradeChanges(changes);
    setPublisherLtsByPackage(new Map());
    setAnalysis(null);
    setAnalysisSections(WAITING_UPGRADE_ANALYSIS_SECTIONS);
    setHardStaleAnalysisId(null);
    setConfirmBusy(false);
    setUpgradeOrigin('dashboard');
    setUpgradeError(null);
    vscode.postMessage({
      type: 'bulk-upgrade',
      changes: changes.map((change) => ({ package: change.packageName, target: change.targetVersion })),
      requestId,
    });
  }, [clearUpgradeResult]);

  const requestConfirmUpgrade = useCallback((securityAcknowledged = false) => {
    if (analysis === null) return;
    setUpgradeError(null);
    setConfirmBusy(true);
    vscode.postMessage({
      type: 'confirm-upgrade',
      securityAcknowledged,
      analysisId: analysis.analysisId,
      ...confirmVerificationFields(analysis.verification, optInFor(analysis.analysisId)),
    });
  }, [analysis, optInFor]);

  const requestUseSmartPlan = useCallback((securityAcknowledged = false) => {
    if (analysis === null) return;
    setUpgradeError(null);
    setConfirmBusy(true);
    vscode.postMessage({
      type: 'use-smart-plan',
      securityAcknowledged,
      analysisId: analysis.analysisId,
      ...confirmVerificationFields(analysis.verification, optInFor(analysis.analysisId)),
    });
  }, [analysis, optInFor]);

  // Closes the modal immediately, client-side, rather than waiting on a host
  // round trip: cancelling mutates nothing, so there's nothing to wait for.
  // Still tells the host either way: a real analysisId drops its cached
  // review. `null` (still loading, no id issued yet) marks the in-flight
  // analyze request so the host drops its result instead of storing it,
  // see webviewProtocol.ts on cancel-upgrade's nullable id.
  const requestCancelUpgrade = useCallback(() => {
    pendingRequests.retireWhere(read => read.context.family === 'upgrade-analysis');
    const owner = upgradeRequestOwnersRef.current.get(activeRequestIdRef.current ?? '');
    if (owner !== undefined) owner.dismissed = true;
    setUpgradeError(null);
    vscode.postMessage({ type: 'cancel-upgrade', analysisId: analysis?.analysisId ?? null });
    setActiveUpgrade(null);
    activeUpgradeRef.current = null;
    activeRequestIdRef.current = null;
    analysisIdRef.current = null;
    setActiveTarget(null);
    setActiveUpgradeChanges([]);
    setPublisherLtsByPackage(new Map());
    setAnalysis(null);
    setAnalysisSections(WAITING_UPGRADE_ANALYSIS_SECTIONS);
    setHardStaleAnalysisId(null);
    setConfirmBusy(false);
    setUpgradeOrigin(null);
  }, [analysis]);

  // Structural staleness's Refresh action, not a new mechanism, just
  // this same Cancel followed immediately by a fresh Analyze. The host keeps
  // its reservation until cleanup finishes. A retry rejected during that
  // cleanup shows a terminal error and can be retried once the lock clears.
  const requestRefreshUpgradeAnalysis = useCallback(
    (packageName: string, target: string) => {
      // A failed display has no live local review to cancel.
      if (activeUpgradeRef.current !== null || analysisIdRef.current !== null) requestCancelUpgrade();
      requestUpgrade(packageName, target);
    },
    [requestCancelUpgrade, requestUpgrade]
  );

  const changeManageUpgradeTarget = useCallback(
    (packageName: string, target: string) => {
      if (
        targetChangeInvalidatesManageAnalysis(
          packageName,
          selectedManageTarget,
          target,
          activeUpgrade,
          upgradeOrigin
        )
      ) {
        // Cancelling clears the active request id before the new target is
        // selected, so late partials/final results for target A cannot fill
        // target B's review. Analysis remains explicit: selection alone never
        // starts another request and never executes an upgrade.
        requestCancelUpgrade();
      }
      setUpgradeError(null);
      setSelectedManageTarget(target);
    },
    [activeUpgrade, requestCancelUpgrade, selectedManageTarget, upgradeOrigin]
  );

  const requestConfigureVerification = useCallback(() => {
    vscode.postMessage({ type: 'configure-verification' });
  }, []);

  const requestBulkRemove = useCallback(
    (
      packageNames: readonly string[],
      matchTags: ReadonlyMap<string, readonly string[]>,
      origin: 'dashboard' | 'manage-dependency' | 'smart-cleanup' = 'dashboard'
    ) => {
      const first = packageNames[0];
      if (first === undefined) return;
      const request = requestIdentity.next();
      setRemovalRequest(request.id);
      activeRemoveRef.current = first;
      setActiveRemove(first);
      setActiveRemoveChanges(packageNames);
      setRemoveMatchTags(matchTags);
      setRemoveAnalysis(null);
      setRemoveBusy(false);
      setRemoveError(null);
      setRemoveOrigin(origin);
      removeOriginRef.current = origin;
      setStandaloneRemoval(null);
      vscode.postMessage({ type: 'bulk-remove', changes: packageNames.map((name) => ({ package: name })), request });
    },
    [setRemovalRequest]
  );

  const requestConfirmRemove = useCallback(() => {
    if (removeAnalysis === null) return;
    setRemoveBusy(true);
    // A removal from the open Manage dialog keeps that dialog on screen and
    // shows its result there, so the host skips its own notification.
    const dashboard = dashboardDataRef.current;
    const manageRowName = manageRowRef.current;
    const heldRow =
      removeOrigin === 'manage-dependency' && manageRowName !== null && manageRowName === activeRemove && dashboard !== null
        ? dashboard.rows.find((candidate) => candidate.name === manageRowName)
        : undefined;
    if (heldRow !== undefined && dashboard !== null) {
      setManageRemoval(beginManageRemoval(heldRow, smartCleanupProjectKey(dashboard), removeAnalysis.analysisId));
    }
    if (heldRow === undefined) pendingStandaloneRemoval.current = removeAnalysis.analysisId;
    vscode.postMessage({
      type: 'confirm-remove',
      analysisId: removeAnalysis.analysisId,
      ...(heldRow === undefined ? {} : { resultInDialog: true as const }),
      ...confirmVerificationFields(removeAnalysis.verification, optInFor(removeAnalysis.analysisId)),
    });
  }, [activeRemove, removeAnalysis, removeOrigin, optInFor, setManageRemoval]);

  // Same immediate-client-side-close discipline as requestCancelUpgrade.
  // When this review was opened from Manage (removeOrigin ===
  // 'manage-dependency'), `manageRow` was never cleared, so this only ever
  // abandons the embedded review itself: closeManage (below) is the one
  // place that also releases `manageRow`, for the X/Escape/Close "close the
  // entire workspace" path.
  const requestCancelRemove = useCallback(() => {
    pendingRequests.retireWhere(read => read.context.family === 'remove-analysis');
    setRemovalRequest(null);
    vscode.postMessage({ type: 'cancel-remove', analysisId: removeAnalysis?.analysisId ?? null });
    setPendingManageRemoval(null);
    setActiveRemove(null);
    activeRemoveRef.current = null;
    setActiveRemoveChanges([]);
    setRemoveMatchTags(new Map());
    setRemoveAnalysis(null);
    setRemoveBusy(false);
    setRemoveOrigin(null);
  }, [removeAnalysis, setRemovalRequest]);

  // Completed read-only reviews can coexist in the Manage workspace. The
  // host releases their analysis reservation after each result and reacquires
  // it only when the user confirms a file mutation.
  const requestUpgradeFromManage = useCallback(
    (packageName: string, target: string) => {
      if (
        activeRemove !== null &&
        !completedManageReviewCanCoexist(
          packageName,
          activeRemove,
          removeOrigin === 'smart-cleanup' ? null : removeOrigin,
          removeAnalysis !== null,
          removeBusy
        )
      ) return;
      requestUpgrade(packageName, target);
    },
    [activeRemove, removeAnalysis, removeBusy, removeOrigin, requestUpgrade]
  );

  // Selecting a card re-asserts that card's intelligent default sort
  // (see cardDefaultComparator) over any manual header sort: a fresh
  // filtering context starts from a fresh, useful order rather than
  // whatever column the user happened to have clicked on the last filter's
  // table. Every one of these also starts back at page 1: continuing to
  // show "page 3" of a completely different row set is never useful.
  const handleSelectFilter = useCallback((filter: SummaryFilterId) => {
    setSelectedFilter(filter);
    setSortState(null);
    setKevOrdering({ order: kev?.matches, lateAttention: [] });
    setPage(1);
  }, [kev]);

  const handleSearchChange = useCallback((value: string) => {
    setSearch(value);
    setPage(1);
  }, []);

  const handleDependencyTypeChange = useCallback((value: DependencyTypeFilterValue) => {
    setDependencyType(value);
    setPage(1);
  }, []);

  const handleHygieneFilterChange = useCallback((value: HygieneFilterId) => {
    setHygieneFilter(value);
    setPage(1);
  }, []);

  const handleSort = useCallback((column: SortColumn) => {
    setSortState((previous) => nextColumnSortState(previous, column));
    setKevOrdering({ order: kev?.matches, lateAttention: [] });
    setPage(1);
  }, [kev]);

  const handlePageSizeChange = useCallback((size: PageSize) => {
    setPageSize(size);
    setPage(1);
  }, []);

  // Never carries a URL. See webviewProtocol.ts's doc on 'open-advisory'
  // and src/core/advisories/resolve.ts for the actual trust boundary.
  const requestOpenAdvisory = useCallback((packageName: string, advisoryId: string | number, path: string[], reference?: string) => {
    vscode.postMessage(advisoryNavigationRequest(packageName, advisoryId, path, reference));
  }, []);

  // Only ever a package name. See analyze-remediation's doc in
  // webviewProtocol.ts. The host re-derives everything else from its own
  // last-trusted scan.
  const requestAnalyzeRemediation = useCallback((packageName: string) => {
    setRemediationError(null);
    setRemediationByPackage((previous) => {
      const next = new Map(previous);
      next.set(packageName, { phase: 'analyzing' });
      return next;
    });
    vscode.postMessage({ type: 'analyze-remediation', package: packageName });
  }, []);

  const reviewRemediation = useCallback((packageName: string, analysisId: string) => {
    setRemediationByPackage((previous) => {
      const current = previous.get(packageName);
      if (current?.phase !== 'plan' || current.plan.analysisId !== analysisId || current.reviewed) return previous;
      const next = new Map(previous);
      next.set(packageName, { ...current, reviewed: true });
      return next;
    });
  }, []);

  const remediationByPackageRef = useRef(remediationByPackage);
  remediationByPackageRef.current = remediationByPackage;

  const requestApplyRemediation = useCallback((analysisId: string) => {
    const reviewedPlan = [...remediationByPackageRef.current.values()]
      .map(remediationPlanFromState)
      .find((plan) => plan?.analysisId === analysisId);
    setRemediationByPackage((previous) => {
      const entry = [...previous.entries()].find(([, state]) => remediationPlanFromState(state)?.analysisId === analysisId);
      if (entry === undefined) return previous;
      const [packageName, state] = entry;
      const plan = remediationPlanFromState(state);
      if (plan === null || state.phase !== 'plan' || !state.reviewed) return previous;
      const next = new Map(previous);
      next.set(packageName, { phase: 'applying', plan, progress: 'preparing', cancelRequested: false });
      return next;
    });
    vscode.postMessage({
      type: 'confirm-remediation',
      analysisId,
      ...(reviewedPlan === undefined || reviewedPlan === null
        ? {}
        : confirmVerificationFields(reviewedPlan.verification, optInFor(analysisId))),
    });
  }, [optInFor]);

  const requestCancelRemediation = useCallback((analysisId: string) => {
    setRemediationByPackage((previous) => {
      const entry = [...previous.entries()].find(([, state]) => remediationPlanFromState(state)?.analysisId === analysisId);
      if (entry === undefined) return previous;
      const [packageName, state] = entry;
      if (state.phase !== 'applying' || state.cancelRequested) return previous;
      const next = new Map(previous);
      next.set(packageName, { ...state, cancelRequested: true });
      return next;
    });
    vscode.postMessage({ type: 'cancel-remediation', analysisId });
  }, []);

  const requestRetryRemediation = useCallback((analysisId: string) => {
    setRemediationByPackage((previous) => {
      const entry = [...previous.entries()].find(([, state]) => remediationPlanFromState(state)?.analysisId === analysisId);
      if (entry === undefined) return previous;
      const [packageName, state] = entry;
      const plan = remediationPlanFromState(state);
      if (plan === null) return previous;
      const next = new Map(previous);
      next.set(packageName, { phase: 'analyzing', analysisId });
      return next;
    });
    vscode.postMessage({ type: 'retry-remediation', analysisId });
  }, []);

  const openManage = useCallback((packageName: string) => {
    pendingRequests.retireWhere(read => ['usage', 'upgrade-targets', 'upgrade-analysis', 'remediation-analysis', 'enrichment'].includes(read.context.family));
    setUnavailableReads([]);
    if (upgradeResultRef.current?.package !== packageName) clearUpgradeResult();
    usageDialogSession.current = `${usageSessionPrefix.current}-${++usageSessionSequence.current}`;
    usageAttempts.current.clear();
    manageRowRef.current = packageName;
    setManageRow(packageName);
    setManageTab('overview');
    if (manageRemovalRef.current?.phase !== 'running') setManageRemoval(null);
  }, [clearUpgradeResult, setManageRemoval]);

  // Each Manage opening binds usage to its dialog session. During that session only a
  // missing entry retries (after a snapshot settles), never progress or errors.
  // Consume the opening flag before posting so rerenders cannot duplicate it.
  useEffect(() => {
    const session = manageUsageSessionRef.current;
    if (session.packageName !== manageRow) {
      session.packageName = manageRow;
      session.opening = manageRow !== null;
    }
    if (
      manageRow === null ||
      (message?.status !== 'ready' && message?.status !== 'partial-error')
    ) return;
    const opening = session.opening;
    session.opening = false;
    const usage = usageByPackage.get(manageRow);
    if (!opening && usage !== undefined) return;
    postUsageRequest('where-used', manageRow);
  }, [manageRow, message?.status, usageByPackage, postUsageRequest]);

  const requestReanalyzeUsage = useCallback((packageName: string) => {
    postUsageRequest('reanalyze-usage', packageName);
  }, [postUsageRequest]);

  const requestOpenUsageReference = useCallback((usageId: string, referenceIndex: number) => {
    vscode.postMessage({ type: 'open-usage-reference', usageId, referenceIndex });
  }, []);

  const requestBulkAnalyzeCleanup = useCallback(() => {
    if (cleanupProgressActiveRef.current) return;
    cleanupProgressActiveRef.current = true;
    cleanupShouldSelectFilter.current = true;
    setCleanupError(null);
    // Give the control immediate feedback instead of waiting for the host's
    // first progress event to make the re-check visibly busy.
    setCleanupState({ phase: 'analyzing', scanned: 0, total: 0 });
    vscode.postMessage({ type: 'analyze-cleanup' });
  }, []);

  const requestCancelCleanup = useCallback(() => {
    pendingRequests.retireWhere(read => read.context.family === 'cleanup');
    cleanupProgressActiveRef.current = false;
    vscode.postMessage({ type: 'cancel-usage-analysis' });
    cleanupShouldSelectFilter.current = false;
    setCleanupState({ phase: 'idle' });
  }, []);

  // Read-only removal-impact preview: shared by the bulk Review step and
  // the single-package "Analyze removal" card (see removalImpactState.ts).
  // Never gates the actual removal transaction. Bulk-remove/confirm-remove
  // still re-validates everything fresh regardless of what this shows.
  const requestAnalyzeRemovalImpact = useCallback((packageNames: readonly string[]) => {
    if (packageNames.length === 0) return;
    const packages = [...new Set(packageNames)].sort((left, right) => left.localeCompare(right));
    const requestId = String(++nextRemovalImpactRequestIdRef.current);
    activeRemovalImpactRequestRef.current = { requestId, packages };
    setRemovalImpact({ phase: 'analyzing', requestId, packages, scanned: 0, total: 0 });
    vscode.postMessage({ type: 'analyze-removal-impact', requestId, packages });
  }, []);

  const requestCancelRemovalImpact = useCallback(() => {
    pendingRequests.retireWhere(read => read.context.family === 'removal-impact');
    const active = activeRemovalImpactRequestRef.current;
    activeRemovalImpactRequestRef.current = null;
    if (active !== null) vscode.postMessage({ type: 'cancel-removal-impact', requestId: active.requestId });
    setPendingManageRemoval(null);
    setRemovalImpact({ phase: 'idle' });
  }, []);

  const beginSmartCleanupReview = useCallback(() => {
    const currentData = dashboardDataRef.current;
    if (currentData === null) return;
    const requestId = `smart-cleanup-${++smartCleanupRequestIdRef.current}`;
    activeSmartCleanupRequestIdRef.current = requestId;
    setSmartCleanupUsage(null);
    setSmartCleanupOpen(true);
    setSmartCleanupMetadata({ phase: 'analyzing', findings: [], unavailablePackages: [], capability: null });
    requestCancelRemovalImpact();
    setCleanupState({ phase: 'analyzing', scanned: 0, total: 0 });
    setCleanupFindings([]);
    dispatchSmartCleanup({
      type: 'analysis-started',
      projectName: currentData.project.label,
      requestId,
      steps: [
        { id: 'usage', label: 'Checking project usage', status: 'running' },
        { id: 'removal-safety', label: 'Checking removal safety', status: 'waiting' },
        { id: 'deprecation', label: 'Checking installed-version deprecations', status: 'running' },
      ],
    });
    cleanupShouldSelectFilter.current = false;
    setCleanupError(null);
    cleanupProgressActiveRef.current = true;
    vscode.postMessage({ type: 'analyze-cleanup', requestId });
    vscode.postMessage({ type: 'analyze-smart-cleanup-metadata', requestId });
  }, [requestCancelRemovalImpact]);

  // Closes the whole Manage workspace: the one place that ever abandons an
  // in-flight embedded review. Internal tab navigation never calls this and
  // never cancels anything (see ManageDependencyModal.tsx):
  // switching to Overview and back preserves whatever the Upgrade/Removal
  // review tab already has. Only X/Escape/Close route here, and only a
  // merely-reviewing (not yet confirming) embedded flow is cancelled,
  // `blockClose` in the render block below refuses the close entirely while
  // a real file-mutating install/removal or the removal-impact scan is
  // actually running.
  const closeManage = useCallback(() => {
    dismissUndoOpening();
    pendingRequests.retireWhere(read => ['usage', 'upgrade-targets', 'upgrade-analysis', 'remediation-analysis', 'enrichment', 'remove-analysis', 'removal-impact'].includes(read.context.family));
    setUnavailableReads([]);
    if (manageRowRef.current !== null) dismissRemediationResult(manageRowRef.current);
    // Closing dismisses even a failed request whose active state was already cleared.
    for (const owner of upgradeRequestOwnersRef.current.values()) {
      if (owner.origin === 'manage-dependency') owner.dismissed = true;
    }
    setUpgradeError((previous) => previous?.origin === 'manage-dependency' ? null : previous);
    if (removalImpact.phase === 'analyzing') requestCancelRemovalImpact();
    if (upgradeOrigin === 'manage-dependency' && activeUpgrade !== null) requestCancelUpgrade();
    if (removeOrigin === 'manage-dependency' && activeRemove !== null) requestCancelRemove();
    usageDialogSession.current = null;
    usageAttempts.current.clear();
    manageRowRef.current = null;
    setManageRow(null);
    setManageRemoval(null);
    clearUpgradeResult();
    setManageTab('overview');
    activeTargetRequestIdRef.current = null;
    setUpgradeTargetState({ phase: 'idle' });
    setSelectedManageTarget(null);
    setPendingManageRemoval(null);
    if (removeOriginRef.current === 'manage-dependency') {
      removeOriginRef.current = null;
      setRemoveOrigin(null);
      setRemoveError(null);
    }
    if (smartCleanupDrilldownRef.current) {
      smartCleanupDrilldownRef.current = false;
      beginSmartCleanupReview();
    }
  }, [
    beginSmartCleanupReview,
    clearUpgradeResult,
    dismissUndoOpening,
    dismissRemediationResult,
    removalImpact,
    requestCancelRemovalImpact,
    upgradeOrigin,
    activeUpgrade,
    requestCancelUpgrade,
    removeOrigin,
    activeRemove,
    requestCancelRemove,
    setManageRemoval,
  ]);

  // Single-package removal reuses the identical bulk-remove machinery with
  // a one-element list: RemoveAnalysisBody already branches on
  // `packages.length > 1` for its copy, and the host's
  // validateBulkRemoveRequest/executeStoredRemoval path is unchanged either
  // way. `manageRow` is left set: the Removal review tab renders this
  // inline, so there is no separate drawer to reveal Manage again from.
  const requestRemoveFromManage = useCallback(
    (packageName: string) => {
      if (
        activeUpgrade !== null &&
        !completedManageReviewCanCoexist(
          packageName,
          activeUpgrade,
          upgradeOrigin,
          analysis !== null,
          confirmBusy
        )
      ) return;
      if (manageRemovalRef.current?.phase === 'running') return;
      setManageRemoval(null);
      setPendingManageRemoval(packageName);
      setRemoveError(null);
      requestAnalyzeRemovalImpact([packageName]);
    },
    [activeUpgrade, analysis, confirmBusy, requestAnalyzeRemovalImpact, setManageRemoval, upgradeOrigin]
  );

  useEffect(() => {
    const packageName = manageRemovalReadyPackage(pendingManageRemoval, removalImpact);
    if (packageName === null) return;
    setPendingManageRemoval(null);
    requestBulkRemove([packageName], new Map(), 'manage-dependency');
  }, [pendingManageRemoval, removalImpact, requestBulkRemove]);

  // No message yet is the same user-visible state as an explicit loading one.
  const loading = message === undefined || message.status === 'loading';
  const data = message !== undefined && 'data' in message ? message.data : undefined;
  const heldUpgradeRow = upgradeResult !== null && upgradeResult.package === manageRow ? upgradeResultRowRef.current : undefined;
  const manageData = data ?? (heldUpgradeRow === undefined ? undefined : dashboardDataRef.current ?? undefined);
  useEffect(() => { setUnavailableReads([]); }, [data?.project.id]);
  const coreDataIncomplete =
    data !== undefined &&
    (!updatesSettled(data.availability) || !advisoryFactsSettled(data));

  // A full packument is fetched only for the dependency whose Manage
  // workspace is open. A fresh dashboard snapshot gets a fresh request id;
  // late responses from the prior snapshot/session are ignored by the
  // message handler above. Every rerun first cancels a load still in
  // flight, which covers closing the dialog, switching package and Retry.
  useEffect(() => {
    // Cancel the previous request even after it answered: the host may still
    // be checking its versions for vulnerabilities.
    const previous = activeTargetRequestIdRef.current;
    pendingTargetRequestIdRef.current = null;
    if (previous !== null) {
      pendingRequests.retireWhere(read => read.context.family === 'upgrade-targets');
      vscode.postMessage({ type: 'cancel-upgrade-targets', requestId: previous });
    }
    if (manageRow === null) {
      activeTargetRequestIdRef.current = null;
      setUpgradeTargetState({ phase: 'idle' });
      setSelectedManageTarget(null);
      targetScopeRef.current = null;
      return;
    }
    const row = data?.rows.find((candidate) => candidate.name === manageRow);
    if (row === undefined || row.upgradeTo === null) {
      activeTargetRequestIdRef.current = null;
      setUpgradeTargetState({ phase: 'idle' });
      setSelectedManageTarget(null);
      targetScopeRef.current = null;
      return;
    }

    // Preserve an explicit choice only within this project and package. The
    // correlated version-list response clears it if it is no longer eligible.
    const scope = JSON.stringify([data === undefined ? null : dashboardProjectKey(data.project), manageRow]);
    if (targetScopeRef.current !== scope) {
      setSelectedManageTarget(row.upgradeTo);
      targetScopeRef.current = scope;
    }
    // While a
    // stale snapshot is revalidating, show the loading state but do not ask
    // the host for choices it will correctly refuse as ineligible.
    setUpgradeTargetState({ phase: 'loading' });
    if (message?.status === 'stale') {
      activeTargetRequestIdRef.current = null;
      return;
    }

    const requestId = `targets-${++nextTargetRequestIdRef.current}`;
    activeTargetRequestIdRef.current = requestId;
    pendingTargetRequestIdRef.current = requestId;
    vscode.postMessage({ type: 'load-upgrade-targets', package: row.name, requestId });
  }, [data?.generatedAt, data?.project.id, data?.project.manifestPath, manageRow, message?.status, targetReloadCount]);

  // Retry reruns the effect above, which cancels the request it replaces and
  // sends a new request id. Ignored while a load is pending, the same as the
  // disabled button.
  const retryUpgradeTargets = useCallback(() => {
    if (pendingTargetRequestIdRef.current !== null) return;
    setTargetReloadCount((count) => count + 1);
  }, []);
  const allHygieneFindings = useMemo(
    () => [...(data?.hygieneFindings ?? []), ...cleanupFindings],
    [data?.hygieneFindings, cleanupFindings]
  );

  const startSmartCleanup = useCallback(() => {
    if (data === undefined) return;
    const openManageRow = manageRowRef.current;
    if (openManageRow !== null) {
      // Same rule as the Manage dialog's own Close: running work keeps it open.
      const manageCloseBlocked =
        manageRemovalRef.current?.phase === 'running' ||
        removalImpact.phase === 'analyzing' ||
        confirmBusy ||
        removeBusy ||
        remediationByPackage.get(openManageRow)?.phase === 'applying';
      const next = dialogsAfterOpenRequest(
        { manageOpen: true, smartCleanupOpen: smartCleanupOpenRef.current },
        'smart-cleanup',
        manageCloseBlocked
      );
      if (next.manageOpen) return;
      // This call starts the review after closing package details.
      smartCleanupDrilldownRef.current = false;
      closeManage();
    }
    beginSmartCleanupReview();
  }, [beginSmartCleanupReview, closeManage, confirmBusy, data, remediationByPackage, removalImpact.phase, removeBusy]);

  // The dashboard table sits behind Smart Cleanup, so a row's Manage button
  // must not stack a second dialog on top of it.
  const openManageFromDashboard = useCallback((packageName: string) => {
    const next = dialogsAfterOpenRequest(
      { manageOpen: manageRowRef.current !== null, smartCleanupOpen: smartCleanupOpenRef.current },
      'manage',
      false
    );
    if (!next.manageOpen) return;
    openManage(packageName);
  }, [openManage]);

  const closeSmartCleanup = useCallback(() => {
    dismissUndoOpening();
    pendingRequests.retireWhere(read => ['cleanup', 'cleanup-metadata', 'remove-analysis', 'removal-impact'].includes(read.context.family));
    setUnavailableReads([]);
    if (smartCleanupState.phase === 'analyzing') {
      cleanupProgressActiveRef.current = false;
      vscode.postMessage({ type: 'cancel-usage-analysis' });
      const requestId = activeSmartCleanupRequestIdRef.current;
      if (requestId !== null) vscode.postMessage({ type: 'cancel-smart-cleanup-metadata', requestId });
      requestCancelRemovalImpact();
    }
    const execution = smartCleanupExecutionRef.current;
    if (smartCleanupState.phase === 'confirming' && execution !== null && !execution.confirmed) {
      cancelSmartCleanupFinalCheck();
      dispatchSmartCleanup({ type: 'back-to-review' });
    }
    activeSmartCleanupRequestIdRef.current = null;
    setSmartCleanupOpen(false);
  }, [cancelSmartCleanupFinalCheck, dismissUndoOpening, requestCancelRemovalImpact, smartCleanupState.phase]);

  const openDependencyReviewFromSmartCleanup = useCallback((packageName: string, tab: ManageTabId) => {
    const currentData = dashboardDataRef.current;
    const requestId = smartCleanupState.requestId;
    if (currentData === null || requestId === null) return;
    smartCleanupDrilldownRef.current = true;
    setSmartCleanupOpen(false);
    openManage(packageName);
    setManageTab(tab);
  }, [openManage, smartCleanupState.requestId]);

  useEffect(() => {
    if (!smartCleanupOpen || smartCleanupState.phase !== 'analyzing' || smartCleanupUsage?.requestId !== smartCleanupState.requestId) return;
    const unusedPackages = (smartCleanupUsage?.findings ?? [])
      .filter((finding) => finding.kind === 'likely-unused')
      .map((finding) => finding.packageName)
      .sort((left, right) => left.localeCompare(right));
    if (unusedPackages.length === 0 || removalImpact.phase !== 'idle') return;
    requestAnalyzeRemovalImpact(unusedPackages);
  }, [
    smartCleanupUsage,
    removalImpact.phase,
    requestAnalyzeRemovalImpact,
    smartCleanupOpen,
    smartCleanupState.phase,
    smartCleanupState.requestId,
  ]);

  useEffect(() => {
    if (!smartCleanupOpen || smartCleanupState.phase !== 'analyzing' || data === undefined) return;
    const unusedPackages = (smartCleanupUsage?.findings ?? [])
      .filter((finding) => finding.kind === 'likely-unused')
      .map((finding) => finding.packageName);
    const usageReady = smartCleanupUsage?.requestId === smartCleanupState.requestId;
    const impactReady = unusedPackages.length === 0 || removalImpact.phase === 'done';
    const metadataReady = smartCleanupMetadata.phase === 'done' || smartCleanupMetadata.phase === 'error';
    if (!usageReady || !impactReady || !metadataReady) return;

    const requestId = smartCleanupState.requestId;
    if (requestId === null) return;
    const plan = buildSmartCleanupPlan({
      projectName: data.project.label,
      requestId,
      rows: data.rows,
      hygieneFindings: [...data.hygieneFindings, ...(smartCleanupUsage?.findings ?? [])],
      exactDeprecatedFindings: smartCleanupMetadata.findings,
      removalImpact,
      capability: smartCleanupMetadata.capability ?? {
        executionSupported: false,
        reason: 'Smart Cleanup could not verify whether this project supports automated removal.',
      },
    });
    const findings = plan.recommendations.length + plan.deprecated.length + plan.security.length;
    if (findings === 0) {
      dispatchSmartCleanup({
        type: 'analysis-empty',
        requestId,
        message: 'No unused, deprecated, or security cleanup findings were detected.',
      });
      return;
    }
    const partialReasons: string[] = [];
    if (smartCleanupMetadata.phase === 'error') partialReasons.push('exact deprecation metadata was unavailable');
    if (smartCleanupMetadata.unavailablePackages.length > 0) {
      partialReasons.push(`exact metadata was unavailable for ${smartCleanupMetadata.unavailablePackages.length} packages`);
    }
    if (data.availability.advisories === 'off') partialReasons.push('security checks are turned off for this project');
    else if (data.availability.advisories !== 'complete') partialReasons.push('security data was unavailable');
    if (partialReasons.length > 0) {
      dispatchSmartCleanup({
        type: 'analysis-partial',
        requestId,
        plan,
        message: `Some checks are partial. ${partialReasons.map((reason) => reason.trim().replace(/\.?$/, '.')).join(' ')}`,
      });
    } else {
      dispatchSmartCleanup({ type: 'analysis-ready', requestId, plan });
    }
  }, [
    smartCleanupUsage,
    data,
    removalImpact,
    smartCleanupMetadata,
    smartCleanupOpen,
    smartCleanupState.phase,
    smartCleanupState.requestId,
  ]);

  useEffect(() => {
    if (!smartCleanupOpen || smartCleanupState.phase !== 'analyzing') return;
    const usageDone = smartCleanupUsage?.requestId === smartCleanupState.requestId;
    const removalDone = removalImpact.phase === 'done' || (
      usageDone && (smartCleanupUsage?.findings ?? []).every((finding) => finding.kind !== 'likely-unused')
    );
    dispatchSmartCleanup({
      type: 'analysis-progress',
      requestId: smartCleanupState.requestId ?? '',
      steps: [
        { id: 'usage', label: 'Checking project usage', status: usageDone ? 'complete' : 'running' },
        {
          id: 'removal-safety',
          label: 'Checking removal safety',
          status: removalDone ? 'complete' : usageDone ? 'running' : 'waiting',
        },
        {
          id: 'deprecation',
          label: 'Checking installed-version deprecations',
          status: smartCleanupMetadata.phase === 'done'
            ? 'complete'
            : smartCleanupMetadata.phase === 'error'
              ? 'unavailable'
              : 'running',
        },
      ],
    });
  }, [
    smartCleanupUsage,
    removalImpact.phase,
    smartCleanupMetadata.phase,
    smartCleanupOpen,
    smartCleanupState.phase,
    smartCleanupState.requestId,
  ]);

  const prepareSmartCleanup = useCallback((actionIds: readonly string[]) => {
    if (
      smartCleanupExecutionRef.current !== null ||
      data === undefined ||
      smartCleanupState.plan === null ||
      smartCleanupState.requestId === null ||
      actionIds.length === 0
    ) return;
    const byId = new Map(smartCleanupState.plan.recommendations.map((item) => [item.id, item]));
    const recommendations = actionIds.flatMap((id) => {
      const recommendation = byId.get(id);
      return recommendation === undefined ? [] : [recommendation];
    });
    if (recommendations.length !== actionIds.length) {
      dispatchSmartCleanup({ type: 'source-stale', message: 'The cleanup selection is no longer current. Analyze again.' });
      return;
    }
    const packages = recommendations.map((item) => item.packageName).sort((left, right) => left.localeCompare(right));
    const analyzed = removalImpact.phase === 'done' ? new Set(removalImpact.packages) : new Set<string>();
    if (removalImpact.phase !== 'done' || !packages.every((name) => analyzed.has(name))) {
      dispatchSmartCleanup({ type: 'source-stale', message: 'The cleanup selection is no longer covered by current removal evidence. Analyze again.' });
      return;
    }
    const removalRequestId = removalImpact.requestId;
    smartCleanupExecutionRef.current = {
      before: data,
      actionIds: [...actionIds],
      packages,
      analysisId: null,
      confirmed: false,
      requestId: smartCleanupState.requestId,
      removalRequestId,
    };
    const first = packages[0] ?? 'Smart Cleanup';
    activeRemoveRef.current = first;
    removeOriginRef.current = 'smart-cleanup';
    setActiveRemove(first);
    setActiveRemoveChanges(packages);
    setRemoveMatchTags(new Map());
    setRemoveAnalysis(null);
    setRemoveBusy(true);
    setRemoveOrigin('smart-cleanup');
    const request = requestIdentity.next();
    setRemovalRequest(request.id);
    vscode.postMessage({
      type: 'smart-cleanup-remove',
      request,
      requestId: smartCleanupState.requestId,
      packages,
      removalRequestId,
    });
  }, [data, removalImpact, setRemovalRequest, smartCleanupState]);

  const confirmSmartCleanup = useCallback((analysisId: string) => {
    const snapshot = smartCleanupExecutionRef.current;
    if (snapshot === null || snapshot.confirmed || snapshot.analysisId !== analysisId || removeAnalysis?.analysisId !== analysisId) return;
    // A snapshot can arrive before React renders the executing phase.
    snapshot.confirmed = true;
    setRemoveBusy(true);
    dispatchSmartCleanup({
      type: 'execution-started',
      currentLabel: 'Applying the reviewed cleanup actions…',
    });
    vscode.postMessage({
      type: 'confirm-remove',
      analysisId,
      ...confirmVerificationFields(removeAnalysis.verification, optInFor(analysisId)),
    });
  }, [removeAnalysis, optInFor]);

  const restoreSmartCleanup = useCallback((analysisId: string, location = 'result') => {
    if (openingUndoRef.current !== null) return;
    openingUndoRef.current = analysisId;
    setUndoError(null);
    setOpeningUndo(analysisId);
    undoFocus.current = { id: analysisId, location };
    vscode.postMessage({ type: 'restore-smart-cleanup', analysisId });
  }, []);

  const keepDependencyFromSmartCleanupConfirmation = useCallback((actionId: string) => {
    cancelSmartCleanupFinalCheck();
    dispatchSmartCleanup({ type: 'keep-dependency', actionId });
  }, [cancelSmartCleanupFinalCheck]);

  const backFromSmartCleanupConfirmation = useCallback(() => {
    cancelSmartCleanupFinalCheck();
    dispatchSmartCleanup({ type: 'back-to-review' });
  }, [cancelSmartCleanupFinalCheck]);
  // Disabled while an upgrade or removal is active: a manual refresh or
  // project switch mid-operation would race the scan (and, for a project
  // switch, a controller replacement) against a package.json/lockfile the
  // task is still writing to. The host rejects both too (see
  // DashboardPanel.handle), this just keeps the buttons from inviting a
  // click that can't do anything anyway.
  const remediationBusy = [...remediationByPackage.values()].some(
    (state) => state.phase === 'analyzing' || state.phase === 'applying'
  );
  const actionsDisabled =
    observationPending ||
    openingUndo !== null ||
    recoveryBlocked ||
    loading ||
    activeUpgrade !== null ||
    activeRemove !== null ||
    remediationBusy ||
    cleanupState.phase === 'analyzing';

  const retryRead = (read: PendingRead): void => {
    setUnavailableReads(previous => previous.filter(item => item !== read));
    const request = read.message;
    switch (request.type) {
      case 'ready': vscode.postMessage({ type: 'ready' }); break;
      case 'refresh': refresh(); break;
      case 'change-project': vscode.postMessage({ type: 'change-project' }); break;
      case 'load-upgrade-targets': retryUpgradeTargets(); break;
      case 'upgrade': requestUpgrade(request.package, request.target); break;
      case 'bulk-upgrade': requestBulkUpgrade(request.changes.map(change => ({ packageName: change.package, targetVersion: change.target, currentVersion: '', major: false }))); break;
      case 'bulk-remove': requestBulkRemove(request.changes.map(change => change.package), new Map(), manageRowRef.current === null ? 'dashboard' : 'manage-dependency'); break;
      case 'smart-cleanup-remove': {
        activeSmartCleanupRequestIdRef.current = request.requestId;
        prepareSmartCleanup(read.selection ?? []);
        break;
      }
      case 'analyze-remediation': requestAnalyzeRemediation(request.package); break;
      case 'retry-remediation':
        if (read.packageName !== undefined) {
          const packageName = read.packageName;
          setRemediationByPackage(previous => new Map(previous).set(packageName, { phase: 'analyzing', analysisId: request.analysisId }));
        }
        vscode.postMessage({ type: 'retry-remediation', analysisId: request.analysisId });
        break;
      case 'where-used': case 'reanalyze-usage': postUsageRequest('reanalyze-usage', request.package); break;
      case 'analyze-cleanup': case 'analyze-smart-cleanup-metadata':
        if ('requestId' in request && request.requestId !== undefined) beginSmartCleanupReview();
        else requestBulkAnalyzeCleanup();
        break;
      case 'analyze-removal-impact': requestAnalyzeRemovalImpact(request.packages); break;
      case 'retry-upgrade-enrichment': requestRetryUpgradeEnrichment(); break;
      case 'restore-smart-cleanup': restoreSmartCleanup(request.analysisId); break;
      case 'inspect-recovery': {
        const identity = requestIdentity.next();
        recoveryDiscoveryRequest.current = identity.id;
        setRecoveryDiscoveryUnavailable(null);
        vscode.postMessage({ ...request, request: identity });
        break;
      }
      default: break;
    }
  };
  const readNotice = unavailableReads.length === 0 ? null : <ReadRequestNotice reads={unavailableReads}
    retry={retryRead} close={read => setUnavailableReads(previous => previous.filter(item => item !== read))} />;

  const protocolBanner = protocolMismatch ? (
    <StatusBanner tone="error" className="banner--protocol" action={{ label: 'Show Log', onClick: requestShowLog }}>
      {UNHANDLED_HOST_MESSAGE_TEXT}{' '}
      <button className="button button--secondary" type="button"
        disabled={dependencyTask !== 'idle' || confirmBusy || removeBusy ||
          [...remediationByPackage.values()].some(state => state.phase === 'applying') || recovery?.state === 'running'}
        onClick={() => window.location.reload()}>Reload</button>
    </StatusBanner>
  ) : null;

  const unavailableReview = displayIssue === null ? null : <DisplayUnavailableReview state={displayIssue} close={closeUnavailableReview} check={checkUnavailableStatus} showLog={requestShowLog} />;

  if (recoveryVisible) {
    return <>{protocolBanner}{unavailableReview}{readNotice}<RecoveryScreen recovery={recovery} discoveryUnavailable={recoveryDiscoveryUnavailable} changesBlocked={protocolMismatch || displayBlocked} send={message => {
      const request = requestIdentity.next();
      recoveryDiscoveryRequest.current = message.type === 'inspect-recovery' ? request.id : null;
      setRecoveryDiscoveryUnavailable(null);
      vscode.postMessage({ ...message, request });
    }} close={() => { dismissUndoOpening(); setRecoveryOpen(false); }} /></>;
  }

  return (
    <DependencyChangeContext.Provider value={{ task: dependencyTask, blocked: recoveryBlocked, protocolMismatch, displayUnavailable: displayBlocked,
      message: recovery?.state === 'incomplete' ? `${RECOVERY_MESSAGES.incompleteReview} ${recovery.message}` : recovery?.message ?? RECOVERY_MESSAGES.blocked,
      retryDiscovery: recovery?.state === 'discovery-error', foreignBackup: recovery?.state === 'foreign', restoredRollback: recovery?.restoredRollback === true, openRecovery: () => { if (recovery?.state !== 'discovery-error') setRecoveryOpen(true); vscode.postMessage({ type: 'inspect-recovery' }); } }}>
    <ChangeResultContext.Provider value={{ analyze: refresh, analyzeDisabled: actionsDisabled, reveal: commandId => vscode.postMessage({ type: 'reveal-check-terminal', commandId }), terminals: checkTerminals }}>
    <UndoBackupContext.Provider value={{ entries: cleanupBackups, disabled: actionsDisabled, openingId: openingUndo, error: undoError, review: restoreSmartCleanup }}>
    <UpdateAdvisoryContext.Provider value={data?.availability.advisories === 'off' ? [] : data?.updateAdvisories ?? []}>
    <KevContext.Provider value={{ kev, ...kevOrdering, openEntry: finding => {
      vscode.postMessage({ type: 'open-kev-entry', package: finding.package, advisoryId: finding.advisoryId, path: [...finding.path] });
    } }}>
    <VerificationOptInContext.Provider value={verificationOptInStore}>
    <main className="dashboard">
      {unavailableReview}
      {manageRow === null && !bulkActionsOpen && !smartCleanupOpen && !(upgradeResult !== null && upgradeOrigin !== 'manage-dependency') && !(activeUpgrade !== null && upgradeOrigin !== 'manage-dependency') ? readNotice : null}
      <header className="dashboard__header">
        <div className="dashboard__identity">
          <span className="dashboard__mark" aria-hidden="true"><IconBrand /></span>
          <div className="dashboard__header-titles">
            <h1 className="dashboard__title" ref={dashboardHeading} tabIndex={-1}>Packageawy</h1>
            {data !== undefined ? (
              <p className="dashboard__project">
                <strong>{data.project.label}</strong>
                <span>Project dependencies, updates, and security</span>
              </p>
            ) : null}
          </div>
        </div>
        {data !== undefined ? <DependencySearch value={search} onChange={handleSearchChange} /> : null}
      </header>

      {observationCheckedAt ? <StatusBanner tone="info">{`Last checked at ${formatTime(observationCheckedAt)}. Refresh to check again.`}</StatusBanner> : null}
      {recoveryNotice ? <StatusBanner tone="info">{recoveryNotice}</StatusBanner> : null}
      {openingUndo !== null ? <StatusBanner tone="info" live="polite">Opening the backup...</StatusBanner> : null}
      {manageRow === null && !smartCleanupOpen && activeUpgrade === null && activeRemove === null ? <DependencyChangeStatus /> : null}
      {recovery?.state === 'running' && dependencyTask !== 'still-running' && manageRow === null && !smartCleanupOpen && activeUpgrade === null && activeRemove === null ? (
        <StatusBanner tone="info">{recovery.message}</StatusBanner>
      ) : null}
      {recoveryEntries.length > 1 ? recoveryEntries.map(entry => entry.classification === 'foreign' ? (
        <StatusBanner key={entry.id} tone="warning">
          {entry.label}: {RECOVERY_MESSAGES.foreign}
        </StatusBanner>
      ) : (
        <StatusBanner key={entry.id} tone="warning" action={{ label: recoveryActionLabel(entry.classification === 'restored-rollback'), onClick: () => { setRecovery(null); setRecoveryOpen(true); vscode.postMessage({ type: 'inspect-recovery', id: entry.id }); } }}>
          Saved recovery files: {entry.label}
        </StatusBanner>
      )) : null}
      {!smartCleanupOpen ? cleanupBackups.map(entry => (
        <section key={entry.analysisId} className="cleanup-undo" aria-label={`${keptChangeLabel(entry.operation)}: ${entry.label}`}>
          <span aria-hidden="true"><IconHistory /></span>
          <div><h2>{keptChangeLabel(entry.operation)}</h2><p>{entry.label}</p></div>
          <button type="button" className="button button--secondary" disabled={actionsDisabled}
            aria-busy={openingUndo === entry.analysisId}
            data-undo-id={entry.analysisId} data-undo-location="dashboard"
            onClick={() => restoreSmartCleanup(entry.analysisId, 'dashboard')}>{undoLabel(entry.operation)}</button>
          {undoError?.id === entry.analysisId ? <UndoChangeFeedback undoId={entry.analysisId} /> : null}
        </section>
      )) : null}
      {loading ? (
        <DependencyLoadingState
          stage={scanProgress?.stage}
          progress={
            scanProgress?.completed === undefined || scanProgress.total === undefined
              ? undefined
              : { completed: scanProgress.completed, total: scanProgress.total }
          }
        />
      ) : null}

      {protocolBanner}

      {runtimeErrorText !== null ? (
        <StatusBanner tone="error" action={{ label: 'Show Log', onClick: requestShowLog }}>
          {runtimeErrorText}
        </StatusBanner>
      ) : null}

      {message !== undefined && message.status === 'fatal-error' ? (
        <StatusBanner tone="error" action={{ label: 'Retry', onClick: refresh, icon: <IconRefresh /> }}>
          {message.error.message}
        </StatusBanner>
      ) : null}

      {/* Manage owns its upgrade error so the same failure is not shown twice. */}
      {upgradeError !== null && upgradeError.origin !== 'manage-dependency' && activeUpgrade === null ? (
        <StatusBanner
          tone="error"
          action={{ label: 'Refresh', onClick: refresh, disabled: actionsDisabled, icon: <IconRefresh /> }}
        >
          Couldn't upgrade {upgradeError.package}: {upgradeError.message}
        </StatusBanner>
      ) : null}

      {removeError !== null && removeOrigin !== 'manage-dependency' ? (
        <StatusBanner
          tone="error"
          action={{ label: 'Refresh', onClick: refresh, disabled: actionsDisabled, icon: <IconRefresh /> }}
        >
          Couldn't remove {removeError.package}: {removeError.message}
        </StatusBanner>
      ) : null}

      {remediationError !== null ? (
        <StatusBanner
          tone="error"
          action={{ label: 'Refresh', onClick: refresh, disabled: actionsDisabled, icon: <IconRefresh /> }}
        >
          Couldn't analyze remediation for {remediationError.package}: {remediationError.message}
        </StatusBanner>
      ) : null}

      {cleanupError !== null ? (
        <StatusBanner
          tone="error"
          action={{ label: 'Refresh', onClick: refresh, disabled: actionsDisabled, icon: <IconRefresh /> }}
        >
          Couldn't analyze dependency usage: {cleanupError}
        </StatusBanner>
      ) : null}

      {cleanupState.phase === 'analyzing' ? (
        <StatusBanner
          tone="info"
          icon={<IconRefresh className="banner__icon--spin" />}
          action={{ label: 'Cancel', onClick: requestCancelCleanup }}
        >
          Analyzing dependency usage
          {cleanupState.total > 0 ? ` (${cleanupState.scanned} of ${cleanupState.total} files checked)` : '…'}
        </StatusBanner>
      ) : null}

      {message !== undefined && 'data' in message ? (
        <Dashboard
          status={message.status}
          refreshStopped={refreshStopped}
          data={message.data}
          activeRemove={activeRemove}
          onOpenAdvisory={requestOpenAdvisory}
          search={search}
          onSearchChange={handleSearchChange}
          selectedFilter={selectedFilter}
          onSelectFilter={handleSelectFilter}
          dependencyType={dependencyType}
          onDependencyTypeChange={handleDependencyTypeChange}
          hygieneFilter={hygieneFilter}
          onHygieneFilterChange={handleHygieneFilterChange}
          sortState={sortState}
          onSort={handleSort}
          page={page}
          pageSize={pageSize}
          onPageChange={setPage}
          onPageSizeChange={handlePageSizeChange}
          canChangeProject={message.data.canChangeProject}
          onChangeProject={changeProject}
          onRefresh={refresh}
          actionsDisabled={actionsDisabled}
          cleanupFindings={cleanupFindings}
          cleanupAnalyzed={cleanupState.phase === 'done'}
          cleanupChecking={cleanupState.phase === 'analyzing'}
          onOpenSmartCleanup={startSmartCleanup}
          onOpenBulkActions={() => setBulkActionsOpen(true)}
          onOpenManage={openManageFromDashboard}
        />
      ) : null}

      {manageRow !== null && manageData !== undefined
        ? (() => {
            const row = manageDialogRow(manageRow, manageData.rows, manageRemoval) ?? heldUpgradeRow;
            if (row === undefined) return null;
            const heldRemoval = manageRemoval !== null && manageRemoval.row.name === row.name ? manageRemoval : null;
            const removalRunning = heldRemoval?.phase === 'running';
            const heldRowGone = !data?.rows.some((candidate) => candidate.name === row.name);
            const upgradeActive = upgradeOrigin === 'manage-dependency' && activeUpgrade === row.name;
            const removeActive =
              (removeOrigin === 'manage-dependency' && activeRemove === row.name) || pendingManageRemoval === row.name;
            const embeddedUpgradeCanYield = upgradeActive && analysis !== null && !confirmBusy;
            // Once an embedded removal analysis has finished, Upgrade review
            // becomes available again while the cached removal result remains
            // available on its own tab. Genuinely active work stays disabled.
            const embeddedRemovalCanYield = removeActive && removeAnalysis !== null && !removeBusy;
            // `actionsDisabled` treats every retained removal review as active
            // because it is also shared with dashboard-level controls. Inside
            // this same Manage workspace, completed read-only reviews may
            // coexist. Preserve every other global blocker and
            // keep actual removal/remediation work protected.
            const manageActionsDisabled =
              recoveryBlocked ||
              removalRunning ||
              heldRowGone ||
              loading ||
              (activeUpgrade !== null && !embeddedUpgradeCanYield) ||
              remediationBusy ||
              cleanupState.phase === 'analyzing' ||
              (activeRemove !== null && !embeddedRemovalCanYield);
            const manageUpgradeDisabled = observationPending ||
              recoveryBlocked ||
              removalRunning ||
              heldRowGone ||
              coreDataIncomplete ||
              loading ||
              cleanupState.phase === 'analyzing' ||
              remediationBusy ||
              confirmBusy ||
              removeBusy ||
              removalImpact.phase === 'analyzing' ||
              (activeRemove !== null && !embeddedRemovalCanYield) ||
              (activeUpgrade !== null && !upgradeActive);
            return (
              <ManageDependencyModal
                requestNotice={readNotice}
                row={row}
                allRows={manageData.rows}
                remediation={remediationByPackage.get(row.name)}
                onDismissRemediation={() => dismissRemediationResult(row.name)}
                removalImpact={removalImpact}
                usage={usageByPackage.get(row.name)}
                hygieneFindings={allHygieneFindings}
                activeTab={manageTab}
                onChangeTab={setManageTab}
                actionsDisabled={manageActionsDisabled}
                upgradeDisabled={manageUpgradeDisabled}
                updateResolutionAvailable={!manageData.availability.unavailableUpdatePackages.includes(row.name)}
                workspaceRootOutsideFolder={manageData.workspaceRootOutsideFolder}
                packageManagerReadOnlyReason={manageData.otherPackageManager === undefined ? undefined : manageData.readOnlyReason}
                advisoriesAvailable={manageData.availability.advisories === 'complete'}
                advisoriesOff={manageData.availability.advisories === 'off'}
                blockClose={
                  removalRunning ||
                  removalImpact.phase === 'analyzing' ||
                  confirmBusy ||
                  removeBusy ||
                  remediationByPackage.get(row.name)?.phase === 'applying'
                }
                upgradeResult={upgradeResult?.package === row.name ? upgradeResult : null}
                upgradeEnrichment={upgradeResult?.package === row.name ? upgradeEnrichment : null}
                upgrade={{
                  targetVersion: selectedManageTarget,
                  targetState: upgradeTargetState,
                  active: upgradeActive,
                  analysis: upgradeActive ? analysis : null,
                  sections: upgradeActive ? analysisSections : WAITING_UPGRADE_ANALYSIS_SECTIONS,
                  hardStale: upgradeActive && hardStaleAnalysisId !== null && hardStaleAnalysisId === analysis?.analysisId,
                  busy: confirmBusy,
                  error:
                    upgradeError?.origin === 'manage-dependency' && upgradeError.package === row.name
                      ? upgradeError.message
                      : null,
                  confirmRefreshing: upgradeError?.origin === 'manage-dependency' && upgradeError.package === row.name &&
                    upgradeError.code === UPGRADE_CONFIRM_REFRESHING.code,
                  onAnalyze: (target) => requestUpgradeFromManage(row.name, target),
                  onTargetChange: (target) => changeManageUpgradeTarget(row.name, target),
                  onConfirm: requestConfirmUpgrade,
                  onUseSmartPlan: requestUseSmartPlan,
                  onCancel: requestCancelUpgrade,
                  onConfigureVerification: requestConfigureVerification,
                  onRefresh: () => {
                    if (selectedManageTarget !== null) {
                      requestRefreshUpgradeAnalysis(row.name, selectedManageTarget);
                    }
                  },
                  onRetryTargets: retryUpgradeTargets,
                  onRefreshDashboard: refresh,
                  // The dashboard's own Refresh rule, not the upgrade actions' rule: an
                  // incomplete scan disables upgrades, and Refresh is how it is fixed.
                  refreshDisabled: actionsDisabled,
                }}
                removal={{
                  active: removeActive,
                  analysis: removeActive ? removeAnalysis : null,
                  busy: removeBusy,
                  error:
                    removeOrigin === 'manage-dependency' && removeError?.package === row.name
                      ? { code: removeError.code, message: removeError.message }
                      : null,
                  onAnalyze: () => requestRemoveFromManage(row.name),
                  onConfirm: requestConfirmRemove,
                  onConfigureVerification: requestConfigureVerification,
                }}
                removalRun={
                  heldRemoval === null
                    ? null
                    : heldRemoval.phase === 'result' && heldRemoval.result !== null
                      ? { phase: 'result', result: heldRemoval.result }
                      : heldRemoval.phase === 'error' && heldRemoval.error !== null
                        ? { phase: 'error', error: heldRemoval.error, ...(heldRemoval.failureDetails === undefined ? {} : { details: heldRemoval.failureDetails }) }
                        : { phase: 'running', progress: heldRemoval.progress }
                }
                onAnalyzeRemediation={requestAnalyzeRemediation}
                onReviewRemediation={reviewRemediation}
                onApplyRemediation={requestApplyRemediation}
                onCancelRemediation={requestCancelRemediation}
                onRetryRemediation={requestRetryRemediation}
                onOpenAdvisory={requestOpenAdvisory}
                onReanalyzeUsage={requestReanalyzeUsage}
                onOpenUsageReference={requestOpenUsageReference}
                onRetryUpgradeEnrichment={requestRetryUpgradeEnrichment}
                now={minuteClock}
                onClose={closeManage}
                closeLabel={!smartCleanupDrilldownRef.current ? 'Close' : 'Back to Smart Cleanup'}
              />
            );
          })()
        : null}

      {bulkActionsOpen && data !== undefined ? (
        <ManageDependenciesModal
          requestNotice={readNotice}
          rows={data.rows}
          hygieneFindings={allHygieneFindings}
          initialCriteria={criteriaFromDashboardFilters(hygieneFilter, dependencyType)}
          cleanupBusy={cleanupState.phase === 'analyzing'}
          onRecheckHealth={requestBulkAnalyzeCleanup}
          onBulkUpgrade={requestBulkUpgrade}
          onBulkRemove={requestBulkRemove}
          removalImpact={removalImpact}
          onAnalyzeRemovalImpact={requestAnalyzeRemovalImpact}
          onCancelRemovalImpact={requestCancelRemovalImpact}
          onClose={() => {
            if (removalImpact.phase === 'analyzing') requestCancelRemovalImpact();
            pendingRequests.retireWhere(read => ['cleanup', 'removal-impact'].includes(read.context.family));
            setUnavailableReads([]);
            setBulkActionsOpen(false);
          }}
        />
      ) : null}

      {smartCleanupOpen ? (
        <SmartCleanupWorkspace
          requestNotice={readNotice}
          state={smartCleanupState}
          dispatch={dispatchSmartCleanup}
          onClose={closeSmartCleanup}
          onAnalyze={startSmartCleanup}
          dashboardRefreshing={message?.status === 'stale' && !refreshStopped}
          onCancelAnalysis={closeSmartCleanup}
          removalPreflight={removeOrigin === 'smart-cleanup' ? removeAnalysis : null}
          preflightBusy={removeOrigin === 'smart-cleanup' && removeBusy}
          onPrepareRemoval={prepareSmartCleanup}
          onConfirmRemoval={confirmSmartCleanup}
          onRestoreFiles={restoreSmartCleanup}
          onKeepDependency={keepDependencyFromSmartCleanupConfirmation}
          onBackToReview={backFromSmartCleanupConfirmation}
          onOpenDependencyReview={openDependencyReviewFromSmartCleanup}
          reviewEvidenceRefreshing={smartCleanupState.phase !== 'analyzing' && removalImpact.phase === 'analyzing'}
        />
      ) : null}

      {standaloneRemoval !== null ? <RemovalChangeResultModal outcome={standaloneRemoval} onClose={closeStandaloneRemoval} /> : null}

      {upgradeResult !== null && upgradeOrigin !== 'manage-dependency' ? <ChangeResultModal requestNotice={readNotice} result={upgradeResult} enrichment={upgradeEnrichment} onClose={closeStandaloneResult} /> : null}

      {activeUpgrade !== null && activeTarget !== null && upgradeOrigin !== 'manage-dependency' ? (
        <UpgradeAnalysisModal
          requestNotice={readNotice}
          packageName={activeUpgrade}
          targetVersion={activeTarget}
          currentVersion={data?.rows.find((row) => row.name === activeUpgrade)?.current ?? activeUpgradeChanges[0]?.currentVersion ?? 'Unknown'}
          error={upgradeError?.origin !== 'manage-dependency' ? upgradeError?.message ?? null : null}
          confirmRefreshing={upgradeError?.origin !== 'manage-dependency' && upgradeError?.code === UPGRADE_CONFIRM_REFRESHING.code}
          analysis={analysis}
          pendingChanges={activeUpgradeChanges}
          publisherLtsByPackage={publisherLtsByPackage}
          busy={confirmBusy}
          hardStale={hardStaleAnalysisId !== null && hardStaleAnalysisId === analysis?.analysisId}
          now={minuteClock}
          onConfirm={requestConfirmUpgrade}
          onUseSmartPlan={requestUseSmartPlan}
          onCancel={requestCancelUpgrade}
          onRefresh={() => {
            const changes = [...activeUpgradeChanges];
            if (activeUpgradeRef.current !== null || analysisIdRef.current !== null) requestCancelUpgrade();
            requestBulkUpgrade(changes);
          }}
          onConfigureVerification={requestConfigureVerification}
          onOpenAdvisory={requestOpenAdvisory}
          onOpenUsageReference={requestOpenUsageReference}
          advisoriesOff={data?.availability.advisories === 'off'}
        />
      ) : null}

      {activeRemove !== null && removeOrigin !== 'manage-dependency' && removeOrigin !== 'smart-cleanup' ? (
        <RemoveAnalysisModal
          packages={activeRemoveChanges}
          analysis={removeAnalysis}
          matchTags={removeMatchTags}
          busy={removeBusy}
          onConfirm={requestConfirmRemove}
          onCancel={requestCancelRemove}
          onConfigureVerification={requestConfigureVerification}
        />
      ) : null}
    </main>
    </VerificationOptInContext.Provider>
    </KevContext.Provider>
    </UpdateAdvisoryContext.Provider>
    </UndoBackupContext.Provider>
    </ChangeResultContext.Provider>
    </DependencyChangeContext.Provider>
  );
}

function Dashboard({
  status,
  refreshStopped,
  data,
  activeRemove,
  onOpenAdvisory,
  search,
  onSearchChange,
  selectedFilter,
  onSelectFilter,
  dependencyType,
  onDependencyTypeChange,
  hygieneFilter,
  onHygieneFilterChange,
  sortState,
  onSort,
  page,
  pageSize,
  onPageChange,
  onPageSizeChange,
  canChangeProject,
  onChangeProject,
  onRefresh,
  actionsDisabled,
  cleanupFindings,
  cleanupAnalyzed,
  cleanupChecking,
  onOpenSmartCleanup,
  onOpenBulkActions,
  onOpenManage,
}: {
  status: 'empty' | 'ready' | 'stale' | 'partial-error';
  /** A stale view whose refresh stopped after an internal error: still stale, no longer refreshing. */
  refreshStopped: boolean;
  data: DashboardData;
  /** Non-null while a coordinated removal holds the panel-wide lock: disables the bulk "Manage dependencies" entry point the same way a stale scan does. */
  activeRemove: string | null;
  onOpenAdvisory: (packageName: string, advisoryId: string | number, path: string[], reference?: string) => void;
  search: string;
  onSearchChange: (value: string) => void;
  selectedFilter: SummaryFilterId;
  onSelectFilter: (filter: SummaryFilterId) => void;
  dependencyType: DependencyTypeFilterValue;
  onDependencyTypeChange: (value: DependencyTypeFilterValue) => void;
  hygieneFilter: HygieneFilterId;
  onHygieneFilterChange: (value: HygieneFilterId) => void;
  sortState: TableSortState;
  onSort: (column: SortColumn) => void;
  page: number;
  pageSize: PageSize;
  onPageChange: (page: number) => void;
  onPageSizeChange: (size: PageSize) => void;
  canChangeProject: boolean;
  onChangeProject: () => void;
  onRefresh: () => void;
  actionsDisabled: boolean;
  /** Likely-unused findings from the last completed "Analyze cleanup" run this session. See App.tsx. */
  cleanupFindings: readonly DependencyFinding[];
  cleanupAnalyzed: boolean;
  /** The usage scan behind the likely-unused count is running. */
  cleanupChecking: boolean;
  onOpenSmartCleanup: () => void;
  onOpenBulkActions: () => void;
  onOpenManage: (packageName: string) => void;
}): ReactElement {
  // Availability is independent of freshness: a stale degraded snapshot must
  // say both "refreshing" and which facts are unavailable. Status precedence
  // on the wire must never hide the latter.
  const degraded = partialResultsText(data);
  const readOnlyReason = dashboardReadOnlyReason(data);
  // Only a convenience: the host independently rejects any upgrade request
  // against stale/revalidating data regardless of what this webview shows
  // (DashboardController.isEligible/beginRevalidation). This just keeps a
  // button from inviting a click the host is about to refuse anyway.
  // Structural/manual revalidation announces `stale` with whatever was
  // already on screen, so this single check covers the interval in which
  // mutation authority has been revoked. Cache-age-only refreshes remain
  // `ready`. The post-upgrade targeted path sets `stale` once because its
  // local facts are fresh while registry/security fields are still being
  // enriched.
  // Also disabled while a removal holds the shared panel-wide lock: the
  // same "the host would refuse this anyway" reasoning as `stale` above.
  const upgradesDisabled =
    status === 'stale' ||
    activeRemove !== null ||
    !updatesSettled(data.availability) ||
    !advisoryFactsSettled(data);

  const { kev, order: kevOrder, lateAttention } = useContext(KevContext);
  const matches = kev?.matches;
  const metrics = useMemo(() => summaryMetrics(data.rows, matches), [data.rows, matches]);
  const unavailableUpdatePackages = useMemo(
    () => new Set(data.availability.unavailableUpdatePackages),
    [data.availability.unavailableUpdatePackages]
  );
  const signInHosts = useMemo(() => signInHostsByPackage(data.availability), [data.availability]);

  const hygieneFindings = useMemo(
    () => [...data.hygieneFindings, ...cleanupFindings],
    [data.hygieneFindings, cleanupFindings]
  );
  // Faceted against each other: the Type filter's selection is
  // deliberately excluded when computing Finding's counts. Production and
  // Dev remain contextual to the active Finding filter, while All is the
  // stable project-wide dependency total: changing a hygiene filter must not
  // make the meaning of "All" shift underneath the user. The matching-results
  // status below communicates the narrowed table size instead. The summary-
  // card filter and search are deliberately left out of these counts: those
  // are global/transient, not part of this pair's AND relationship.
  const findingCounts = useMemo(
    () => hygieneFilterCounts(data.rows.filter(dependencyTypeFilterPredicate(dependencyType)), hygieneFindings),
    [data.rows, dependencyType, hygieneFindings]
  );
  const typeCounts = useMemo(
    () => {
      const contextualCounts = dependencyTypeFilterCounts(
        data.rows.filter(hygieneFilterPredicate(hygieneFilter, hygieneFindings))
      );
      return { ...contextualCounts, all: data.rows.length };
    },
    [data.rows, hygieneFilter, hygieneFindings]
  );

  const query = search.trim().toLowerCase();
  const filteredRows = useMemo(() => {
    const matchesCard = summaryFilterPredicate(selectedFilter, kevOrder);
    const matchesType = dependencyTypeFilterPredicate(dependencyType);
    const matchesHygiene = hygieneFilterPredicate(hygieneFilter, hygieneFindings);
    const late = new Set(selectedFilter === 'attention' ? lateAttention : []);
    const rows = data.rows.filter(
      (row) =>
        (matchesCard(row) || late.has(row.name)) &&
        matchesType(row) &&
        matchesHygiene(row) &&
        dependencyRowMatchesSearch(row, query)
    );
    const ordered = sortRows(rows.filter(matchesCard), sortState, selectedFilter, kevOrder);
    if (late.size === 0) return ordered;
    const added = new Map(rows.filter(row => !matchesCard(row)).map(row => [row.name, row]));
    return [...ordered, ...[...late].flatMap(name => added.get(name) ?? [])];
  }, [data.rows, selectedFilter, dependencyType, hygieneFilter, hygieneFindings, query, sortState, kevOrder, lateAttention]);

  const pageResult = useMemo(
    () => paginate(filteredRows, page, pageSize),
    [filteredRows, page, pageSize]
  );

  return (
    <>
      {status === 'stale' && refreshStopped ? (
        <p className="stale-status">
          <IconRefresh className="stale-status__icon stale-status__icon--static" />
          Showing cached results from {formatTime(data.generatedAt)} · Refresh did not finish
        </p>
      ) : status === 'stale' ? (
        <p className="stale-status">
          <IconRefresh className="stale-status__icon" />
          Showing cached results from {formatTime(data.generatedAt)} · Refreshing…
        </p>
      ) : null}

      {/* A degraded slice of the data still renders the table: hiding every
          column because one is missing is worse than showing what we have. */}
      {degraded === null ? null : (
        <StatusBanner
          tone="warning"
          action={{ label: 'Refresh', onClick: onRefresh, disabled: actionsDisabled, icon: <IconRefresh /> }}
        >
          Showing partial results: {degraded}
        </StatusBanner>
      )}

      <RegistrySignInBanners groups={data.availability.signInRequired} />

      {data.availability.advisories === 'off' ? (
        <StatusBanner
          tone="info"
          action={{ label: 'Open setting', onClick: requestConfigureAdvisoryCheck, icon: <IconSliders /> }}
        >
          {ADVISORY_CHECK_OFF_TEXT}.
        </StatusBanner>
      ) : null}

      {readOnlyReason === undefined ? null : (
        <StatusBanner tone="info">{readOnlyReason}</StatusBanner>
      )}

      {status === 'empty' ? (
        <DependencyEmptyState
          icon="package"
          title="No dependencies found"
          detail="This project doesn't declare any dependencies yet."
        />
      ) : (
        <>
          <section className="dashboard__overview" aria-labelledby="dashboard-overview-title">
            <div className="dashboard__section-heading">
              <div>
                <h2 id="dashboard-overview-title">Project health</h2>
                <p>Select a signal to focus the dependency inventory.</p>
              </div>
              <span className="dashboard__snapshot">Updated {formatTime(data.generatedAt)}</span>
            </div>
            <SummaryCards
              metrics={metrics}
              availability={data.availability}
              selected={selectedFilter}
              onSelect={onSelectFilter}
            />
          </section>

          <section className="dashboard__inventory" aria-labelledby="dashboard-inventory-title">
            <div className="dashboard__inventory-heading">
              <div>
                <h2 id="dashboard-inventory-title">Dependency inventory</h2>
                <p className="dashboard__matching-results" aria-live="polite">
                  {filteredRows.length === data.rows.length
                    ? dependencyCountLabel(data.rows.length)
                    : `${filteredRows.length} of ${dependencyCountLabel(data.rows.length)} match the current filters`}
                </p>
              </div>
            </div>

            <DashboardToolbar
              canChangeProject={canChangeProject}
              onChangeProject={onChangeProject}
              onRefresh={onRefresh}
              disabled={actionsDisabled}
              refreshing={status === 'stale' && !refreshStopped}
              trailingActions={
                <div className="toolbar__analysis-actions">
                  <button
                    className="button button--primary"
                    type="button"
                    onClick={onOpenSmartCleanup}
                    disabled={actionsDisabled || upgradesDisabled}
                    title="Find evidence-backed cleanup opportunities and remove approved unused dependencies"
                  >
                    <IconBroom />
                    Smart Cleanup
                  </button>
                  <button
                    className="button button--secondary"
                    type="button"
                    onClick={onOpenBulkActions}
                    disabled={actionsDisabled || upgradesDisabled || data.readOnlyReason !== undefined}
                    title="Upgrade, remove, or check multiple dependencies at once"
                  >
                    <IconListChecks />
                    Manage dependencies
                  </button>
                </div>
              }
            >
              <div className="dashboard__filter">
                <span>Dependency type</span>
                <DependencyTypeFilter value={dependencyType} counts={typeCounts} onChange={onDependencyTypeChange} />
              </div>
              <div className="dashboard__filter">
                <span>Findings</span>
                <HygieneFilter
                  value={hygieneFilter}
                  likelyUnusedCount={cleanupAnalyzed
                    ? findingCounts['likely-unused']
                    : cleanupChecking ? 'checking' : null}
                  onChange={onHygieneFilterChange}
                />
              </div>
            </DashboardToolbar>

            {filteredRows.length === 0 ? (
              query !== '' ? (
                <DependencyEmptyState
                  icon="search"
                  title={`No dependencies match "${search.trim()}"`}
                  detail="Try another package name, vulnerability ID, dependency path, or clear the search."
                  onClearSearch={() => {
                    onSearchChange('');
                  }}
                />
              ) : (
                <DependencyEmptyState
                  icon="filter"
                  title={filterEmptyStateTitle(
                    selectedFilter,
                    dependencyType,
                    hygieneFilter,
                    cleanupAnalyzed
                  )}
                  detail="Nothing matches this filter."
                />
              )
            ) : (
              <>
                <PackageTable
                  rows={pageResult.pageRows}
                  unavailableUpdatePackages={unavailableUpdatePackages}
                  signInHosts={signInHosts}
                  advisoriesAvailable={data.availability.advisories === 'complete' || data.availability.advisories === 'partial'}
                  advisoriesOff={data.availability.advisories === 'off'}
                  searchQuery={search}
                  onOpenAdvisory={onOpenAdvisory}
                  sortState={sortState}
                  onSort={onSort}
                  hygieneFindings={hygieneFindings}
                  onOpenManage={onOpenManage}
                />
                <Pagination
                  currentPage={pageResult.currentPage}
                  totalPages={pageResult.totalPages}
                  totalRows={pageResult.totalRows}
                  pageSize={pageSize}
                  onPageChange={onPageChange}
                  onPageSizeChange={onPageSizeChange}
                />
              </>
            )}
          </section>
        </>
      )}

      <p className="dashboard__footer">
        {dependencyCountLabel(data.rows.length)} • Updated {formatTime(data.generatedAt)}
        <span className="dashboard__build-stamp" title="Confirms which build of the extension is currently loaded">
          {' '}• v{data.extensionVersion} · built {formatTime(data.builtAt)}
        </span>
      </p>
    </>
  );
}
