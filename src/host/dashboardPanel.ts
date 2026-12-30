import { logRequestTrace, safeTraceId } from './requestTrace.js';
import { traceRequest, shareRequest, joinRequest } from './requestContext.js';
import { dashboardError } from './dashboardError.js';
import { isExpectedFsError, isFsError } from './expectedFsError.js';
/**
 * The dashboard session behind the webview: lifecycle, the message boundary,
 * and watcher/reload wiring.
 *
 * One panel at a time, following the create-or-reveal pattern from VS Code's
 * own webview sample. Scan decisions live in DashboardController and upgrade
 * lifecycle decisions live in UpgradeAssistantCoordinator. The view itself
 * (HTML, CSP, resource roots) belongs to the platform glue that creates the
 * WebviewChannel. See platform/vscode/dashboardWebview.ts.
 *
 * SECURITY: every inbound message goes through isWebviewToHostMessage before
 * it is acted on. A webview is a separate security context. A message
 * arriving on this channel is not proof that we sent it.
 *
 * Project selection adds a second rule of the same shape: the webview can only ever ask to
 * open the project picker (`change-project`, no payload): it never names or
 * chooses a project. Discovery, labelling, and selection are entirely
 * host-owned (projectResolution.ts / projectPicker.ts). Nothing the webview
 * sends can select a candidate outside what this panel itself discovered.
 */

import { randomBytes } from 'node:crypto';
import { dashboardProjectId } from './projectIdentity.js';
import * as path from 'node:path';

import { ResolvedNpmAuditRunner } from './npmAuditRunner.js';
import { BranchChangeCoordinator, realBranchTimerScheduler } from './branchChangeCoordinator.js';
import { realTimerScheduler, BackgroundRefreshTimer } from '../core/cache/backgroundRefreshTimer.js';
import type { FileChangeKind } from '../core/cache/fileChangeCoordinator.js';
import { FileChangeCoordinator } from '../core/cache/fileChangeCoordinator.js';
import { DEFAULT_TTL_MINUTES, effectiveTtlMinutes } from '../core/cache/freshness.js';
import { deriveProjectCacheKey } from '../core/cache/keys.js';
import { computeSourceFingerprint, sourceFingerprintsMatch } from '../core/cache/sourceFingerprint.js';
import { PersistentEtagStore } from '../core/cache/persistentEtagStore.js';
import { PersistentProjectCacheStore } from '../core/cache/projectCacheStore.js';
import { isSameProjectReload, projectCandidateLabel } from '../core/workspace/scan.js';
import { NodeHttpClient } from '../core/registry/http.js';
import type { PerformanceRecorder } from '../core/performance/measurement.js';
import { createPerformanceSession } from '../core/performance/measurement.js';
import { DashboardController, PUBLIC_ADVISORY_CHECK_SETTING } from './dashboardController.js';
import type { BackgroundRefreshOutcome, MessageSink } from './dashboardController.js';
import type { BuildInfo } from './dashboardData.js';
import { DashboardKev } from './dashboardKev.js';
import type { ReloadSource } from './fileChangeReload.js';
import { reloadControllerFromDisk } from './fileChangeReload.js';
import { OPEN_MANIFEST_BUSY_MESSAGE, OPEN_MANIFEST_UNAVAILABLE_MESSAGE, findProjectForManifest } from './openManifestTarget.js';
import { pickProject } from './projectPicker.js';
import type { DiscoveredProject, ResolvedProject } from './projectResolution.js';
import { discoverProjects, loadProject } from './projectResolution.js';
import { targetFingerprintField } from './mutationTarget.js';
import { CancellationTokenSource } from './platform/cancellation.js';
import type { Disposable, HostPlatform, WebviewChannel } from './platform/hostPlatform.js';
import { reconcileProjectCandidates } from './projectReconciliation.js';
import { UpgradeAssistantCoordinator } from './upgradeAssistantCoordinator.js';
import { canRetryMutationEnrichment, classifyMutationEnrichmentStart } from './upgradeAssistantOutcome.js';
import { UsageAnalysisCoordinator } from './usage/usageCoordinator.js';
import { SmartCleanupMetadataCoordinator } from './smartCleanupMetadataCoordinator.js';
import type { SmartCleanupFinalRefreshEvidence } from './smartCleanupCompletionReport.js';
import { shouldInvalidateSourceEvidence, watchSourceEvidenceFiles } from './usage/sourceEvidenceFiles.js';
import type { HostToWebviewMessage, ProtocolError, SelectedProjectInfo } from './webviewProtocol.js';
import type { WebviewToHostMessage } from './webviewProtocol.js';
import { isChangeStartingMessage, isWebviewToHostMessage } from './webviewProtocol.js';
import { INTERNAL_REQUEST_FAILURE_TEXT, RUNTIME_ERROR_CODE, RUNTIME_ERROR_TEXT, runtimeFailureLine } from '../core/diagnostics.js';
import type { RuntimeFailureContext } from '../core/diagnostics.js';
import { fireAndForget } from '../core/fireAndForget.js';
import { failedRequestSettlement } from './failedRequestSettlement.js';
import { RequestDelivery, requestHistory, settleOperation, withoutRequest } from './requestContext.js';
import { isOperationRequest, REQUEST_FAMILIES } from './webviewProtocol.js';
import { DashboardObservation } from './dashboardObservation.js';
import { displayBeforeObservation } from './displayBeforeObservation.js';

import { QueuedObservationActions } from './queuedObservationActions.js';
import { canonicalProjectRoot } from './projectMutationLock.js';

/** Spec's fixed background-refresh cadence: independent of the configurable `cacheTtlMinutes`, which only decides whether a given tick actually needs to do anything (see DashboardController.needsBackgroundRefresh). */
const BACKGROUND_REFRESH_INTERVAL_MS = 30 * 60_000;
/** Coalesces a burst of filesystem events (e.g. an editor's atomic save, which can fire delete+create in quick succession) into a single invalidation + rescan. */
const FILE_EVENT_DEBOUNCE_MS = 300;
/** Give the first snapshot time to paint, but do not depend on a responsive webview. */
const RECOVERY_PAINT_WAIT_MS = 2_000;
const RECOVERY_INSPECTION_MAX_ATTEMPTS = 3;
const RECOVERY_INSPECTION_RETRY_MS = 250;
const MAX_INTEGRATION_TEST_MESSAGES = 160;

type DashboardViewStatus = 'loading' | 'empty' | 'ready' | 'stale' | 'partial-error' | 'fatal-error';
const DASHBOARD_VIEW_STATUSES: ReadonlySet<string> = new Set<DashboardViewStatus>([
  'loading', 'empty', 'ready', 'stale', 'partial-error', 'fatal-error',
]);

export type DashboardPanelIntegrationTestEvent = {
  sequence: number;
  at: number;
} & (
  | { direction: 'outbound'; message: HostToWebviewMessage }
  | { direction: 'inbound'; message: Extract<WebviewToHostMessage, { type: 'rendered' }> }
);

export interface DashboardPanelOptions {
  extensionVersion: string;
  /** Enables the integration test seam below. Never true for a normal session. */
  integrationTestMode: boolean;
  /** Timestamp captured when the platform creates the panel. */
  createdAt?: number;
  /** Absolute path of a package.json to select on first load instead of asking. */
  initialManifestPath?: string;
  speculativeStartup?: boolean;
  clock?: import('./branchChangeCoordinator.js').BranchTimerScheduler;
}

export interface DashboardPanelIntegrationTestSnapshot {
  open: boolean;
  disposed: boolean;
  panelId: string | null;
  panelCreatedAt: number | null;
  selectedManifestPath: string | null;
  packageManager: 'npm' | 'pnpm' | null;
  sourceEventGeneration: number;
  hasCurrentResult: boolean;
  observationPending: boolean;
  messages: readonly DashboardPanelIntegrationTestEvent[];
}

function toProjectInfo(candidate: DiscoveredProject): SelectedProjectInfo {
  // candidate.id includes the workspace folder URI, so the webview only gets a hash of it.
  const id = dashboardProjectId(candidate.id);
  return { id, label: projectCandidateLabel(candidate), manifestPath: candidate.manifestPath };
}

export class DashboardPanel {
  private static current: DashboardPanel | undefined;

  private readonly platform: HostPlatform;
  private readonly channel: WebviewChannel;
  private readonly sink: MessageSink;
  private readonly requests: RequestDelivery = new RequestDelivery(
    () => this.selectedProject === undefined ? 'unselected' : toProjectInfo(this.selectedProject).id,
    () => this.currentAdmission(), requestHistory, message => this.sink.postMessage(message), line => this.platform.log?.(line)
  );
  private readonly integrationTestMode: boolean;
  private readonly createdAt: number;
  private readonly integrationTestPanelId = randomBytes(8).toString('hex');
  private readonly integrationTestMessages: DashboardPanelIntegrationTestEvent[] = [];
  private integrationTestMessageSequence = 0;
  private selectedPackageManager: 'npm' | 'pnpm' | null = null;
  private controller: DashboardController | undefined;
  /** In-flight or completed project resolution, dropped on failure so a retry re-runs it. */
  private pending: Promise<DashboardController | undefined> | undefined;
  /** Owns preflight, confirmation, transaction, verification, and completion. */
  private readonly upgradeCoordinator: UpgradeAssistantCoordinator;
  /** Owns on-demand "Where is this used?" / "Analyze cleanup" usage analysis. See src/host/usage/usageCoordinator.ts. */
  private readonly usageCoordinator: UsageAnalysisCoordinator;
  /** Lazy exact-version metadata used only while the Smart Cleanup workspace is open. */
  private readonly smartCleanupMetadataCoordinator: SmartCleanupMetadataCoordinator;
  /**
   * Shared across every controller this panel ever builds (initial open and
   * every reload) so ETag caching survives a reload, only the project
   * snapshot (root/manifestText/lockfileText/lockfilePath/registry/cacheKey)
   * is per-controller. `etagStore`/`projectCacheStore` are the persisted
   * stores: the platform's cache store (files in VS Code global storage,
   * globalState elsewhere) and workspaceState respectively (see the file header on
   * the split): constructed once per panel and disposed once in
   * onDidDispose, exactly like `httpClient`/`auditRunner` already were.
   */
  private readonly httpClient = new NodeHttpClient();
  private readonly etagStore: PersistentEtagStore;
  private readonly kev: DashboardKev;
  private readonly projectCacheStore: PersistentProjectCacheStore;
  private readonly auditRunner = new ResolvedNpmAuditRunner();
  private readonly backgroundTimer: BackgroundRefreshTimer;
  private readonly advisorySettingSubscription: Disposable;
  /** Computed once at construction: the same value for every controller/reload this panel session ever builds. See DashboardData's doc for why this exists (confirming a dev's rebuild actually loaded). */
  private readonly buildInfo: BuildInfo;
  /** Set once onDidDispose fires, so an async continuation mid-flight can bail before posting into a gone webview. */
  private disposed = false;
  /**
   * Set by the first internal error caught at an entry point. From then on
   * the host refuses new changes, read-only messages keep working, and the
   * banner stays until the panel closes. A new panel starts without it.
   */
  private runtimeFailed = false;
  private protocolMismatch = false;
  /** Set once with runtimeFailed. Watchers, timers and scheduled scans stay off for this panel's life. */
  private backgroundStopped = false;
  private advisorySettingRefreshPending = false;
  /** What the webview's main view last received, so a failed load or refresh can be ended without dropping rows. */
  private shownDashboardStatus: DashboardViewStatus | undefined;
  /** The candidate a plain refresh (or a post-upgrade reload) re-reads: set on selection, untouched by refresh itself. */
  private selectedProject: DiscoveredProject | undefined;
  /**
   * How many candidates the most recent discovery found: drives
   * `canChangeProject`. Only re-discovery (initial load, or an explicit
   * "change project") updates this. A plain refresh reuses it, since
   * refresh's job is re-reading the selected project, not re-scanning the
   * whole workspace for new ones.
   */
  private candidateCount = 0;
  private requestedManifestPath: string | undefined;
  private webviewReady = false;
  private deliveryReady = false;
  private recoverySnapshotDelivered = false;
  private recoveryInspectionPending = false;
  private recoveryInspectionScheduled = false;
  private recoveryInspectionAttempts = 0;
  private recoveryInspectionImmediate: NodeJS.Immediate | undefined;
  private recoveryInspectionTimer: NodeJS.Timeout | undefined;
  private readonly speculativeStartup: boolean;
  private startupGeneration = 0;
  private startup: {
    generation: number;
    preparation: Promise<void>;
    candidate?: DiscoveredProject;
    controller?: DashboardController;
    error?: ProtocolError;
  } | undefined;
  private automaticUsageReleased = false;
  private automaticUsagePending = false;
  private automaticUsageForce = false;
  /** Incremented at the start of every `reloadAndScan` call. See that method's doc comment for the race it closes. */
  private reloadGeneration = 0;
  private projectSelectionRevision = 0;

  private readonly timers: import('./branchChangeCoordinator.js').BranchTimerScheduler;
  private readonly queuedActions = new QueuedObservationActions();
  private observationStatusSent = false;
  private readonly observation = new DashboardObservation({
    clock: { setTimeout: (fn, ms) => this.timers.setTimeout(fn, ms), clearTimeout: timer => this.timers.clearTimeout(timer) },
    log: line => this.platform.log?.(line),
    platform: { watchExactFiles: (request, listener) => this.platform.watchExactFiles(request, listener) },
    accepted: (_selection, kind, preparing) => {
      if (kind === 'lockfile' && this.selectedLockfilePath !== null) this.projectCacheStore.deleteByLockfilePath(this.selectedLockfilePath);
      this.onWatchedFileEvent(kind, preparing);
    },
    refresh: () => {
      if (this.disposed || this.backgroundStopped || this.branchChangeCoordinator.hasPending) return;
      this.fileChangeCoordinator.notify('configuration');
      if (this.invalidationTimer !== undefined) return;
      this.invalidationTimer = this.timers.setTimeout(() => {
        this.invalidationTimer = undefined;
        fireAndForget(this.fileChangeCoordinator.flush(), this.onBackgroundError('file-reload'));
      }, FILE_EVENT_DEBOUNCE_MS);
    },
    isRefreshing: () => this.controller?.scanRunning() ?? false,
    note: (complete, show, pending) => {
      this.controller?.setObservationComplete(complete);
      this.controller?.setObservationPending(pending, this.sink);
      if (!complete) this.usageCoordinator.invalidateProjectSource(this.selectedProject?.id);
      this.postObservationStatus(show, pending);
    },
  });
  private projectCompatibilitySourceWatcher: Disposable | undefined;
  private sourceWatchedProjectId: string | undefined;
  /** The absolute lockfile path the current persisted entry was built against: needed to purge every npm-workspace sibling sharing it once a reload has just replaced it. Null means the selected project has no lockfile. */
  private selectedLockfilePath: string | null = null;
  private invalidationTimer: unknown | undefined;
  private releaseSourceEventBatch: (() => void) | undefined;
  private projectCompatibilityInvalidationTimer: unknown | undefined;
  /** Advanced before debouncing so final analysis reads can detect events that race their snapshot. */
  private projectCompatibilitySourceGeneration = 0;
  /** Monotonic dependency/source/config identity for on-demand Smart Cleanup evidence. */
  private smartCleanupSourceGeneration = 0;
  /** Optional built-in Git HEAD subscription for the repository containing the selected manifest. */
  private gitHeadWatcher: Disposable | undefined;
  private gitWatchedProjectPath: string | undefined;
  private gitWatcherSetupGeneration = 0;
  private gitHeadGeneration = 0;
  private branchProjectPickerCancellation: CancellationTokenSource | undefined;
  private readonly fileChangeCoordinator = new FileChangeCoordinator({
    isBusy: () => this.upgradeCoordinator.isMutationBusy(),
    currentGeneration: () => this.reloadGeneration,
    reload: (kinds, generation) => this.reloadAfterFileChange(kinds, generation),
  });
  private readonly branchChangeCoordinator = new BranchChangeCoordinator(
    { setTimeout: (fn, ms) => this.timers.setTimeout(fn, ms), clearTimeout: timer => this.timers.clearTimeout(timer) },
    {
      isMutationBusy: () => this.upgradeCoordinator.isMutationBusy(),
      reconcile: (generation) => this.reconcileAfterGitHeadChange(generation),
      onError: (error) => this.reportRuntimeFailure('branch-reconcile', error),
    },
    FILE_EVENT_DEBOUNCE_MS
  );
  private readonly reloadSource: ReloadSource<DiscoveredProject> = {
    loadProject: (candidate) => this.loadProjectMeasured(candidate, 'Packageawy project reload'),
    toProjectInfo,
    cacheKeyFor: (candidate, registry, packageManager, scopedRegistries, blocked) =>
      deriveProjectCacheKey(candidate.id, registry, packageManager, scopedRegistries, blocked),
  };

  private constructor(platform: HostPlatform, channel: WebviewChannel, options: DashboardPanelOptions) {
    this.timers = options.clock ?? realBranchTimerScheduler;
    this.platform = platform;
    this.channel = channel;
    this.integrationTestMode = options.integrationTestMode;
    this.createdAt = options.createdAt ?? Date.now();
    this.requestedManifestPath = options.initialManifestPath;
    this.speculativeStartup = options.speculativeStartup === true;
    this.buildInfo = {
      extensionVersion: options.extensionVersion,
      builtAt: __BUILD_TIME__,
    };
    this.sink = {
      postMessage: (payload) => {
        const message = this.requests.prepare(payload, issue => {
          this.platform.log?.(`outbound: invalid message type=${issue.type} family=${issue.family} field=${issue.fieldPath}`);
        });
        if (message === undefined) return;
        if (this.disposed || !this.deliveryReady) return;
        if ((!('data' in message) && DASHBOARD_VIEW_STATUSES.has(message.status)) ||
            message.status === 'runtime-error' || message.status === 'refresh-failed') {
          this.controller?.resetPresentation?.(this.sink);
        }
        const cancelsRecoveryPaint = this.recoverySnapshotDelivered &&
          DASHBOARD_VIEW_STATUSES.has(message.status) && !('data' in message);
        if (DASHBOARD_VIEW_STATUSES.has(message.status)) {
          this.shownDashboardStatus = message.status as DashboardViewStatus;
          this.recoverySnapshotDelivered = 'data' in message;
        }
        this.recordIntegrationTestMessage({ direction: 'outbound', message });
        if (this.performanceEnabled()) {
          const performance = createPerformanceSession('Packageawy webview message', true);
          const endSerialization = performance.start('webview message serialization');
          const serialized = JSON.stringify(message);
          endSerialization({ status: message.status, bytes: Buffer.byteLength(serialized) });
          performance.finish({ status: message.status });
        }
        fireAndForget(this.postWebviewMessage(message), this.onBackgroundError('webview-delivery', false));
        if ('data' in message) this.postObservationStatus();
        if (cancelsRecoveryPaint) this.scheduleRecoveryInspection();
        else if ('data' in message) {
          if (this.recoveryInspectionAttempts > 0) this.scheduleRecoveryInspection();
          else this.waitForRecoveryPaint();
        }
      },
    };
    this.etagStore = new PersistentEtagStore(platform.cacheStore ?? platform.globalState);
    this.kev = new DashboardKev(this.httpClient, platform.kevStore ?? platform.cacheStore ?? platform.globalState, this.etagStore);
    this.kev.onDidChange(() => this.controller?.postKevUpdate(this.sink));
    this.projectCacheStore = new PersistentProjectCacheStore(platform.workspaceState);
    this.upgradeCoordinator = new UpgradeAssistantCoordinator({
      recoverySource: () => this.controller?.upgradeSource,
      platform,
      sink: this.sink,
      httpClient: this.httpClient,
      etagStore: this.etagStore,
      captureKev: (enabled) => this.kev.capture(enabled),
      ensureController: (strict) => this.ensureController(strict),
      getSelectedProject: () => this.selectedProject,
      gitHeadGeneration: () => this.gitHeadGeneration,
      mutationRoot: () => {
        const controller = this.controller;
        if (controller === undefined) return undefined;
        // The resolved target's root, so sibling members of one workspace
        // share one lock. A refused project cannot start a change.
        const resolution = controller.upgradeSource.mutationTarget;
        return resolution?.ok === true ? resolution.target.root : undefined;
      },
      getSmartCleanupDeprecationEvidence: () => this.smartCleanupMetadataCoordinator.currentDeprecationEvidence(),
      isDisposed: () => this.disposed,
      reloadFinalState: () => this.reloadAndScan(undefined, { forceUsageRecheck: true, strict: true }),
      deferManifestConflictRefresh: () => this.onWatchedFileEvent('manifest'),
      invalidateSnapshot: () => {
        this.clearCurrentProject();
        this.sink.postMessage({ status: 'fatal-error', error: {
          code: 'ProjectRefreshError', message: 'Could not reload project data. Try again.',
        } });
      },
      reloadSmartCleanupFinalState: () => this.reloadAndCaptureFinalState(),
      readAndApplyMutationLocalState: () => this.readAndApplyMutationLocalState(),
      refreshMutationEnrichmentInBackground: (refreshId, packageName, structurallyCurrent) =>
        fireAndForget(this.refreshMutationEnrichmentInBackground(refreshId, packageName, structurallyCurrent), this.onBackgroundError('background-refresh', false)),
      flushDeferredChanges: async () => {
        await this.fileChangeCoordinator.flushAll();
      },
      onMutationLockReleased: () => {
        // A setting change queued while this or another panel's change held
        // the project lock runs now that the lock is free.
        fireAndForget(this.flushAdvisorySettingRefresh(), this.onBackgroundError('advisory-setting-refresh'));
        if (this.branchChangeCoordinator.hasPending) {
          this.branchChangeCoordinator.mutationReleased();
          return;
        }
        if (this.automaticUsageReleased && !this.backgroundStopped) {
          fireAndForget(this.usageCoordinator.runPendingBackgroundRefresh(), this.onBackgroundError('usage-refresh', false));
        }
      },
      changesPaused: () => this.runtimeFailed || this.protocolMismatch,
      reportBackgroundFailure: (context, error, fence) => this.reportRuntimeFailure(context, error, fence),
      performanceEnabled: this.performanceEnabled,
      storeProjectCompatibilityReferences: (packageName, references, folder) =>
        this.usageCoordinator.storeProjectCompatibilityReferences(packageName, references, folder),
      projectCompatibilitySourceGeneration: () => this.projectCompatibilitySourceGeneration,
      smartCleanupRemovalEvidence: (requestId, packages) =>
        this.usageCoordinator.smartCleanupRemovalEvidence(requestId, packages),
    });
    this.usageCoordinator = new UsageAnalysisCoordinator({
      trackReplacement: (id, projectId, predecessorAttemptId) => this.requests.replacement(id, projectId, this.requestRoot(), predecessorAttemptId),
      platform,
      sink: this.sink,
      ensureController: () => this.ensureController(),
      getSelectedProject: () => this.selectedProject,
      isDisposed: () => this.disposed,
      isUpgradeBusy: () => this.upgradeCoordinator.isMutationBusy(),
      performanceEnabled: this.performanceEnabled,
    });
    this.smartCleanupMetadataCoordinator = new SmartCleanupMetadataCoordinator({
      sink: this.sink,
      httpClient: this.httpClient,
      etagStore: this.etagStore,
      ensureController: () => this.ensureController(),
      isDisposed: () => this.disposed,
      sourceGeneration: () => this.smartCleanupSourceGeneration,
      performanceEnabled: this.performanceEnabled,
    });
    this.backgroundTimer = new BackgroundRefreshTimer(realTimerScheduler, BACKGROUND_REFRESH_INTERVAL_MS, () => {
      this.onBackgroundTick();
    });
    // Turning the advisory check on or off changes what a scan sends and
    // shows, so the open project is scanned again, like a manual Refresh.
    this.advisorySettingSubscription = platform.onDidChangeSetting(PUBLIC_ADVISORY_CHECK_SETTING, () => {
      if (this.disposed) return;
      this.upgradeCoordinator.handleAdvisorySettingChanged();
      this.controller?.handleAdvisorySettingChanged(this.sink);
      this.advisorySettingRefreshPending = true;
      fireAndForget(this.flushAdvisorySettingRefresh(), this.onBackgroundError('advisory-setting-refresh'));
    });
    this.observation.subscribe(platform);
    this.channel.onDidReceiveMessage((raw: unknown) => {
      if (!isWebviewToHostMessage(raw)) return;
      // handle() catches and reports its own failures. This only sees what escapes that.
      fireAndForget(this.handleRequest(raw), (error) => {
        if (isChangeStartingMessage(raw)) {
          fireAndForget(this.upgradeCoordinator.settleChangeFailure(), this.onBackgroundError('reservation-release', false));
        }
        this.reportRuntimeFailure('webview-message', error);
      });
    });

    this.channel.onDidDispose(() => {
      // An in-flight pipeline run must not outlive the panel, nor try to
      // post into a webview that no longer exists.
      this.disposed = true;
      this.requests.dispose();
      this.clearRecoveryInspectionTimer();
      if (this.recoveryInspectionImmediate !== undefined) clearImmediate(this.recoveryInspectionImmediate);
      this.recoveryInspectionImmediate = undefined;
      this.controller?.dispose();
      this.controller = undefined;
      this.pending = undefined;
      this.selectedPackageManager = null;
      // A mutating task is deliberately allowed to reach a stable boundary
      // even after its panel closes. The transaction's async owner keeps the
      // session alive until install/verification/rollback completes.
      this.upgradeCoordinator.disposeWhenIdle();
      this.usageCoordinator.dispose();
      this.smartCleanupMetadataCoordinator.dispose();
      this.observation.dispose();
      this.disposeWatchers();
      this.gitHeadWatcher?.dispose();
      this.gitHeadWatcher = undefined;
      this.branchProjectPickerCancellation?.cancel();
      this.branchProjectPickerCancellation?.dispose();
      this.branchProjectPickerCancellation = undefined;
      this.branchChangeCoordinator.dispose();
      this.fileChangeCoordinator.dispose();
      this.backgroundTimer.dispose();
      this.advisorySettingSubscription.dispose();
      this.kev.dispose();
      this.etagStore.dispose();
      this.projectCacheStore.dispose();
      DashboardPanel.current = undefined;
    });

    // Only while the panel is open: disposed above the moment it closes.
    this.backgroundTimer.start();
  }
  /** Reveals the open panel. False when none is open. */
  static reveal(): boolean {
    const existing = DashboardPanel.current;
    if (existing === undefined) return false;
    existing.channel.reveal();
    return true;
  }

  static create(platform: HostPlatform, channel: WebviewChannel, options: DashboardPanelOptions): void {
    const panel = new DashboardPanel(platform, channel, options);
    DashboardPanel.current = panel;
    if (panel.speculativeStartup) panel.startStartup();
  }
  /**
   * Selects the project that owns `manifestPath` in the open panel ("Open in
   * Packageawy"). False when no panel is open.
   */
  static openManifest(manifestPath: string): boolean {
    const existing = DashboardPanel.current;
    if (existing === undefined) return false;
    existing.channel.reveal();
    fireAndForget(existing.openManifest(manifestPath), existing.onBackgroundError('open-manifest'));
    return true;
  }
  /**
   * The sidecar's last resort for a rejection nothing handled. Pauses changes
   * in the open panel, stops its background work and shows the banner.
   * False when no panel is open.
   */
  static reportRuntimeFailure(context: RuntimeFailureContext, error: unknown): boolean {
    const current = DashboardPanel.current;
    if (current === undefined) return false;
    current.reportRuntimeFailure(context, error);
    return true;
  }
  /** The refresh command only refreshes what is already open. It never opens a panel. */
  static async refresh(): Promise<void> {
    DashboardPanel.current?.kev.requestRetry();
    await DashboardPanel.current?.handle({ type: 'refresh' });
  }
  /**
   * Narrow Extension Host test seam. It is enabled only for VS Code's test
   * extension mode (or the explicit child-process flag used by the runner),
   * and is not registered as a command or exposed to the webview.
   */
  static integrationTestSnapshot(): DashboardPanelIntegrationTestSnapshot {
    const current = DashboardPanel.current;
    if (current === undefined) {
      return {
        open: false,
        disposed: true,
        panelId: null,
        panelCreatedAt: null,
        selectedManifestPath: null,
        packageManager: null,
        sourceEventGeneration: 0,
        hasCurrentResult: false,
        observationPending: false,
        messages: [],
      };
    }
    if (!current.integrationTestMode) {
      throw new Error('Packageawy integration state is only available in Extension Host tests.');
    }
    return {
      open: true,
      disposed: current.disposed,
      panelId: current.integrationTestPanelId,
      panelCreatedAt: current.createdAt,
      selectedManifestPath: current.selectedProject?.manifestPath ?? null,
      packageManager: current.selectedPackageManager,
      sourceEventGeneration: current.smartCleanupSourceGeneration,
      hasCurrentResult: current.controller?.lastResultEvidence(true) != null,
      observationPending: current.observation.pending,
      messages: current.integrationTestMessages.map((event) => ({ ...event })),
    };
  }
  /** Dispatches through the same validator and handler used by the webview. */
  static async dispatchIntegrationTestMessage(raw: unknown): Promise<void> {
    const current = DashboardPanel.current;
    if (current === undefined || !current.integrationTestMode) {
      throw new Error('Packageawy integration dispatch requires an open test panel.');
    }
    if (!isWebviewToHostMessage(raw)) {
      throw new Error('Packageawy integration dispatch rejected an invalid webview message.');
    }
    await current.handle(raw);
  }

  private async flushAdvisorySettingRefresh(): Promise<void> {
    if (!this.advisorySettingRefreshPending || this.disposed || this.backgroundStopped ||
        this.upgradeCoordinator.isBusy() || this.upgradeCoordinator.isRemediationBusy()) return;
    this.advisorySettingRefreshPending = false;
    await this.handle({ type: 'refresh' });
  }

  private requestRoot(message?: WebviewToHostMessage): string {
    const root = this.upgradeCoordinator.requestMutationRoot(message) ??
      (this.selectedProject === undefined ? undefined : path.join(this.selectedProject.folder.path, this.selectedProject.dir));
    return root === undefined ? 'unselected' : canonicalProjectRoot(root);
  }

  private currentAdmission(): import('./webviewProtocol.js').ChangeAdmission {
    const root = this.upgradeCoordinator.requestMutationRoot();
    return this.runtimeFailed || this.protocolMismatch || this.requests.epochRetired || root === undefined
      ? 'blocked' : this.upgradeCoordinator.changeAdmission(root);
  }

  private bootstrapReadyId: string | undefined;
  private readonly readyRequests = new Map<string, Promise<void>>();
  /** A replay of ready shares its original dispatch and never rotates the live epoch. */
  private handleRequest(message: WebviewToHostMessage): Promise<void> {
    if (message.type === 'request-trace') {
      logRequestTrace(message.trace, line => this.platform.log?.(line));
      return Promise.resolve();
    }
    this.requests.trace(this.requests.context(message), 'host-receipt', 'received');
    if (message.type !== 'ready' || message.request === undefined) return this.handleRequestOnce(message);
    const previous = this.readyRequests.get(message.request.id);
    this.requests.trace(this.requests.context(message), 'ready-dedupe', previous === undefined ? 'miss' : 'hit');
    if (previous !== undefined) return previous;
    const pending = this.handleRequestOnce(message);
    this.readyRequests.set(message.request.id, pending);
    return pending;
  }
  /** Register synchronously. A second delivery can only inspect the first request. */
  private async handleRequestOnce(message: WebviewToHostMessage): Promise<void> {
    if (message.type === 'ready') {
      this.requests.epoch = randomBytes(24).toString('hex');
      this.bootstrapReadyId = message.request?.id;
    }
    // Before the first snapshot there is no established wire epoch/project. Only
    // the current ready attempt may be inspected through this bootstrap path.
    const bootstrap = message.type === 'query-operation-status' && message.operationKind === 'read-only' &&
      message.request?.epoch === 'awaiting-ready' && message.operationId === this.bootstrapReadyId;
    const context = bootstrap ? { ...this.requests.context(message), projectId: 'unselected' } : this.requests.context(message);
    const change = isOperationRequest(message);
    if (!bootstrap && message.type !== 'ready' && (change && (message.request === undefined || this.requests.epochRetired) ||
        message.request !== undefined && message.request.epoch !== this.requests.epoch)) {
      await this.requests.run(context, async () => {
        this.sink.postMessage({ status: 'stale-session', request: context,
          reason: 'This request belongs to an earlier session. Reload the dashboard.', facts: this.requests.facts(context) });
      }, message, false);
      return;
    }
    const registered = requestHistory.register(context, this.requestRoot(message), change, change ? this.requests.retirement() : undefined);
    if (registered !== 'new') {
      await this.requests.run(context, async () => {
        const cached = registered === 'known' ? requestHistory.reply(context.id) : undefined;
        if (cached !== undefined) this.sink.postMessage(cached);
        else this.sink.postMessage({ status: registered === 'conflict' ? 'request-rejected' : 'display-unavailable',
          request: context, reason: registered === 'conflict' ? 'This request ID is already bound to another action or project.' :
            'This request was already received. Check its status before continuing.', facts: this.requests.facts(context) });
      }, message, false);
      return;
    }
    await this.requests.run(context, async () => {
      if (REQUEST_FAMILIES[message.type] === 'utility') {
        await this.handle(message);
        requestHistory.answered(context.id);
        return;
      }
      if (message.type === 'query-operation-status') {
        const facts = requestHistory.facts(message.operationId, message.operationKind, this.currentAdmission());
        traceRequest('status-answer', `${facts.outcome} target=${safeTraceId(message.operationId)} waiting=${facts.waitingForUser === true}`);
        this.sink.postMessage({ status: 'operation-status', ...facts });
        return;
      }
      try {
        if (message.type === 'refresh') this.kev.requestRetry();
        await this.handle(message);
      } catch (error) {
        if (change) await this.upgradeCoordinator.settleChangeFailure();
        this.reportRuntimeFailure('webview-message', error);
      }
      const operation = requestHistory.operation(context.id);
      if (operation?.outcome === 'pending') settleOperation(operation.started ? 'unknown' : 'rejected-before-writing', operation);
      if (!this.requests.answered()) this.sink.postMessage({ status: 'display-unavailable', request: context,
        reason: 'The response is not available for display.', facts: this.requests.facts(context) });
    }, message);
  }
  /**
   * The one entry point for webview messages. It never rejects: a failure in
   * the message or in the refresh after it is logged and pauses changes.
   * The two are caught separately so both are logged when both fail.
   */
  private async handle(message: WebviewToHostMessage): Promise<void> {
    if (message.type === 'rendered') {
      this.recordIntegrationTestMessage({ direction: 'inbound', message });
      this.scheduleRecoveryInspection();
      return;
    }
    if (this.protocolMismatch && message.type === 'apply-recovery') return;
    if (message.type === 'refresh' && this.webviewReady) this.scheduleRecoveryInspection();
    if ((this.runtimeFailed || this.protocolMismatch || this.upgradeCoordinator.restartRequired) && isChangeStartingMessage(message)) {
      this.upgradeCoordinator.refuseChangeAfterFailure(message);
      return;
    }
    // Read before the handler runs: confirming or retrying consumes the review it names.
    const changeTarget = this.requestTarget(message);
    try {
      await this.handleMessage(message);
    } catch (error) {
      const unknown = isChangeStartingMessage(message) && await this.upgradeCoordinator.settleChangeFailure();
      this.reportRuntimeFailure('webview-message', error);
      if (!unknown) this.settleFailedRequest(message, changeTarget);
    }
    try {
      // Setting changes retain one refresh until the active operation settles.
      await this.flushAdvisorySettingRefresh();
    } catch (error) {
      this.reportRuntimeFailure('refresh-after-message', error);
    }
  }
  /**
   * Logs an unexpected failure. With `fence`, it also pauses changes, stops
   * background work and shows the banner, once. A transaction that already
   * started is left to finish and release normally.
   */
  private reportRuntimeFailure(context: RuntimeFailureContext, error: unknown, fence = true): void {
    try {
      this.platform.log?.(runtimeFailureLine(context, error));
    } catch {
      // The log itself failed. The banner below is all that is left.
    }
    if (!fence || this.disposed || this.runtimeFailed) return;
    this.runtimeFailed = true;
    try {
      this.stopBackgroundWork();
    } catch (stopError) {
      try {
        this.platform.log?.(runtimeFailureLine('background-refresh', stopError));
      } catch {
        // As above.
      }
    }
    this.postRuntimeError();
  }
  /** The package a message about stored state is about, for answering it if its handler fails. */
  private requestTarget(message: WebviewToHostMessage): string | undefined {
    if (isChangeStartingMessage(message) || message.type === 'retry-remediation') {
      return this.upgradeCoordinator.requestTarget(message);
    }
    if (message.type === 'retry-upgrade-enrichment') {
      return this.mutationEnrichment?.refreshId === message.refreshId ? this.mutationEnrichment.packageName : undefined;
    }
    return undefined;
  }
  /** Ends the webview's loading or busy state for the request that failed. */
  private settleFailedRequest(message: WebviewToHostMessage, changeTarget: string | undefined): void {
    if (message.type === 'ready' || message.type === 'refresh') {
      this.settleFailedLoad(message.type);
      return;
    }
    // A retry that failed to start can be retried again.
    if (message.type === 'retry-upgrade-enrichment' && this.mutationEnrichment?.refreshId === message.refreshId) {
      this.mutationEnrichment = { ...this.mutationEnrichment, state: 'failed' };
    }
    let answer = failedRequestSettlement(message, changeTarget);
    if (answer?.status === 'usage-error' && (message.type === 'where-used' || message.type === 'reanalyze-usage')) {
      answer = { ...answer, ...this.usageCoordinator.usageCorrelation(message) };
    }
    if (answer === undefined) return;
    try {
      this.sink.postMessage(answer);
    } catch (error) {
      try {
        this.platform.log?.(runtimeFailureLine('webview-delivery', error));
      } catch {
        // As above.
      }
    }
  }
  /**
   * Ends a load or refresh whose handler failed. With nothing to show (first
   * load, or `loading` replaced the view) it sends the existing fatal error
   * with Retry. Rows on screen, including `stale` ones, get nothing more
   * than the banner: replaying an old snapshot would pass it off as a
   * finished scan. The webview ends its own refreshing indicator when the
   * banner arrives and keeps the rows marked stale.
   */
  private settleFailedLoad(type: 'ready' | 'refresh'): void {
    // A failed ready must still open delivery, or nothing below arrives.
    if (type === 'ready') {
      this.deliveryReady = true;
      if (this.runtimeFailed) this.postRuntimeError();
    }
    const shown = this.shownDashboardStatus;
    try {
      if (shown === 'stale') {
        // Every failure, not only the first: a retry announces stale again.
        this.sink.postMessage({ status: 'refresh-failed' });
        return;
      }
      if (shown !== undefined && shown !== 'loading' && shown !== 'fatal-error') return;
      this.sink.postMessage({ status: 'fatal-error', error: { code: RUNTIME_ERROR_CODE, message: INTERNAL_REQUEST_FAILURE_TEXT } });
    } catch (error) {
      try {
        this.platform.log?.(runtimeFailureLine('webview-delivery', error));
      } catch {
        // As above.
      }
    }
  }

  private onBackgroundError(context: RuntimeFailureContext, fence = true): (error: unknown) => undefined {
    return (error) => {
      this.reportRuntimeFailure(context, error, fence);
    };
  }

  private postRuntimeError(): void {
    try {
      this.sink.postMessage({ status: 'runtime-error', code: RUNTIME_ERROR_CODE, message: RUNTIME_ERROR_TEXT });
    } catch (error) {
      try {
        this.platform.log?.(runtimeFailureLine('webview-delivery', error));
      } catch {
        // As above.
      }
    }
  }
  /**
   * Called once on failure. Turns off everything that would start work on
   * its own: watchers, the refresh timer, the Git HEAD watcher (including a
   * setup still pending), the setting subscription, branch reconciliation
   * and queued file reloads. The controller, caches and a running
   * transaction stay: only closing the panel disposes those.
   */
  private stopBackgroundWork(): void {
    if (this.backgroundStopped) return;
    this.backgroundStopped = true;
    this.observation.dispose();
    this.disposeWatchers();
    this.gitWatcherSetupGeneration += 1;
    this.gitHeadWatcher?.dispose();
    this.gitHeadWatcher = undefined;
    this.gitWatchedProjectPath = undefined;
    this.backgroundTimer.dispose();
    this.advisorySettingSubscription.dispose();
    this.advisorySettingRefreshPending = false;
    this.branchChangeCoordinator.dispose();
    this.fileChangeCoordinator.stop();
    this.usageCoordinator.stopBackground();
    this.automaticUsagePending = false;
    this.automaticUsageForce = false;
  }

  private recordIntegrationTestMessage(event:
    | { direction: 'outbound'; message: HostToWebviewMessage }
    | { direction: 'inbound'; message: Extract<WebviewToHostMessage, { type: 'rendered' }> }
  ): void {
    if (!this.integrationTestMode) return;
    this.integrationTestMessageSequence += 1;
    this.integrationTestMessages.push({ ...event, sequence: this.integrationTestMessageSequence, at: Date.now() });
    if (this.integrationTestMessages.length > MAX_INTEGRATION_TEST_MESSAGES) {
      this.integrationTestMessages.splice(0, this.integrationTestMessages.length - MAX_INTEGRATION_TEST_MESSAGES);
    }
  }

  private async traceWait<T>(reason: string, run: () => Promise<T>): Promise<T> {
    const started = performance.now();
    traceRequest('wait-enter', reason);
    try { return await run(); }
    finally { traceRequest('wait-leave', `${reason} ms=${Math.round(performance.now() - started)}`); }
  }

  private async postWebviewMessage(message: HostToWebviewMessage): Promise<void> {
    if (message.delivery?.kind === 'reply') {
      const { context } = message.delivery;
      const confirmRejected = (context.action === 'confirm-upgrade' || context.action === 'use-smart-plan') &&
        (message.status === 'upgrade-error' || message.status === 'upgrade-confirm-retry');
      this.requests.trace(context, 'reply-sent', confirmRejected
        ? `${message.status} code=${message.error.code} rejection=${message.rejectionStage ?? 'request'}`
        : message.status);
    }
    const posted = await this.channel.postMessage(message);
    if (posted === false) throw new Error('The webview did not accept the message.');
  }

  private async handleMessage(message: WebviewToHostMessage): Promise<void> {
    if (message.type === 'ready') {
      this.protocolMismatch = false;
      const firstReady = !this.webviewReady;
      this.webviewReady = true;
      this.clearRecoveryInspectionTimer();
      this.recoverySnapshotDelivered = false;
      this.recoveryInspectionPending = true;
      try {
        await this.handleReadyMessage(firstReady);
      } finally {
        if (firstReady) {
          // Today's order: usage analysis follows the first scan. A cached
          // startup replay must not let it run before the revalidation lands.
          this.automaticUsageReleased = true;
          if (this.automaticUsagePending) this.requestAutomaticUsageRefresh();
        }
        // Discovery walks the workspace. Let the first table paint before it
        // competes for I/O; empty and failed projects have no render acknowledgment.
        if (!this.recoverySnapshotDelivered) this.scheduleRecoveryInspection();
        // A reloaded webview starts without the banner. Put it back.
        if (this.runtimeFailed) this.postRuntimeError();
      }
      return;
    }
    await this.handleOtherMessage(message);
  }

  private scheduleRecoveryInspection(retry = false): void {
    if (!this.recoveryInspectionPending || this.recoveryInspectionScheduled || this.disposed) return;
    this.recoveryInspectionPending = false;
    this.clearRecoveryInspectionTimer();
    if (!retry) this.recoveryInspectionAttempts = 0;
    this.recoveryInspectionScheduled = true;
    this.recoveryInspectionImmediate = setImmediate(() => {
      this.recoveryInspectionImmediate = undefined;
      fireAndForget(withoutRequest(() => this.inspectRecoveryInBackground()), this.onBackgroundError('webview-message', false));
    });
  }

  private async inspectRecoveryInBackground(): Promise<void> {
    try {
      if (this.disposed) return;
      this.recoveryInspectionAttempts++;
      await this.upgradeCoordinator.recovery.inspect();
      this.recoveryInspectionAttempts = 0;
    } catch (error) {
      if (this.disposed) return;
      this.recoveryInspectionPending = true;
      if (this.recoveryInspectionAttempts < RECOVERY_INSPECTION_MAX_ATTEMPTS) {
        this.recoveryInspectionTimer = setTimeout(() => this.scheduleRecoveryInspection(true),
          RECOVERY_INSPECTION_RETRY_MS * this.recoveryInspectionAttempts);
        this.recoveryInspectionTimer.unref();
      } else {
        this.upgradeCoordinator.recovery.reportDiscoveryFailure();
      }
      throw error;
    } finally {
      this.recoveryInspectionScheduled = false;
    }
    // A new ready received during discovery still needs its own presentation.
    if (this.recoveryInspectionPending) this.scheduleRecoveryInspection();
  }

  private waitForRecoveryPaint(): void {
    if (!this.recoveryInspectionPending || this.recoveryInspectionScheduled || this.recoveryInspectionTimer !== undefined || this.disposed) return;
    // Start only after results are delivered. Replacing a snapshot must not
    // extend the deadline if its acknowledgment is repeatedly canceled.
    this.recoveryInspectionTimer = setTimeout(() => this.scheduleRecoveryInspection(), RECOVERY_PAINT_WAIT_MS);
    this.recoveryInspectionTimer.unref();
  }

  private clearRecoveryInspectionTimer(): void {
    if (this.recoveryInspectionTimer === undefined) return;
    clearTimeout(this.recoveryInspectionTimer);
    this.recoveryInspectionTimer = undefined;
  }

  private async handleReadyMessage(firstReady: boolean): Promise<void> {
    if (firstReady && this.branchChangeCoordinator.hasPending) this.branchChangeCoordinator.mutationReleased();
    await this.traceWait('reservation', () => this.upgradeCoordinator.handleWebviewReady());
    if (firstReady && this.startup !== undefined) {
      const startup = this.startup;
      await startup.preparation;
      await this.kev.loaded;
      if (this.disposed) return;
      this.startup = undefined;
      const matches = startup.generation === this.startupGeneration &&
        (this.requestedManifestPath === undefined || (startup.candidate !== undefined &&
          findProjectForManifest([startup.candidate], this.requestedManifestPath) !== undefined));
      this.deliveryReady = true;
      if (matches && startup.error !== undefined) {
        this.sink.postMessage({ status: 'fatal-error', error: startup.error });
        return;
      }
      if (matches && startup.controller !== undefined && this.controller === startup.controller &&
          this.selectedProject?.id === startup.candidate?.id) {
        await this.traceWait('startup-scan', () => startup.controller!.handleStartupReady(this.sink));
        this.requestAutomaticUsageRefresh();
        return;
      }
      startup.controller?.dispose();
      this.controller?.dispose();
      this.controller = undefined;
      this.pending = undefined;
    }
    this.deliveryReady = true;
    // Rows keep the order of the first snapshot, so known exploited packages have to be known by then.
    await this.kev.loaded;
    await this.presentDashboard();
  }

  private async presentDashboard(forceUsageRecheck = false): Promise<void> {
    const cold = this.controller === undefined;
    const controller = await this.ensureController();
    if (controller === undefined) return;
    const outcome = await this.traceWait(cold ? 'startup-scan' : 'ready-display', () => cold ? controller.handleStartupReady(this.sink) : controller.handleReady(this.sink));
    if (cold && outcome?.status === 'failed' && this.controller === controller) {
      this.clearCurrentProject();
      return;
    }
    this.requestAutomaticUsageRefresh({ force: forceUsageRecheck });
  }

  private async handleOtherMessage(message: Exclude<WebviewToHostMessage, { type: 'ready' }>): Promise<void> {
    const confirmation = message.type === 'confirm-upgrade' || message.type === 'use-smart-plan';
    if (this.queuedActions.needsWait(message) && !await this.queuedActions.admit(message, this.observation,
      () => [this.selectedProject?.id, this.startupGeneration, this.requests.epoch, this.requests.epochRetired, this.disposed, this.backgroundStopped,
        ...(confirmation ? [this.projectSelectionRevision, this.gitHeadGeneration] : [this.selectedProject, this.reloadGeneration])],
      () => this.requestTarget(message), reply => this.sink.postMessage(reply))) return;
    if (message.type === 'reveal-check-terminal') { await this.upgradeCoordinator.revealCheckTerminal(message.commandId); return; }
    if (message.type === 'inspect-recovery') {
      if (message.id === undefined && (this.recoveryInspectionPending || this.recoveryInspectionScheduled)) this.scheduleRecoveryInspection();
      else await this.upgradeCoordinator.recovery.inspect(message.id);
      return;
    }
    if (message.type === 'start-recovery') { await this.upgradeCoordinator.recovery.start(message.stopped, message.claim); return; }
    if (message.type === 'apply-recovery') { await this.upgradeCoordinator.recovery.apply(message.choices); return; }
    if (message.type === 'dismiss-recovery') { await this.upgradeCoordinator.recovery.dismiss(message.stopped, message.discardIncomplete); return; }
    if (message.type === 'load-upgrade-targets') {
      await this.upgradeCoordinator.handleLoadUpgradeTargets(message);
      return;
    }
    if (message.type === 'cancel-upgrade-targets') {
      this.upgradeCoordinator.handleCancelUpgradeTargets(message);
      return;
    }
    if (message.type === 'upgrade') {
      await this.upgradeCoordinator.handleAnalyzeUpgrade(message);
      return;
    }
    if (message.type === 'bulk-upgrade') {
      await this.upgradeCoordinator.handleAnalyzeBulkUpgrade(message);
      return;
    }
    if (message.type === 'confirm-upgrade') {
      await this.upgradeCoordinator.handleConfirmUpgrade(message);
      return;
    }
    if (message.type === 'use-smart-plan') {
      await this.upgradeCoordinator.handleUseSmartPlan(message);
      return;
    }
    if (message.type === 'retry-upgrade-enrichment') {
      await this.retryMutationEnrichment(message.refreshId);
      return;
    }
    if (message.type === 'cancel-upgrade') {
      await this.upgradeCoordinator.handleCancelUpgrade(message);
      return;
    }
    if (message.type === 'bulk-remove') {
      await this.upgradeCoordinator.handleAnalyzeBulkRemove(message);
      return;
    }
    if (message.type === 'smart-cleanup-remove') {
      await this.upgradeCoordinator.handleAnalyzeSmartCleanupRemove(message);
      return;
    }
    if (message.type === 'confirm-remove') {
      await this.upgradeCoordinator.handleConfirmRemove(message);
      return;
    }
    if (message.type === 'cancel-remove') {
      await this.upgradeCoordinator.handleCancelRemove(message);
      return;
    }
    if (message.type === 'restore-smart-cleanup') {
      await this.upgradeCoordinator.handleRestoreSmartCleanup(message);
      return;
    }
    if (message.type === 'unhandled-host-message') {
      if (!this.protocolMismatch) {
        this.protocolMismatch = true;
        // Never log fields from an unrecognized message, even its status.
        this.platform.log?.('Packageawy: unhandled host message. Dependency changes paused until reload.');
      }
      return;
    }
    if (message.type === 'show-log') {
      this.platform.showLog?.();
      return;
    }
    if (message.type === 'configure-verification') {
      this.upgradeCoordinator.handleConfigureVerification();
      return;
    }
    if (message.type === 'configure-advisory-check') {
      // Opens the scope whose value applies to this project. JetBrains opens its project settings page.
      this.platform.openSettings(PUBLIC_ADVISORY_CHECK_SETTING, this.controller?.root);
      return;
    }
    if (message.type === 'analyze-remediation') {
      // Read-only reviews may coexist. Only a transaction that can write the
      // dependency files blocks another source/dependency read.
      if (this.upgradeCoordinator.isMutationBusy()) {
        this.sink.postMessage({
          status: 'remediation-error',
          package: message.package,
          error: { code: 'UPGRADE_IN_PROGRESS', message: 'A dependency change is currently being applied to this project.' },
        });
        return;
      }
      await this.upgradeCoordinator.handleAnalyzeRemediation(message);
      return;
    }
    if (message.type === 'cancel-remediation-analysis') {
      this.upgradeCoordinator.handleCancelRemediation();
      return;
    }
    if (message.type === 'confirm-remediation') {
      await this.upgradeCoordinator.handleConfirmRemediation(message);
      return;
    }
    if (message.type === 'cancel-remediation') {
      this.upgradeCoordinator.handleCancelRemediationPlan(message);
      return;
    }
    if (message.type === 'retry-remediation') {
      await this.upgradeCoordinator.handleRetryRemediation(message);
      return;
    }
    if (message.type === 'where-used') {
      // A retained decision review is not active work. Only mutation owns
      // package.json/lockfile strongly enough to defer this read.
      if (this.upgradeCoordinator.isMutationBusy()) {
        this.sink.postMessage({
          status: 'usage-error',
          package: message.package,
          ...this.usageCoordinator.usageCorrelation(message),
          error: { code: 'UPGRADE_IN_PROGRESS', message: 'A dependency change is currently being applied to this project.' },
        });
        return;
      }
      await this.usageCoordinator.handleWhereUsed(message);
      return;
    }
    if (message.type === 'reanalyze-usage') {
      if (this.upgradeCoordinator.isMutationBusy()) {
        this.sink.postMessage({
          status: 'usage-error',
          package: message.package,
          ...this.usageCoordinator.usageCorrelation(message),
          error: { code: 'UPGRADE_IN_PROGRESS', message: 'A dependency change is currently being applied to this project.' },
        });
        return;
      }
      await this.usageCoordinator.handleWhereUsed(message, true);
      return;
    }
    if (message.type === 'analyze-cleanup') {
      if (this.upgradeCoordinator.isMutationBusy()) {
        this.sink.postMessage({
          status: 'cleanup-error',
          ...(message.requestId === undefined ? {} : { requestId: message.requestId }),
          error: { code: 'UPGRADE_IN_PROGRESS', message: 'A dependency change is currently being applied to this project.' },
        });
        return;
      }
      await this.usageCoordinator.handleAnalyzeCleanup(message.requestId === undefined ? {} : { requestId: message.requestId });
      return;
    }
    if (message.type === 'analyze-smart-cleanup-metadata') {
      if (this.upgradeCoordinator.isMutationBusy()) {
        this.sink.postMessage({
          status: 'smart-cleanup-metadata-error',
          requestId: message.requestId,
          error: { code: 'UPGRADE_IN_PROGRESS', message: 'Another dependency operation is already in progress.' },
        });
        return;
      }
      await this.smartCleanupMetadataCoordinator.analyze(message.requestId);
      return;
    }
    if (message.type === 'cancel-smart-cleanup-metadata') {
      this.smartCleanupMetadataCoordinator.cancel(message.requestId);
      return;
    }
    if (message.type === 'cancel-usage-analysis') {
      this.usageCoordinator.handleCancel();
      return;
    }
    if (message.type === 'cancel-removal-impact') {
      this.usageCoordinator.handleCancelRemovalImpact(message);
      return;
    }
    if (message.type === 'analyze-removal-impact') {
      // Read-only reviews may coexist. Only a package-manager transaction can
      // make this source scan race dependency-file writes.
      if (this.upgradeCoordinator.isMutationBusy()) {
        this.sink.postMessage({
          status: 'removal-impact-error',
          requestId: message.requestId,
          packages: [...message.packages].sort((left, right) => left.localeCompare(right)),
          error: {
            code: 'UPGRADE_IN_PROGRESS',
            message: 'A dependency change is currently being applied. Wait for it to finish, then analyze removal impact again.',
          },
        });
        return;
      }
      await this.usageCoordinator.handleAnalyzeRemovalImpact(message);
      return;
    }
    if (message.type === 'open-usage-reference') {
      this.usageCoordinator.handleOpenReference(message);
      return;
    }
    if (message.type === 'change-project') {
      // Same rule as refresh below: a project switch mid-upgrade would race
      // a scan (and a controller replacement) against a package.json/
      // lockfile an upgrade task is still writing to.
      if (this.upgradeCoordinator.isBusy() || this.upgradeCoordinator.isRemediationBusy()) return;
      await this.changeProject();
      return;
    }
    if (message.type === 'refresh') {
      // A Refresh before the first ready waits for startup's own disk read,
      // so it rereads after that read instead of being overwritten by it.
      // The Refresh then owns the result: ready presents the refreshed
      // controller through the ordinary path, never startup's old outcome.
      await this.settleStartupPreparation();
      if (this.disposed) return;
      this.startup = undefined;
      // Ignored, not queued, while an upgrade holds the panel's lock: this
      // covers both the webview's Refresh button (also disabled client-
      // side while an upgrade is active, see App.tsx) and the Command
      // Palette's "Packageawy: Refresh", which bypasses the
      // webview entirely and would otherwise race a scan against a
      // package.json/lockfile an upgrade task is still writing to.
      if (this.upgradeCoordinator.isBusy() || this.upgradeCoordinator.isRemediationBusy()) return;
      // Manual refresh always re-reads the currently selected project's
      // package.json/lockfile from disk (see reloadAndScan) so externally
      // changed dependencies show up, without silently reverting to
      // whichever candidate discovery happened to find first.
      // `forceUsageRecheck: true`: an explicit Refresh click guarantees one
      // fresh usage/cleanup background pass the same way a first-ever open
      // does, bypassing the fingerprint gate other reload paths respect. See
      // UsageAnalysisCoordinator.requestBackgroundUsageRefresh's doc for
      // why forcing is safe here.
      this.observation.retry();
      if (this.selectedProject === undefined) {
        await this.presentDashboard(true);
        return;
      }
      await this.reloadAndScan(this.selectedProject, { forceUsageRecheck: true });
      return;
    }
    if (message.type === 'open-advisory') {
      this.openAdvisory(message);
      return;
    }
    if (message.type === 'open-kev-entry') {
      const controller = this.controller;
      if (controller === undefined) return;
      const url = this.kev.entryUrl(controller.lastResultRows(), controller.publicAdvisoryCheckEnabled(), message);
      if (url !== null) this.platform.openExternal(url);
      return;
    }
    const controller = await this.ensureController();
    if (controller === undefined) return; // ensureController already posted the failure.
    await controller.handleReady(this.sink);
    this.requestAutomaticUsageRefresh();
  }
  /**
   * The webview names an advisory, never a URL. See
   * webviewProtocol.ts's doc on `open-advisory` and
   * DashboardController.resolveAdvisoryUrl for the actual trust boundary.
   * A miss (unknown package/advisory, or a URL that failed the `https:`
   * check) is silently a no-op: there is nothing unsafe about it, so there
   * is nothing worth surfacing as an error either.
   */
  private openAdvisory(message: { package: string; advisoryId: string | number; path: string[]; reference?: string }): void {
    const url = this.upgradeCoordinator.resolveReviewAdvisoryUrl(message) ?? this.controller?.resolveAdvisoryUrl(message);
    if (url === null || url === undefined) return;
    this.platform.openExternal(url);
  }

  private reconcileControllerRoots(candidates: readonly DiscoveredProject[]): void {
    this.controller?.reconcileProjectRoots(new Set(candidates.map(candidate =>
      path.join(candidate.folder.path, candidate.dir))));
  }
  /**
   * Re-discovers every candidate and shows the picker, regardless of how
   * many candidates existed the last time discovery ran, so a project
   * added or removed since then is reflected, same as manual refresh
   * re-reads the selected project's files fresh rather than trusting a
   * cached copy. Cancelling leaves `this.selectedProject` untouched: the
   * currently selected project stays selected, nothing is posted.
   */
  private async changeProject(): Promise<void> {
    const performance = createPerformanceSession('Packageawy project discovery', this.performanceEnabled());
    let candidates: DiscoveredProject[];
    try {
      candidates = await discoverProjects(this.platform, performance);
    } catch (cause) {
      performance.finish({ failed: true });
      if (this.disposed) return;
      this.sink.postMessage({ status: 'fatal-error', error: this.toProtocolError(cause) });
      return;
    }
    performance.finish({ candidates: candidates.length });
    if (this.disposed) return;
    this.candidateCount = candidates.length;

    this.reconcileControllerRoots(candidates);

    if (candidates.length === 0) {
      // Extremely unlikely (a project is already selected), but handled the
      // same way a fresh zero-candidate discovery always is.
      this.sink.postMessage({
        status: 'fatal-error',
        error: { code: 'NoProjectFoundError', message: 'No package.json was found in this workspace.' },
      });
      return;
    }

    // Same rule as the initial selection: exactly one candidate needs no
    // prompt. Only reachable if every other candidate disappeared between
    // "Change project" becoming visible (canChangeProject was true then)
    // and this re-discovery: re-select the sole remaining one directly.
    if (candidates.length === 1) {
      // An upgrade could have started while discoverProjects() was pending
      // (it isn't itself lock-holding): re-check right before applying,
      // the same "closest to the effect" placement the multi-candidate
      // branch below already uses for its picker.
      if (this.upgradeCoordinator.isBusy()) return;
      await this.reloadAndScan(candidates[0]);
      return;
    }

    const picked = await pickProject(this.platform, candidates);
    if (this.disposed) return;
    if (picked === undefined) return; // cancelled: current selection is preserved, nothing to do
    // An upgrade could have started while the picker was open (it isn't
    // itself lock-holding). Re-check right before applying the pick, the
    // same "closest to the effect" placement the upgrade flow's own
    // Workspace Trust re-check uses.
    if (this.upgradeCoordinator.isBusy()) return;

    await this.reloadAndScan(picked);
  }
  /**
   * Before the first project loads, the request becomes the initial
   * selection. After that it switches projects through the same path and
   * busy rules as "Change project": a running change leaves the current
   * project in place.
   */
  private async openManifest(manifestPath: string): Promise<void> {
    if (!this.webviewReady) {
      this.requestedManifestPath = manifestPath;
      if (this.speculativeStartup) this.startStartup();
      return;
    }
    // The first load (and its picker, when there are several projects) is
    // still running: let it settle, then switch.
    if (this.controller === undefined && this.startup !== undefined) await this.startup.preparation;
    if (this.controller === undefined && this.pending !== undefined) await this.pending;
    if (this.disposed) return;
    if (this.controller === undefined) {
      this.requestedManifestPath = manifestPath;
      await this.handle({ type: 'refresh' });
      return;
    }
    if (this.upgradeCoordinator.isBusy() || this.upgradeCoordinator.isRemediationBusy()) {
      this.platform.showInformationMessage(OPEN_MANIFEST_BUSY_MESSAGE);
      return;
    }

    const performance = createPerformanceSession('Packageawy project discovery', this.performanceEnabled());
    let candidates: DiscoveredProject[];
    try {
      candidates = await discoverProjects(this.platform, performance);
    } catch (cause) {
      performance.finish({ failed: true });
      if (this.disposed) return;
      this.sink.postMessage({ status: 'fatal-error', error: this.toProtocolError(cause) });
      return;
    }
    performance.finish({ candidates: candidates.length });
    if (this.disposed) return;
    this.reconcileControllerRoots(candidates);
    const target = findProjectForManifest(candidates, manifestPath);
    if (target === undefined) {
      this.platform.showInformationMessage(OPEN_MANIFEST_UNAVAILABLE_MESSAGE);
      return;
    }
    this.candidateCount = candidates.length;
    if (target.id === this.selectedProject?.id) return;
    if (this.upgradeCoordinator.isBusy() || this.upgradeCoordinator.isRemediationBusy()) return;
    await this.reloadAndScan(target);
  }

  private async reloadAndScan(
    candidate: DiscoveredProject | undefined = this.selectedProject,
    options: { forceUsageRecheck?: boolean; clearOnLoadFailure?: boolean; strict?: boolean } = {}
  ): Promise<BackgroundRefreshOutcome> {
    if (candidate === undefined) return { status: 'superseded' }; // nothing selected yet

    let usageReloadToken = this.usageCoordinator.sourceReloadToken(candidate.id);
    const previous = { project: this.selectedProject, lockfilePath: this.selectedLockfilePath,
      packageManager: this.selectedPackageManager, count: this.candidateCount };
    const previousProjectId = previous.project?.id;
    const sameProjectReload = isSameProjectReload(previousProjectId, candidate.id);
    if (!sameProjectReload) {
      this.projectSelectionRevision += 1;
      this.smartCleanupSourceGeneration += 1;
      this.usageCoordinator.invalidateProjectSource(previousProjectId);
      this.usageCoordinator.invalidateProjectSource(candidate.id);
    }

    const controllerBeforeReload = this.controller;
    const revalidation =
      controllerBeforeReload === undefined
        ? undefined
        : {
            controller: controllerBeforeReload,
            generationAtReadStart: controllerBeforeReload.beginRevalidation(path.join(candidate.folder.path, candidate.dir)),
          };
    revalidation?.controller.announceRevalidating(this.sink);

    this.observation.cancel();
    this.reloadGeneration += 1;
    const generation = this.reloadGeneration;
    this.fileChangeCoordinator.discardPending();

    const failed = (cause: unknown): BackgroundRefreshOutcome => {
      if (!(cause instanceof SyntaxError) && !(options.strict ? isExpectedFsError(cause, 'read') : isFsError(cause))) throw cause;
      if (this.disposed || generation !== this.reloadGeneration) return { status: 'superseded' };
      const settled = revalidation?.controller.settleProjectLoadFailure(cause, path.join(candidate.folder.path, candidate.dir), revalidation.generationAtReadStart);
      if (sameProjectReload && settled === false) return { status: 'superseded' };
      const error = this.toProtocolError(cause);
      this.usageCoordinator.finishSourceReload(candidate.id, this.usageCoordinator.sourceReloadToken(candidate.id), error);
      if (options.clearOnLoadFailure === true) {
        this.clearCurrentProjectForBranch(
          'The selected package.json disappeared while this branch was loading. Select a project and try again.',
          'ProjectChangedDuringBranchLoadError'
        );
        return readFailure = { status: 'failed', error };
      }
      if (!sameProjectReload && this.selectedProject === candidate) {
        this.clearCurrentProject();
        this.selectedProject = previous.project; this.selectedLockfilePath = previous.lockfilePath;
        this.selectedPackageManager = previous.packageManager; this.candidateCount = previous.count;
        if (previous.project !== undefined) this.setupFileWatchers(previous.project, path.join(previous.project.folder.path, previous.project.dir, 'package.json'));
      }
      this.sink.postMessage({ status: 'fatal-error', error });
      if (this.controller?.lastResultSnapshot() === null) this.clearCurrentProject();
      return readFailure = { status: 'failed', error };
    };
    let controller: DashboardController | undefined, readFailure: BackgroundRefreshOutcome | undefined;
    let applied = false;
    for (;;) {
      try {
        const project = await this.observeProject(candidate, () => {
          if (revalidation !== undefined) revalidation.generationAtReadStart = revalidation.controller.readGeneration(path.join(candidate.folder.path, candidate.dir));
          usageReloadToken = this.usageCoordinator.sourceReloadToken(candidate.id);
          return this.loadProjectMeasured(candidate, 'Packageawy project reload', options.strict);
        }, project => {
          const projectInfo = toProjectInfo(candidate);
          const canChangeProject = this.candidateCount > 1;
          const cacheKey = this.cacheKeyFor(candidate, project);
          if (revalidation === undefined) {
            controller = this.buildController(project, projectInfo, canChangeProject, cacheKey);
            this.controller = controller;
            applied = true;
          } else {
            controller = revalidation.controller;
            applied = controller.updateProjectSnapshot({ ...project, projectInfo, canChangeProject, cacheKey },
              revalidation.generationAtReadStart).structurallyCurrent;
          }
          if (!applied) return;
          this.selectedProject = candidate;
          this.setupFileWatchers(candidate, path.join(project.root, 'package.json'));
          this.selectedLockfilePath = project.lockfilePath;
        }, () => !this.disposed && generation === this.reloadGeneration, options.strict, failed);
        if (project === undefined) return { status: 'superseded' };
      } catch (cause) {
        if (!(cause instanceof SyntaxError) && !(options.strict ? isExpectedFsError(cause, 'read') : isFsError(cause))) throw cause;
        return failed(cause);
      }
      if (readFailure !== undefined) return readFailure;
      if (this.disposed || generation !== this.reloadGeneration) return { status: 'superseded' };
      if (applied) break;
    }
    if (controller === undefined) return { status: 'superseded' };
    const displaySettled = this.observation.displaySettled;
    // Same-project reloads retain stale rows. Project switches start a fresh table.
    const scanOutcome = sameProjectReload
      ? await controller.refreshInBackground(this.sink, 'structural', options.strict)
      : await controller.handleRefresh(this.sink, options.strict);
    const finalOutcome = await this.traceWait('display-settled', () => displaySettled);
    if (readFailure !== undefined) return readFailure;

    if (this.disposed || generation !== this.reloadGeneration) return { status: 'superseded' };

    if (this.observation.complete) this.usageCoordinator.finishSourceReload(candidate.id, usageReloadToken);
    this.requestAutomaticUsageRefresh({ force: options.forceUsageRecheck === true });

    await this.fileChangeCoordinator.flush();
    return finalOutcome ?? scanOutcome;
  }
  /**
   * Reloads the dashboard and then performs one bounded final disk reread.
   * Smart Cleanup uses this host-only evidence to prove that its completion
   * report belongs to the exact stable source which produced the refreshed
   * rows. Ordinary upgrade/removal callers use the normal reload path.
   */
  private async reloadAndCaptureFinalState(): Promise<SmartCleanupFinalRefreshEvidence | undefined> {
    const controller = this.controller;
    const candidate = this.selectedProject;
    if (controller === undefined || candidate === undefined || this.disposed) return undefined;
    let outcome = await this.reloadAndScan(candidate, { forceUsageRecheck: true, strict: true });
    // A late package-manager watcher event can invalidate a successful
    // mutation's scan. Retry once, without following a switched project or
    // controller. Persistent supersession leaves metrics unavailable.
    if (outcome?.status === 'superseded' && !this.disposed && !this.backgroundStopped &&
      candidate === this.selectedProject && controller === this.controller) {
      outcome = await this.reloadAndScan(candidate, { forceUsageRecheck: true, strict: true });
    }
    if (outcome?.status !== 'succeeded' || this.disposed || candidate !== this.selectedProject || controller !== this.controller) return undefined;
    const evidence = controller.smartCleanupFinalEvidence();
    if (evidence === null) return undefined;

    const generationAtReadStart = this.smartCleanupSourceGeneration;
    const confirmed = await this.loadProjectMeasured(candidate, 'Smart Cleanup final evidence reread', true);
    const generationAfterRead = this.smartCleanupSourceGeneration;
    if (this.disposed || candidate !== this.selectedProject || controller !== this.controller) return undefined;

    const confirmedSourceFingerprint = computeSourceFingerprint({
      manifestText: confirmed.manifestText,
      lockfileText: confirmed.lockfileText,
      lockfilePath: confirmed.lockfilePath,
      packageManager: confirmed.packageManager,
      importerId: confirmed.importerId,
      ...targetFingerprintField(confirmed.mutationTarget),
    });
    if (!sourceFingerprintsMatch(evidence.sourceFingerprint, confirmedSourceFingerprint)) return undefined;

    return {
      snapshot: evidence.snapshot,
      projectId: candidate.id,
      generationAtReadStart,
      generationAfterRead,
      sourceFingerprint: evidence.sourceFingerprint,
      confirmedSourceFingerprint,
    };
  }
  /**
   * Applies local transaction facts and starts their early display scan while
   * validation finishes. Previously queued events are represented by this read;
   * new watchers are installed immediately so later external edits retain the
   * normal structural-invalidation path.
   */
  private async readAndApplyMutationLocalState(): Promise<
    { project: ResolvedProject; structurallyCurrent: boolean } | undefined
  > {
    const candidate = this.selectedProject;
    const controller = this.controller;
    if (candidate === undefined || controller === undefined) return undefined;

    this.observation.cancel();
    this.reloadGeneration += 1;
    const generation = this.reloadGeneration;
    // Only events already queued before this read belong to the transaction
    // whose final state we are about to capture. Events arriving during the
    // read remain queued and are drained after the mutation lock is released.
    this.fileChangeCoordinator.discardPending();
    let generationAtReadStart = controller.beginRevalidation();
    let structurallyCurrent = false;
    const project = await this.observeProject(candidate, () => {
      generationAtReadStart = controller.readGeneration();
      return this.loadProjectMeasured(candidate, 'Packageawy post-upgrade local refresh', true);
    }, project => {
      if (project.root !== controller.root) return;
      controller.invalidateCache();
      structurallyCurrent = controller.updateProjectSnapshot({ ...project, projectInfo: toProjectInfo(candidate),
        canChangeProject: this.candidateCount > 1, cacheKey: this.cacheKeyFor(candidate, project) }, generationAtReadStart).structurallyCurrent;
      this.setupFileWatchers(candidate, path.join(project.root, 'package.json'));
      this.selectedLockfilePath = project.lockfilePath;
    }, () => !this.disposed && generation === this.reloadGeneration && candidate === this.selectedProject, true);
    if (project === undefined || this.disposed || generation !== this.reloadGeneration) return undefined;
    const readSettled = this.observation.readSettled;
    if (project !== undefined) fireAndForget(controller.refreshInBackground(this.sink, 'structural', true), this.onBackgroundError('background-refresh', false));
    const finalProject = await this.traceWait('read-settled', () => readSettled);
    if (this.disposed || generation !== this.reloadGeneration) return undefined;
    return finalProject === undefined ? undefined : { project: finalProject, structurallyCurrent };
  }

  private mutationEnrichment:
    | {
        refreshId: string;
        packageName: string;
        state: 'running' | 'succeeded' | 'failed' | 'cancelled' | 'superseded';
      }
    | undefined;
  /** Starts only the derived/network phase after local facts are already visible. */
  private async refreshMutationEnrichmentInBackground(
    refreshId: string,
    packageName: string,
    structurallyCurrent = true
  ): Promise<void> {
    const controller = this.controller;
    const lifecycle = { refreshId, packageName, state: 'running' as const };
    this.mutationEnrichment = lifecycle;
    if (classifyMutationEnrichmentStart(structurallyCurrent) === 'superseded') {
      // A watcher advanced while the final local read was in flight. That
      // read may still supply useful display facts, but it cannot seed a
      // targeted scan or authorize "applied". The retained watcher burst
      // owns the structurally authoritative reload after lock release.
      this.mutationEnrichment = { ...lifecycle, state: 'superseded' };
      this.sink.postMessage({
        status: 'upgrade-enrichment-result',
        refreshId,
        package: packageName,
        outcome: 'superseded',
      });
      return;
    }
    if (controller === undefined) {
      this.mutationEnrichment = { ...lifecycle, state: 'failed' };
      this.sink.postMessage({
        status: 'upgrade-enrichment-result',
        refreshId,
        package: packageName,
        outcome: 'failed',
        error: { code: 'NO_PROJECT', message: 'The project is not available for dependency data refresh.' },
      });
      return;
    }
    await controller.refreshInBackground(this.sink, 'local-mutation').then((outcome) => {
      if (this.disposed) return;
      const current = this.mutationEnrichment;
      const terminalOutcome = current === lifecycle ? outcome : { status: 'superseded' as const };
      if (current === lifecycle) {
        this.mutationEnrichment = { ...lifecycle, state: terminalOutcome.status };
      }
      this.sink.postMessage({
        status: 'upgrade-enrichment-result',
        refreshId,
        package: packageName,
        outcome: terminalOutcome.status,
        ...(terminalOutcome.status === 'failed' ? { error: terminalOutcome.error } : {}),
      });
      if (terminalOutcome.status !== 'succeeded' || this.controller !== controller) return;
      this.requestAutomaticUsageRefresh({ force: true });
    }).catch((error: unknown) => {
      // Logged only, but the webview is showing this refresh as running: end it
      // as failed so Retry comes back.
      this.reportRuntimeFailure('background-refresh', error, false);
      if (this.disposed || this.mutationEnrichment !== lifecycle) return;
      this.mutationEnrichment = { ...lifecycle, state: 'failed' };
      const answer = failedRequestSettlement({ type: 'retry-upgrade-enrichment', refreshId }, packageName);
      if (answer !== undefined) this.sink.postMessage(answer);
    });
  }

  /** Replays only the exact failed/cancelled lifecycle named by the webview. */
  private async retryMutationEnrichment(refreshId: string): Promise<void> {
    const lifecycle = this.mutationEnrichment;
    if (!canRetryMutationEnrichment(lifecycle, refreshId) || lifecycle === undefined) return;
    await this.refreshMutationEnrichmentInBackground(lifecycle.refreshId, lifecycle.packageName);
  }

  private requestAutomaticUsageRefresh(options: { force?: boolean } = {}): void {
    if (this.disposed || this.backgroundStopped) return;
    this.automaticUsagePending = true;
    this.automaticUsageForce ||= options.force === true;
    if (!this.automaticUsageReleased) return;
    const force = this.automaticUsageForce;
    this.automaticUsagePending = false;
    this.automaticUsageForce = false;
    fireAndForget(this.usageCoordinator.requestBackgroundUsageRefresh({ force }), this.onBackgroundError('usage-refresh', false));
  }

  private async settleStartupPreparation(): Promise<void> {
    while (this.startup !== undefined && !this.disposed) {
      const startup = this.startup;
      await startup.preparation;
      // A newer pre-ready target replaced it while waiting. Wait for that one.
      if (this.startup === startup) return;
    }
  }

  /** Discovery and disk reads are speculative too. Never select or write from an old request. */
  private startStartup(): void {
    this.observation.cancel();
    this.startupGeneration += 1;
    this.reloadGeneration += 1;
    const previousProjectId = this.selectedProject?.id;
    this.controller?.dispose();
    this.controller = undefined;
    this.pending = undefined;
    // Change selection before discovery so a held watcher read cannot apply
    // its old project's data, even while the replacement is being discovered.
    this.selectedProject = undefined;
    this.selectedPackageManager = null;
    this.usageCoordinator.invalidateProjectSource(previousProjectId);
    this.automaticUsagePending = false;
    this.automaticUsageForce = false;
    this.fileChangeCoordinator.discardPending();
    this.disposeWatchers();
    this.gitWatcherSetupGeneration += 1;
    this.gitHeadWatcher?.dispose();
    this.gitHeadWatcher = undefined;
    this.gitWatchedProjectPath = undefined;
    const startup: NonNullable<DashboardPanel['startup']> = {
      generation: this.startupGeneration, preparation: Promise.resolve(),
    };
    this.startup = startup;
    const requested = this.requestedManifestPath;
    const isCurrent = (): boolean => !this.disposed && startup.generation === this.startupGeneration;
    const failed = (cause: unknown): BackgroundRefreshOutcome => {
      const error = this.toProtocolError(cause);
      if (isCurrent()) { startup.error = error; this.sink.postMessage({ status: 'fatal-error', error }); }
      return { status: 'failed', error };
    };
    startup.preparation = (async () => {
      const performance = createPerformanceSession('Packageawy project load', this.performanceEnabled());
      try {
        // A discovery failure leaves early start. The first ready then runs
        // today's selection flow, which reports it in the usual way.
        const candidates = await discoverProjects(this.platform, performance).catch(() => undefined);
        if (candidates === undefined || !isCurrent()) return;
        const candidate = requested === undefined
          ? (candidates.length === 1 ? candidates[0] : undefined)
          : findProjectForManifest(candidates, requested);
        if (candidate === undefined) return;
        startup.candidate = candidate;
        this.candidateCount = candidates.length;
        this.selectedProject = candidate;
        await this.observeProject(candidate, () => loadProject(this.platform, candidate, performance), project => {
          this.setupFileWatchers(candidate, path.join(project.root, 'package.json'));
          this.selectedLockfilePath = project.lockfilePath;
          const controller = this.buildController(project, toProjectInfo(candidate), candidates.length > 1,
            this.cacheKeyFor(candidate, project));
          this.controller = controller;
          startup.controller = controller;
        }, isCurrent, false, failed);
        if (isCurrent()) startup.controller?.startStartup(this.sink);
      } catch (cause) {
        if (isCurrent()) failed(cause);
      } finally {
        performance.finish();
      }
    })();
  }

  /**
   * Project resolution is async and can fail (no folder open, no package.json,
   * or the user cancels the initial picker). That is reported as fatal-error
   * over the same channel rather than thrown during construction, so the
   * panel still opens and shows a retryable state: clicking Retry re-sends
   * `ready`, which runs this whole selection flow again from scratch.
   */
  private async ensureController(strict = false): Promise<DashboardController | undefined> {
    if (this.controller === undefined && this.startup !== undefined) await this.startup.preparation;
    if (this.disposed) return undefined;
    if (this.controller !== undefined) return this.controller;
    if (this.pending === undefined) {
      if (this.shownDashboardStatus !== undefined) this.sink.postMessage({ status: 'loading' });
      this.pending = shareRequest(this.traceWait('controller-creation', () => this.createController(strict)));
    }
    const pending = this.pending;
    const controller = await joinRequest(pending);
    if (this.pending !== pending || this.disposed) return undefined;
    if (controller === undefined) this.pending = undefined;
    return controller;
  }

  private async createController(strict = false): Promise<DashboardController | undefined> {
    const performance = createPerformanceSession('Packageawy project load', this.performanceEnabled());
    const generation = this.reloadGeneration;
    const isCurrent = (): boolean => !this.disposed && generation === this.reloadGeneration;
    const failed = (cause: unknown): BackgroundRefreshOutcome => {
      const error = this.toProtocolError(cause);
      if (isCurrent()) this.sink.postMessage({ status: 'fatal-error', error });
      return { status: 'failed', error };
    };
    try {
      const candidate = await this.selectInitialProject(performance, isCurrent);
      if (!isCurrent() || candidate === undefined) return undefined;
      this.selectedProject = candidate;
      const initial = await this.observeProject(candidate, () => loadProject(this.platform, candidate, performance, undefined, strict), project => {
        this.selectedProject = candidate;
        this.setupFileWatchers(candidate, path.join(project.root, 'package.json'));
        this.selectedLockfilePath = project.lockfilePath;
        this.controller = this.buildController(project, toProjectInfo(candidate), this.candidateCount > 1,
          this.cacheKeyFor(candidate, project));
      }, isCurrent, strict);
      if (!isCurrent() || initial === undefined) return undefined;
      const controller = this.controller, readSettled = this.observation.readSettled;
      controller?.startStartup(this.sink);
      const project = await this.traceWait('read-settled', () => readSettled);
      return isCurrent() && project !== undefined ? controller : undefined;
    } catch (cause) {
      if (!isCurrent()) return undefined;
      failed(cause);
      this.controller?.dispose();
      this.controller = undefined;
      return undefined;
    } finally {
      performance.finish();
    }
  }

  /**
   * Zero candidates: the existing "no project" error. One: silently
   * auto-selected, no prompt. Two or more: a QuickPick: cancelling it
   * leaves the panel in the same retryable fatal-error state as zero
   * candidates, distinguished only by the message, since there is no
   * "currently selected project" yet to fall back to on a first-ever open.
   */
  private async selectInitialProject(performance: PerformanceRecorder, isCurrent: () => boolean): Promise<DiscoveredProject | undefined> {
    const candidates = await discoverProjects(this.platform, performance);
    if (!isCurrent()) return undefined;
    this.candidateCount = candidates.length;

    const requested = this.requestedManifestPath;
    this.requestedManifestPath = undefined;
    if (requested !== undefined) {
      const target = findProjectForManifest(candidates, requested);
      if (target !== undefined) return target;
      this.platform.showInformationMessage(OPEN_MANIFEST_UNAVAILABLE_MESSAGE);
    }

    if (candidates.length === 0) {
      this.sink.postMessage({
        status: 'fatal-error',
        error: { code: 'NoProjectFoundError', message: 'No package.json was found in this workspace.' },
      });
      return undefined;
    }
    if (candidates.length === 1) return candidates[0];

    const picked = await pickProject(this.platform, candidates);
    if (!isCurrent()) return undefined;
    if (picked === undefined) {
      this.sink.postMessage({
        status: 'fatal-error',
        error: { code: 'NoProjectSelectedError', message: 'Select a project to see its dependencies.' },
      });
      return undefined;
    }
    return picked;
  }

  private buildController(
    project: ResolvedProject,
    projectInfo: SelectedProjectInfo,
    canChangeProject: boolean,
    cacheKey: string
  ): DashboardController {
    this.selectedPackageManager = project.packageManager;
    return new DashboardController({
      onScanSettled: () => this.observation.resumeRetry(),
      ...project,
      httpClient: this.httpClient,
      etagStore: this.etagStore,
      auditRunner: this.auditRunner,
      projectInfo,
      canChangeProject,
      buildInfo: this.buildInfo,
      projectCacheStore: this.projectCacheStore,
      cacheKey,
      ttlMinutesProvider: this.ttlMinutesProvider,
      performanceEnabled: this.performanceEnabled,
      progressEnabled: true,
      scanGeneration: () => this.reloadGeneration,
      publicAdvisoryCheckEnabled: this.publicAdvisoryCheckEnabled,
      kev: this.kev,
      log: (line) => this.platform.log?.(line),
    });
  }

  private readonly publicAdvisoryCheckEnabled = (root: string): boolean =>
    this.platform.getSetting<boolean>(PUBLIC_ADVISORY_CHECK_SETTING, true, root);

  private readonly performanceEnabled = (): boolean =>
    this.platform.getSetting<boolean>('debug.performance', false);

  private toProtocolError(cause: unknown): ProtocolError {
    return dashboardError(cause, (line) => this.platform.log?.(line));
  }

  private async observeProject(candidate: DiscoveredProject, discover: () => Promise<ResolvedProject>,
    publish: (project: ResolvedProject, complete: boolean) => void, isCurrent: () => boolean, strict = false,
    failed?: (cause: unknown) => BackgroundRefreshOutcome | void): Promise<ResolvedProject | undefined> {
    if (this.backgroundStopped) {
      this.observation.displaySettled = Promise.resolve();
      this.observation.readSettled = Promise.resolve(undefined);
      const project = await discover();
      if (!isCurrent()) return undefined;
      publish(project, false);
      this.controller?.setObservationComplete(false);
      this.controller?.setObservationPending(true);
      this.observation.complete = false;
      this.observation.readSettled = Promise.resolve(project);
      return project;
    }
    return displayBeforeObservation({ observation: this.observation, candidate, discover, publish, current: isCurrent, strict,
      applied: (project, complete) => {
        this.selectedLockfilePath = project.lockfilePath; this.selectedPackageManager = project.packageManager;
        if (complete) this.fileChangeCoordinator.discardPending();
      },
      snapshot: project => ({ ...project, projectInfo: toProjectInfo(candidate), canChangeProject: this.candidateCount > 1,
        cacheKey: this.cacheKeyFor(candidate, project) }),
      controller: () => this.controller, sink: this.sink,
      failed });
  }

  private postObservationStatus(show = this.observation.showNote, pending = this.observation.pending): void {
    if (!show && !pending && this.shownDashboardStatus === 'fatal-error') { this.observationStatusSent = false; return; }
    if (!show && !pending && !this.observationStatusSent) return;
    this.observationStatusSent = show || pending;
    const lastCheckedAt = this.controller?.displayValidationTime();
    this.sink.postMessage({ status: 'watch-observation', complete: this.observation.complete, pending,
      showNote: show, ...(lastCheckedAt === undefined ? {} : { lastCheckedAt }) });
  }

  private async loadProjectMeasured(candidate: DiscoveredProject, operation: string, strict = false): Promise<ResolvedProject> {
    const performance = createPerformanceSession(operation, this.performanceEnabled());
    try {
      return await loadProject(this.platform, candidate, performance, undefined, strict);
    } finally {
      performance.finish();
    }
  }

  private cacheKeyFor(candidate: DiscoveredProject, project: ResolvedProject): string {
    return deriveProjectCacheKey(candidate.id, project.registry, project.packageManager, project.resolvedRegistry.scoped, project.resolvedRegistry.blocked);
  }

  private readonly ttlMinutesProvider = (): number => {
    const raw = this.platform.getSetting<number>('cacheTtlMinutes', DEFAULT_TTL_MINUTES);
    return effectiveTtlMinutes(raw);
  };

  private onBackgroundTick(): void {
    if (this.disposed || this.backgroundStopped || !this.webviewReady || this.upgradeCoordinator.isBusy()) return;
    if (this.controller === undefined) {
      fireAndForget(this.presentDashboard(), this.onBackgroundError('background-refresh', false));
      return;
    }
    if (!this.controller.needsBackgroundRefresh()) return;
    const controller = this.controller;
    // A failed timed refresh keeps the last table. It is logged, and the next tick tries again.
    fireAndForget(controller.refreshInBackground(this.sink, 'time').then((outcome) => {
      if (outcome.status !== 'succeeded' || this.disposed || this.controller !== controller) return;
      this.requestAutomaticUsageRefresh();
    }), this.onBackgroundError('background-refresh', false));
  }

  private disposeWatchers(): void {
    this.projectCompatibilitySourceWatcher?.dispose();
    this.projectCompatibilitySourceWatcher = undefined;
    if (this.invalidationTimer !== undefined) {
      this.timers.clearTimeout(this.invalidationTimer);
      this.invalidationTimer = undefined;
    }
    if (this.projectCompatibilityInvalidationTimer !== undefined) {
      this.timers.clearTimeout(this.projectCompatibilityInvalidationTimer);
      this.projectCompatibilityInvalidationTimer = undefined;
    }
    this.releaseSourceEventBatch?.();
    this.releaseSourceEventBatch = undefined;
  }

  private setupGitHeadWatcher(manifestPath: string): void {
    if (this.backgroundStopped) return;
    if (this.gitWatchedProjectPath === manifestPath && this.gitHeadWatcher !== undefined) return;
    this.gitHeadWatcher?.dispose();
    this.gitHeadWatcher = undefined;
    this.gitWatchedProjectPath = manifestPath;
    this.gitWatcherSetupGeneration += 1;
    const setupGeneration = this.gitWatcherSetupGeneration;
    // The Git adapter also waits for repositories discovered after activation.
    fireAndForget(this.platform.watchGitHead(manifestPath, (headMoved) => {
      if (setupGeneration === this.gitWatcherSetupGeneration) this.onGitHeadChanged(headMoved);
    }).then((watcher) => {
      if (this.disposed || this.backgroundStopped || setupGeneration !== this.gitWatcherSetupGeneration) {
        watcher?.dispose();
        return;
      }
      this.gitHeadWatcher = watcher;
      if (watcher === undefined) this.gitWatchedProjectPath = undefined;
    }), this.onBackgroundError('git-watcher', false));
  }

  private onGitHeadChanged(headMoved = true): void {
    if (this.disposed || this.backgroundStopped) return;
    if (headMoved) this.gitHeadGeneration += 1;
    this.observation.cancel();
    this.branchProjectPickerCancellation?.cancel();
    // Supersede an in-flight reload immediately. The debounced reconciliation
    // below owns the first snapshot that may become authoritative on this HEAD.
    this.reloadGeneration += 1;
    this.controller?.beginRevalidation();
    this.controller?.announceRevalidating(this.sink);
    this.projectCompatibilitySourceGeneration += 1;
    this.smartCleanupSourceGeneration += 1;
    // Retain the visible request across the whole branch transition. Only the
    // accepted reload may release this hold; later source events preserve it.
    this.usageCoordinator.invalidateProjectSource(this.selectedProject?.id, { replaceUsage: true, waitForReload: true });
    this.upgradeCoordinator.handleDependencySourceChanged();
    this.fileChangeCoordinator.discardPending();
    if (this.invalidationTimer !== undefined) {
      this.timers.clearTimeout(this.invalidationTimer);
      this.invalidationTimer = undefined;
    }
    if (this.projectCompatibilityInvalidationTimer !== undefined) {
      this.timers.clearTimeout(this.projectCompatibilityInvalidationTimer);
      this.projectCompatibilityInvalidationTimer = undefined;
    }
    this.releaseSourceEventBatch?.();
    this.releaseSourceEventBatch = undefined;
    this.branchChangeCoordinator.notify();
  }

  /** Supersede all work and return to the ordinary full discovery/load path. */
  private clearCurrentProject(): void {
    this.reloadGeneration += 1;
    this.observation.cancel();
    this.startupGeneration += 1;
    this.startup = undefined;
    this.branchProjectPickerCancellation?.cancel();
    this.usageCoordinator.invalidateProjectSource(this.selectedProject?.id);
    this.automaticUsagePending = false;
    this.automaticUsageForce = false;
    this.fileChangeCoordinator.discardPending();
    this.controller?.dispose();
    this.controller?.invalidateCache();
    this.controller = undefined;
    this.pending = undefined;
    this.selectedProject = undefined;
    this.selectedPackageManager = null;
    this.selectedLockfilePath = null;
    this.candidateCount = 0;
    this.observation.reset();
    this.disposeWatchers();
    this.gitWatcherSetupGeneration += 1;
    this.gitHeadWatcher?.dispose();
    this.gitHeadWatcher = undefined;
    this.gitWatchedProjectPath = undefined;
  }

  private clearCurrentProjectForBranch(message: string, code: string): void {
    this.clearCurrentProject();
    this.sink.postMessage({ status: 'fatal-error', error: { code, message } });
  }

  private async pickBranchProject(
    candidates: readonly DiscoveredProject[]
  ): Promise<DiscoveredProject | undefined> {
    const cancellation = new CancellationTokenSource();
    this.branchProjectPickerCancellation = cancellation;
    try {
      return await pickProject(this.platform, candidates, cancellation.token);
    } finally {
      if (this.branchProjectPickerCancellation === cancellation) {
        this.branchProjectPickerCancellation = undefined;
      }
      cancellation.dispose();
    }
  }

  private async reconcileAfterGitHeadChange(headGeneration: number): Promise<void> {
    // Startup installs HEAD watchers too. Reconciliation may need a picker,
    // so keep its pending event until the first ready can present that UI.
    if (this.disposed || !this.webviewReady || !this.branchChangeCoordinator.hasPending) return;
    if (this.upgradeCoordinator.isMutationBusy()) return;
    const previous = this.selectedProject;
    const performance = createPerformanceSession('Packageawy branch reconciliation', this.performanceEnabled());
    let candidates: DiscoveredProject[];
    try {
      candidates = await discoverProjects(this.platform, performance);
    } catch (cause) {
      performance.finish({ failed: true });
      if (this.upgradeCoordinator.isMutationBusy()) return;
      if (this.disposed || !this.branchChangeCoordinator.claim(headGeneration)) return;
      this.clearCurrentProjectForBranch(this.toProtocolError(cause).message, 'BranchReconciliationError');
      return;
    }
    performance.finish({ candidates: candidates.length });
    if (this.upgradeCoordinator.isMutationBusy()) return;
    if (this.disposed || !this.branchChangeCoordinator.hasPending) return;
    const decision = reconcileProjectCandidates(previous, candidates);
    // Claim this exact HEAD before any panel mutation or QuickPick. A newer
    // HEAD makes the claim fail and leaves all current state untouched.
    if (!this.branchChangeCoordinator.claim(headGeneration)) return;
    this.reconcileControllerRoots(candidates);
    this.candidateCount = candidates.length;

    if (decision.kind === 'none') {
      this.clearCurrentProjectForBranch(
        'No package.json was found on this branch.',
        'NoProjectFoundOnBranchError'
      );
      return;
    }

    if (decision.kind === 'selection-required') {
      this.clearCurrentProjectForBranch(
        'Select a project to see dependencies on this branch.',
        'NoProjectSelectedOnBranchError'
      );
      const picked = await this.pickBranchProject(decision.candidates);
      if (this.upgradeCoordinator.isMutationBusy()) {
        this.branchChangeCoordinator.deferClaimed(headGeneration);
        return;
      }
      if (this.disposed || !this.branchChangeCoordinator.isCurrent(headGeneration)) return;
      if (picked === undefined) return;
      await this.reloadAndScan(picked, { clearOnLoadFailure: true });
      return;
    }

    await this.reloadAndScan(decision.candidate, { clearOnLoadFailure: true });
    // HEAD events cancel the ordinary file debounce. Revalidate retained
    // upgrade evidence against the reconciled project as well, even when only
    // source/config contents (not dependency versions) changed on this branch.
    fireAndForget(this.upgradeCoordinator.checkOpenAnalysisFreshness(), this.onBackgroundError('freshness-check', false));
  }

  private setupFileWatchers(candidate: DiscoveredProject, manifestPath: string): void {
    // After a failure, a read-only refresh must not bring the watchers back.
    if (this.backgroundStopped) return;
    this.setupGitHeadWatcher(manifestPath);
    if (this.sourceWatchedProjectId === candidate.id && this.projectCompatibilitySourceWatcher !== undefined) return;
    this.disposeWatchers();
    this.sourceWatchedProjectId = candidate.id;
    this.projectCompatibilitySourceGeneration += 1;

    const projectBase = candidate.dir === ''
      ? candidate.folder.path
      : path.join(candidate.folder.path, candidate.dir);
    const onProjectCompatibilitySourceEvent = (filePath: string): void => {
      if (!shouldInvalidateSourceEvidence(this.platform, projectBase, filePath)) return;
      this.releaseSourceEventBatch ??= this.usageCoordinator.holdSourceEventBatch(candidate.id);
      this.projectCompatibilitySourceGeneration += 1;
      this.smartCleanupSourceGeneration += 1;
      this.usageCoordinator.invalidateProjectSource(candidate.id, { replaceUsage: true });
      this.upgradeCoordinator.handleProjectSourceChanged();
      // A bounded collection window: continuous relevant events cannot keep
      // moving the refresh deadline, and pending usage keeps one owner.
      if (this.projectCompatibilityInvalidationTimer !== undefined) return;
      this.projectCompatibilityInvalidationTimer = this.timers.setTimeout(() => {
        this.projectCompatibilityInvalidationTimer = undefined;
        this.releaseSourceEventBatch?.();
        this.releaseSourceEventBatch = undefined;
        fireAndForget(this.upgradeCoordinator.checkOpenAnalysisFreshness(), this.onBackgroundError('freshness-check', false));
        if (!this.branchChangeCoordinator.hasPending) {
          this.requestAutomaticUsageRefresh();
        }
      }, FILE_EVENT_DEBOUNCE_MS);
    };
    this.projectCompatibilitySourceWatcher = watchSourceEvidenceFiles(
      this.platform, projectBase,
      onProjectCompatibilitySourceEvent
    );

  }

  /**
   * Host-owned debounce timing for the actual reload, but eligibility is
   * invalidated synchronously, right here, before any of that: a stale-or-
   * revalidating source must never authorize an Upgrade, and waiting for the
   * debounce would leave that gap open for the whole ~300ms window (or
   * longer, coalesced across a burst) between the file actually changing and
   * the reload it schedules actually running. `announceRevalidating` is
   * called synchronously in the same breath, not deferred until `run()`
   * eventually starts: this is the actual source of "revalidating" the
   * webview needs to see immediately: without it, the table would still show
   * `ready` (Upgrade buttons enabled) for the whole debounce window even
   * though the host has already revoked eligibility for it.
   */
  private onWatchedFileEvent(kind: FileChangeKind, preparing = false): void {
    if (this.disposed || this.backgroundStopped) return;
    this.controller?.beginRevalidation();
    this.controller?.announceRevalidating(this.sink);
    this.smartCleanupSourceGeneration += 1;
    this.usageCoordinator.invalidateProjectSource(this.selectedProject?.id, { replaceUsage: true, waitForReload: true });
    this.upgradeCoordinator.handleDependencySourceChanged();
    if (this.branchChangeCoordinator.hasPending) return;
    this.fileChangeCoordinator.notify(kind);
    if (preparing) return;
    if (this.invalidationTimer !== undefined) this.timers.clearTimeout(this.invalidationTimer);
    this.invalidationTimer = this.timers.setTimeout(() => {
      this.invalidationTimer = undefined;
      fireAndForget(this.fileChangeCoordinator.flush(), this.onBackgroundError('file-reload'));
      // A watcher event only requests revalidation. Compare the retained
      // review's exact dependency and consumed source evidence before showing
      // a stale warning. No-op saves must not revoke completed results.
      fireAndForget(this.upgradeCoordinator.checkOpenAnalysisFreshness(), this.onBackgroundError('freshness-check', false));
    }, FILE_EVENT_DEBOUNCE_MS);
  }

  /**
   * The actual reload behind a watcher-triggered invalidation: called by
   * `fileChangeCoordinator` only once it has decided this burst is current
   * and not superseded. Always re-reads the selected project from disk
   * (never rescans the controller's old construction-time strings), and
   * never posts `loading`: `reloadControllerFromDisk`'s `refreshInBackground`
   * call leaves whatever is already rendered on screen exactly as it is
   * until (and unless) the new scan actually completes.
   *
   * `generation` alone is not enough to decide "is this still about the
   * right project," even though `this.reloadGeneration` is what
   * `reloadAndScan` bumps on every switch: it bumps that counter before
   * awaiting its `loadProject` call, but only assigns `this.selectedProject`
   * after that await resolves and its generation check passes. In the
   * gap between those two points, `this.reloadGeneration` already reflects
   * the switch-in-progress while `this.selectedProject` still reads as the
   * old project, so a watcher event for the old project, coalesced via
   * `fileChangeCoordinator` with that same new generation number (read live
   * off `this.reloadGeneration` at notify/drain time), would pass a
   * generation-only check despite genuinely being about the wrong project.
   * `candidate` is captured once, below, at the very start of this method,
   * every place this method re-checks "is this still current" compares
   * against that same captured reference, not just the generation number.
   */
  private async reloadAfterFileChange(kinds: ReadonlySet<FileChangeKind>, generation: number): Promise<void> {
    const candidate = this.selectedProject;
    const controller = this.controller;
    if (candidate === undefined) return;
    if (controller === undefined) { await this.reloadAndScan(candidate); return; }
    // Every drained coordinator iteration is its revalidation attempt,
    // called again here even though `onWatchedFileEvent` already called it
    // for the raw event that led here, so that a burst drained automatically
    // after a held-open reload (see FileChangeCoordinator's self-draining)
    // is also covered, not just the first event of a burst. Captured (not
    // discarded) so `updateProjectSnapshot` (inside `reloadControllerFromDisk`
    // below) can tell whether anything else called `beginRevalidation()`
    // while this disk read was in flight. See that method's doc.
    let usageReloadToken = this.usageCoordinator.sourceReloadToken(candidate.id);
    let generationAtReadStart = controller.beginRevalidation();
    controller.announceRevalidating(this.sink);
    const previousLockfilePath = this.selectedLockfilePath;

    // Evict every member's shared-lockfile cache before reload, so the newly
    // persisted entry survives this burst's invalidation.
    if (kinds.has('lockfile') && previousLockfilePath !== null) {
      this.projectCacheStore.deleteByLockfilePath(previousLockfilePath);
    }

    let outcome, readFailed = false, displaySettled = Promise.resolve() as DashboardObservation['displaySettled'];
    const failed = (cause: unknown): void => {
      if (this.disposed || this.backgroundStopped || generation !== this.reloadGeneration || candidate !== this.selectedProject) return;
      if (!controller.settleProjectLoadFailure(cause, path.join(candidate.folder.path, candidate.dir), generationAtReadStart)) return;
      readFailed = true;
      this.usageCoordinator.finishSourceReload(candidate.id, this.usageCoordinator.sourceReloadToken(candidate.id), this.toProtocolError(cause));
      this.sink.postMessage({ status: 'fatal-error', error: this.toProtocolError(cause) });
    };
    try {
      outcome = await reloadControllerFromDisk({
        candidate,
        controller,
        canChangeProject: this.candidateCount > 1,
        sink: this.sink,
        source: this.reloadSource,
        generationAtReadStart,
        prepare: async (discover, publish) => {
          const project = await this.observeProject(candidate, () => {
            generationAtReadStart = controller.readGeneration();
            usageReloadToken = this.usageCoordinator.sourceReloadToken(candidate.id);
            return discover() as Promise<ResolvedProject>;
          }, project => publish(project, generationAtReadStart), () => !this.disposed && !this.backgroundStopped &&
            generation === this.reloadGeneration && candidate === this.selectedProject, false, failed);
          displaySettled = this.observation.displaySettled;
          return project;
        },
        isStillCurrent: () => !this.disposed && !this.backgroundStopped &&
          generation === this.reloadGeneration && candidate === this.selectedProject,
      });
      await this.traceWait('display-settled', () => displaySettled);
    } catch (cause) { failed(cause); return; }
    if (this.disposed || readFailed || !outcome.applied) return;

    // Recheck ownership after the network scan as well as the disk read.
    if (generation !== this.reloadGeneration || candidate !== this.selectedProject) return;

    if (this.observation.complete) this.usageCoordinator.finishSourceReload(candidate.id, usageReloadToken);
    // The watcher event cleared the likely-unused findings. Bring them back
    // for the new source. Some editors report a change only after the
    // change's own refresh has already run.
    this.requestAutomaticUsageRefresh();
  }
}
