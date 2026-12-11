/**
 * Host-side coordinator for on-demand usage analysis: "Where is this
 * used?" (one package) and "Analyze cleanup" (every direct dependency),
 * sharing the same analyzer (usageAnalyzer.ts) and the same trusted
 * reference store (usageReferenceStore.ts).
 *
 * One source scan runs at a time. Foreground cleanup can observe a compatible
 * background scan or wait for another scan to finish. Entirely read-only:
 * no manifest/lockfile write, so it never needs the panel's mutation lock.
 *
 * Caching: an in-memory, per-project, per-package cache keyed by both the
 * manifest/lockfile source fingerprint and a watcher-owned source/config
 * generation, with a short TTL as a secondary bound. Relevant file events
 * synchronously advance only the selected project's generation, so stale
 * entries and in-flight publications are rejected without fingerprinting or
 * retaining the source tree.
 *
 * "Analyze cleanup" also runs automatically: quietly, in the background,
 * never as part of the initial loading skeleton: after dependency data
 * settles: first open, manual Refresh, and every successful Upgrade/Remove
 * (single, bulk, or Smart). `requestBackgroundUsageRefresh` is the single
 * entry point every one of those callers uses. See its doc for how a
 * request that can't run immediately (another usage analysis in flight, or
 * the panel's upgrade/remove mutation lock still held) is retried once
 * whatever was blocking it clears, instead of being silently dropped.
 * `background: true` on `handleAnalyzeCleanup` (only ever set by that
 * mechanism) skips the VS Code progress notification and the
 * `cleanup-analyzing` posts, and swallows failures instead of surfacing a
 * `cleanup-error` banner, so it never disables toolbar actions or announces
 * itself: badges simply appear once the result lands. An explicit user
 * click is never `background` and keeps today's visible progress/error UI.
 */

import * as path from 'node:path';
import { sourceEvidencePending } from './sourceEvidenceFiles.js';
import { randomUUID } from 'node:crypto';
import { bindRequest, currentRequestContext, withoutRequest } from '../requestContext.js';
import { dashboardProjectId } from '../projectIdentity.js';

import { buildDependencyGraph } from '../../core/lockfile/build.js';
import { parseManifest } from '../../core/manifest/parse.js';
import type { Manifest } from '../../core/manifest/parse.js';
import { computeSourceFingerprint } from '../../core/cache/sourceFingerprint.js';
import { targetFingerprintField } from '../mutationTarget.js';
import type { ProjectSourceFingerprint } from '../../core/cache/sourceFingerprint.js';
import { buildUnusedFinding } from '../../core/usage/unused.js';
import type { DependencyReference, DependencyUsageResult } from '../../core/usage/types.js';
import type { DependencyFinding } from '../../core/hygiene/types.js';
import { buildWhyInstalledIndex } from '../../core/hygiene/whyInstalled.js';
import { isFrameworkConventionPackage } from '../../core/usage/frameworkConventions.js';
import { buildPeerRequirementIndex, peerRequirementsFor } from '../../core/upgrade/peerRequirement.js';
import type { PeerRequirementEvidence } from '../../core/upgrade/peerRequirement.js';
import type { DependencyGraph } from '../../core/types.js';
import { stillRequiredBy } from '../../core/upgrade/removeImpact.js';
import { assessRemoval } from '../../core/upgrade/removalAssessment.js';
import { createPerformanceSession } from '../../core/performance/measurement.js';
import type { DashboardController, MessageSink } from '../dashboardController.js';
import { CancellationTokenSource } from '../platform/cancellation.js';
import type { HostPlatform, ProgressReporter, WorkspaceFolder } from '../platform/hostPlatform.js';
import type { DiscoveredProject } from '../projectResolution.js';
import type { UsageCorrelation, UsageRequestContext, ProtocolError, RemovalImpactAssessment } from '../webviewProtocol.js';
import { shouldRunBackgroundUsageRefresh } from './backgroundUsageRefreshGate.js';
import type { ProjectUsageAnalysisMarker } from './backgroundUsageRefreshGate.js';
import { analyzeDependencyUsage } from './usageAnalyzer.js';
import { projectPrettierMajor } from '../../core/usage/prettierPlugins.js';
import {
  UsageAnalysisState,
  ForegroundUsageOperationRegistry,
  foregroundUsageBusyMessage,
  canJoinBackgroundUsageScan,
  shouldCancelUnderlyingUsageScan,
  usageScanFailureAudience,
  usageSourceIdentitiesMatch,
  USAGE_ANALYSIS_REUSE_MS,
  type UsageSourceIdentity,
} from './usageAnalysisState.js';
import { outsideConfigProofs, revalidateOutsideConfigProofs } from './outsideConfigProof.js';
import type { OutsideConfigProof } from './outsideConfigProof.js';
import { UsageReferenceStore } from './usageReferenceStore.js';

/**
 * Peer requirements from the project's lockfile, used to keep peer-required
 * packages out of "likely unused". A lockfile the graph builder cannot read
 * only loses this evidence. It never fails the cleanup analysis.
 */
function cleanupPeerRequirementLookup(
  root: string,
  source: DashboardController['upgradeSource']
): (packageName: string) => PeerRequirementEvidence[] {
  let graph: DependencyGraph;
  try {
    graph = buildDependencyGraph({
      root,
      manifest: parseManifest(source.manifestText),
      lockfileText: source.lockfileText,
      packageManager: source.packageManager,
      importerId: source.importerId,
    });
  } catch {
    return () => [];
  }
  const index = buildPeerRequirementIndex(graph);
  const noRemovals = new Set<string>();
  return (packageName) => peerRequirementsFor(graph, packageName, noRemovals, index);
}

function prettierMajorFor(root: string, source: DashboardController['upgradeSource']): number | null {
  let manifest: Manifest;
  try {
    manifest = parseManifest(source.manifestText);
  } catch {
    return null;
  }
  try {
    const graph = buildDependencyGraph({
      root,
      manifest,
      lockfileText: source.lockfileText,
      packageManager: source.packageManager,
      importerId: source.importerId,
    });
    return projectPrettierMajor(graph, manifest);
  } catch {
    return projectPrettierMajor(null, manifest);
  }
}

export interface WhereUsedMessage extends Partial<UsageRequestContext> {
  package: string;
}

export interface AnalyzeRemovalImpactMessage {
  requestId: string;
  packages: string[];
}

export interface CancelRemovalImpactMessage {
  requestId: string;
}

export interface OpenUsageReferenceMessage {
  usageId: string;
  referenceIndex: number;
}

export interface UsageCoordinatorOptions {
  trackReplacement?(id: string, projectId: string, predecessorAttemptId: string): () => void;
  platform: HostPlatform;
  sink: MessageSink;
  ensureController(): Promise<DashboardController | undefined>;
  getSelectedProject(): DiscoveredProject | undefined;
  isDisposed(): boolean;
  performanceEnabled?(): boolean;
  /** Whether the panel-wide upgrade/remove mutation lock is held. See requestBackgroundUsageRefresh. */
  isUpgradeBusy?(): boolean;
  outsideConfigFileSystem?: import('./outsideConfigProof.js').OutsideConfigFileSystem;
  outsideConfigLimits?: import('./outsideConfigProof.js').OutsideConfigLimits;
}

export const USAGE_CACHE_TTL_MS = USAGE_ANALYSIS_REUSE_MS;
const MAX_STALE_USAGE_RETRIES = 3;

interface UsagePublication {
  /** Raw discovery identity for generations, reload holds and ownership. */
  projectId: string | undefined;
  /** Webview identity, echoed unchanged on every publication. */
  correlation: UsageCorrelation;
  settleReplacement?: (() => void) | undefined;
  /** Carried across replacement attempts until a result or a fresh user request. */
  staleRetries?: number;
}

interface ActiveUsageScan {
  projectId: string;
  identity: UsageSourceIdentity;
  packageNames: ReadonlySet<string>;
  backgroundOwner: boolean;
  cts: CancellationTokenSource;
  progressSubscribers: Set<(scanned: number, total: number) => void>;
  promise: Promise<Map<string, DependencyUsageResult>>;
  cleanupPublication?: Promise<boolean>;
}

interface ForegroundUsageConsumerValue {
  scan: ActiveUsageScan;
  ownsScan: boolean;
}

type ForegroundUsageConsumer = import('./usageAnalysisState.js').ForegroundUsageOperation<ForegroundUsageConsumerValue>;

interface CleanupRequest {
  requestId: string | undefined;
  cancelled: boolean;
  superseded: boolean;
  promise: Promise<boolean>;
  replies: Map<string, (message: CleanupTerminal) => void>;
  consumer?: ForegroundUsageConsumer;
  snapshot?: { projectId: string; identity: UsageSourceIdentity; packageNames: readonly string[]; isCurrent(): boolean };
}

type CleanupTerminal = Extract<import('../webviewProtocol.js').HostToWebviewMessage, { status: 'cleanup-result' | 'cleanup-error' }>;

interface PendingBackgroundRequest {
  force: boolean;
  sequence: number;
}

interface AnalyzeCleanupOptions {
  requestId?: string;
  background?: boolean;
  controller?: DashboardController;
  pendingRequest?: PendingBackgroundRequest;
}

function toProtocolError(cause: unknown): { code: string; message: string } {
  if (cause instanceof Error) return { code: cause.name, message: cause.message };
  return { code: 'UNKNOWN', message: String(cause) };
}

export class UsageAnalysisCoordinator {
  private readonly referenceStore = new UsageReferenceStore();
  private readonly analysisState = new UsageAnalysisState(USAGE_CACHE_TTL_MS);
  /** Request-visible usage state currently rendered by package, scoped to its project. */
  private readonly visibleUsageProjects = new Map<string, string>();
  /** Active accepted requests that own later publications for their package. */
  private readonly latestUsageRequests = new Map<string, number>();
  /** Retained after completion to retire older controller lookups; busy refusals never advance it. */
  private readonly lastAcceptedUsageRequests = new Map<string, number>();
  private usageRequestSequence = 0;
  private readonly visibleUsageContexts = new Map<string, UsagePublication>();
  private readonly replacements = new Map<string, UsagePublication>();
  private readonly pendingSourceReloads = new Map<string, number>();
  private sourceReloadSequence = 0;
  private schedulingReplacements = false;
  private replacementWakeRequested = false;
  /** Cleanup findings have no protocol reset, so retain their real analysis time for an expired empty supersession result. */
  private visibleCleanup: { projectId: string; analyzedAt?: string } | undefined;
  /** Correlation identity for the removal-impact result currently visible in the webview. */
  private visibleRemovalImpact: {
    projectId: string;
    requestId: string;
    packages: readonly string[];
    /** Host-derived packages whose completed assessment permits deliberate removal. */
    selectablePackages: ReadonlySet<string>;
    identity: UsageSourceIdentity;
    ready: boolean;
    proofs?: readonly OutsideConfigProof[];
    expiresAt?: number;
  } | undefined;
  /** Registered before the first await so cancel can terminate even controller/project lookup races. */
  private activeRemovalImpactRequest: {
    requestId: string;
    packages: readonly string[];
    cancelled: boolean;
    consumer?: ForegroundUsageConsumer;
  } | undefined;
  /** Project-wide completion marker. Explicit and automatic cleanup passes share the same one-hour reuse window. */
  private readonly lastProjectAnalysis = new Map<string, ProjectUsageAnalysisMarker>();
  private activeCleanupRequest: CleanupRequest | undefined;
  private activeScan: ActiveUsageScan | undefined;
  private readonly foregroundOperations = new ForegroundUsageOperationRegistry<ForegroundUsageConsumerValue>();
  /** At most one slot: multiple requests before it can run collapse into it: force always wins. See requestBackgroundUsageRefresh. */
  private pendingBackgroundRequest: PendingBackgroundRequest | undefined;
  private backgroundRequestSequence = 0;
  private satisfiedBackgroundSequence = 0;
  private disposed = false;
  /** Set by stopBackground after an internal error. Foreground analyses keep working. */
  private backgroundStopped = false;
  /** Guards the async gap before handleAnalyzeCleanup claims `activeScan`, so racing callers cannot both start a scan. */
  private schedulingBackgroundRefresh = false;

  constructor(private readonly options: UsageCoordinatorOptions) {}

  private readonly sourceEventBatches = new Set<string>();

  /** Keep one replacement owner while a source-event burst is being collected. */
  holdSourceEventBatch(projectId: string): () => void {
    this.sourceEventBatches.add(projectId);
    return () => { this.sourceEventBatches.delete(projectId); };
  }

  isBusy(): boolean {
    return this.activeScan !== undefined;
  }

  /**
   * Synchronous watcher boundary. No source-tree read is needed: advancing
   * this project-only generation immediately makes cache entries and async
   * completions stale, while other projects remain isolated.
   */
  invalidateProjectSource(
    projectId = this.options.getSelectedProject()?.id,
    options: { replaceUsage?: boolean; waitForReload?: boolean } = {}
  ): number {
    if (projectId === undefined) return 0;
    const generation = this.analysisState.invalidate(projectId);
    this.lastProjectAnalysis.delete(projectId);
    if (this.activeScan?.projectId === projectId) this.activeScan.cts.cancel();
    const request = this.activeCleanupRequest;
    if (request !== undefined && (request.snapshot?.projectId ?? this.options.getSelectedProject()?.id) === projectId) {
      request.superseded = true;
    }
    if (!options.replaceUsage) this.pendingSourceReloads.delete(projectId);
    if (options.waitForReload) this.pendingSourceReloads.set(projectId, ++this.sourceReloadSequence);
    this.supersedeVisibleAnalysis(projectId, options.replaceUsage === true,
      options.waitForReload !== true && this.sourceEventBatches.has(projectId));
    return generation;
  }

  /**
   * Cache invalidation alone is insufficient when a source-only watcher event
   * does not replace the dashboard snapshot: already-rendered usage/removal
   * evidence would otherwise remain visible until the user requested it
   * again. Revoke opaque reference authority before publishing the
   * supersession messages and scheduling the replacement.
   */
  private supersedeVisibleAnalysis(projectId: string, replaceUsage: boolean, coalesceReplacement: boolean): void {
    const packages = [...this.visibleUsageProjects]
      .filter(([, visibleProjectId]) => visibleProjectId === projectId)
      .map(([packageName]) => packageName);
    const cleanupVisible = this.visibleCleanup?.projectId === projectId;
    const removalVisible = this.visibleRemovalImpact?.projectId === projectId;
    if (this.options.getSelectedProject()?.id === projectId) this.referenceStore.clear();
    if (packages.length === 0 && !cleanupVisible && !removalVisible) return;
    for (const packageName of packages) {
      const previous = this.visibleUsageContexts.get(packageName);
      if (previous === undefined) continue;
      if (replaceUsage && coalesceReplacement && this.replacements.get(packageName) === previous) continue;
      previous.settleReplacement?.();
      // Retire the foreground publisher before announcing its replacement.
      this.latestUsageRequests.delete(packageName);
      if (replaceUsage && this.options.getSelectedProject()?.id === projectId) {
        const context: UsagePublication = {
          ...previous,
          correlation: { ...previous.correlation,
            generation: this.analysisState.generation(projectId),
            attemptId: randomUUID() },
        };
        context.settleReplacement = this.options.trackReplacement?.(context.correlation.attemptId, context.correlation.projectId, previous.correlation.attemptId);
        this.visibleUsageContexts.set(packageName, context);
        this.replacements.set(packageName, context);
        this.options.sink.postMessage({ status: 'usage-superseded', package: packageName,
          supersededAttemptId: previous.correlation.attemptId, ...context.correlation });
        if (this.backgroundStopped) this.finishReplacementError(packageName, context, {
          code: 'USAGE_UNAVAILABLE', message: 'Usage recheck is unavailable. Analyze usage again.',
        });
      } else {
        this.replacements.delete(packageName);
        this.visibleUsageProjects.delete(packageName);
        this.visibleUsageContexts.delete(packageName);
        this.options.sink.postMessage({
          status: 'usage-error', package: packageName, ...previous.correlation,
          error: { code: 'STALE_SOURCE', message: 'Project source or configuration changed. Re-analyze usage.' },
        });
      }
    }
    if (cleanupVisible) {
      const analyzedAt = this.visibleCleanup?.analyzedAt ?? new Date().toISOString();
      this.visibleCleanup = undefined;
      // There is no cleanup-idle protocol message. An empty result with an
      // already-expired cache boundary clears stale likely-unused findings
      // while accurately presenting the previous analysis as stale.
      this.options.sink.postMessage({
        status: 'cleanup-result',
        findings: [],
        analyzedAt,
        cacheExpiresAt: new Date(0).toISOString(),
      });
    }
    if (removalVisible) {
      const visible = this.visibleRemovalImpact;
      this.visibleRemovalImpact = undefined;
      if (visible === undefined) return;
      this.options.sink.postMessage({
        status: 'removal-impact-error',
        requestId: visible.requestId,
        packages: [...visible.packages],
        error: {
          code: 'STALE_SOURCE',
          message: 'Project source or configuration changed. Re-analyze removal impact.',
        },
      });
    }
  }

  /** A manifest watcher holds replacements until its accepted disk reload finishes. */
  sourceReloadToken(projectId: string): number | undefined {
    return this.pendingSourceReloads.get(projectId);
  }

  finishSourceReload(projectId: string, token: number | undefined, error?: ProtocolError): void {
    if (token === undefined || this.pendingSourceReloads.get(projectId) !== token) return;
    this.pendingSourceReloads.delete(projectId);
    if (error !== undefined) {
      for (const [packageName, context] of this.replacements) {
        if (context.projectId === projectId) this.finishReplacementError(packageName, context, error);
      }
    }
    this.triggerPendingBackgroundRefresh();
  }

  usageCorrelation(message: WhereUsedMessage): UsageCorrelation {
    return this.usagePublication(message).correlation;
  }

  /** Resolve the wire identity once; all source tracking below uses the raw ID. */
  private usagePublication(message: WhereUsedMessage): UsagePublication {
    const visible = this.visibleUsageContexts.get(message.package);
    if (visible !== undefined && visible.correlation.projectId === message.projectId &&
      visible.correlation.sessionId === message.sessionId && visible.correlation.attemptId === message.attemptId) return visible;
    const selected = this.options.getSelectedProject();
    const wireId = selected === undefined ? 'unavailable' : dashboardProjectId(selected.id);
    const projectId = message.projectId === undefined || message.projectId === wireId ? selected?.id : undefined;
    return { projectId, correlation: {
      projectId: message.projectId ?? wireId,
      sessionId: message.sessionId ?? 'host',
      attemptId: message.attemptId ?? randomUUID(),
      generation: projectId === undefined ? 0 : this.analysisState.generation(projectId),
    } };
  }

  /** Stale owned work hands its wait to a tracked replacement, including its read watchdog. */
  private replaceStaleUsage(packageName: string, context: UsagePublication, error: ProtocolError): boolean {
    const projectId = context.projectId;
    if (error.code !== 'STALE_SOURCE' || projectId === undefined ||
      this.options.getSelectedProject()?.id !== projectId ||
      this.visibleUsageProjects.get(packageName) !== projectId ||
      this.visibleUsageContexts.get(packageName) !== context) return false;
    if ((context.staleRetries ?? 0) >= MAX_STALE_USAGE_RETRIES) {
      this.replacements.delete(packageName);
      this.visibleUsageProjects.delete(packageName);
      this.visibleUsageContexts.delete(packageName);
      context.settleReplacement?.();
      this.options.sink.postMessage({ status: 'usage-error', package: packageName, ...context.correlation,
        error: { code: 'USAGE_SOURCE_UNSTABLE', message: 'Project files keep changing. Try analyzing usage again after changes finish.' } });
      return true;
    }
    context.staleRetries = (context.staleRetries ?? 0) + 1;
    // Preserve any reload hold. The replacement must use the refreshed source,
    // and its generation must advance even for a controller fingerprint change.
    this.invalidateProjectSource(projectId, { replaceUsage: true });
    this.triggerPendingBackgroundRefresh();
    return true;
  }

  private finishReplacementError(packageName: string, context: UsagePublication, error: ProtocolError): void {
    if (this.replacements.get(packageName) !== context) return;
    if (this.replaceStaleUsage(packageName, context, error)) return;
    this.replacements.delete(packageName);
    context.settleReplacement?.();
    this.options.sink.postMessage({ status: 'usage-error', package: packageName, ...context.correlation, error });
  }

  /** One owner per package survives saves, controller reloads and foreground contention. */
  async runPendingUsageReplacements(): Promise<void> {
    if (this.disposed || this.options.isDisposed()) return;
    if (this.schedulingReplacements) {
      this.replacementWakeRequested = true;
      return;
    }
    this.replacementWakeRequested = false;
    this.schedulingReplacements = true;
    try {
      for (const [packageName, context] of this.replacements) {
        const projectId = context.projectId;
        if (this.backgroundStopped) {
          this.finishReplacementError(packageName, context, {
            code: 'USAGE_UNAVAILABLE', message: 'Usage recheck is unavailable. Analyze usage again.',
          });
          continue;
        }
        if (projectId === undefined || this.options.getSelectedProject()?.id !== projectId) {
          this.finishReplacementError(packageName, context, {
            code: 'STALE_SOURCE', message: 'The selected project changed. Analyze usage again.',
          });
          continue;
        }
        if (this.pendingSourceReloads.has(projectId) || this.sourceEventBatches.has(projectId) || this.cleanupHasPriority() ||
          this.foregroundOperations.isClaimed() || this.isBusy() || (this.options.isUpgradeBusy?.() ?? false)) continue;
        const generation = this.analysisState.generation(projectId);
        const current = (): boolean => this.replacements.get(packageName) === context &&
          !this.disposed && !this.options.isDisposed() &&
          this.options.getSelectedProject()?.id === projectId &&
          this.analysisState.generation(projectId) === generation;
        const performance = createPerformanceSession('Packageawy usage recheck', this.options.performanceEnabled?.() ?? false);
        try {
          const controller = await this.options.ensureController();
          if (!current()) {
            this.finishReplacementError(packageName, context, {
              code: 'STALE_SOURCE', message: 'Project source or configuration changed. Analyze usage again.',
            });
            continue;
          }
          if (this.backgroundStopped) {
            this.finishReplacementError(packageName, context, {
              code: 'USAGE_UNAVAILABLE', message: 'Usage recheck is unavailable. Analyze usage again.',
            });
            continue;
          }
          if (this.pendingSourceReloads.has(projectId) || this.sourceEventBatches.has(projectId) || this.cleanupHasPriority() ||
            this.foregroundOperations.isClaimed() || this.isBusy() || (this.options.isUpgradeBusy?.() ?? false)) continue;
          const selected = this.options.getSelectedProject();
          if (controller === undefined || selected === undefined || !controller.lastResultRows().some(row => row.name === packageName)) {
            this.finishReplacementError(packageName, context, {
              code: 'USAGE_UNAVAILABLE', message: 'This package is not available in the current scan. Refresh and try again.',
            });
            continue;
          }
          const identity = this.identityFor(controller, selected);
          const source = controller.upgradeSource;
          const scan = this.startScan({
            projectId: selected.id, identity, selected, manifestText: source.manifestText,
            prettierMajor: prettierMajorFor(controller.root, source), packageNames: [packageName],
            backgroundOwner: true, performance,
          });
          const results = await scan.promise;
          if (!current()) {
            this.finishReplacementError(packageName, context, {
              code: 'STALE_SOURCE', message: 'Project source or configuration changed. Analyze usage again.',
            });
            continue;
          }
          if (!usageSourceIdentitiesMatch(identity, this.identityFor(controller, selected))) {
            this.finishReplacementError(packageName, context, {
              code: 'STALE_SOURCE', message: 'Project dependency files changed. Analyze usage again.',
            });
            continue;
          }
          if (scan.cts.token.isCancellationRequested) throw new Error('Usage recheck stopped. Analyze usage again.');
          const result = results.get(packageName);
          if (result === undefined) throw new Error('Usage recheck did not return a result. Analyze usage again.');
          const entry = this.analysisState.set(selected.id, packageName, identity, result);
          const usageId = this.referenceStore.store(packageName, result, selected.folder);
          this.replacements.delete(packageName);
          context.staleRetries = 0;
          context.settleReplacement?.();
          this.options.sink.postMessage({
            status: 'usage-result', package: packageName, ...context.correlation,
            analysis: { usageId, result, cacheExpiresAt: new Date(entry.cachedAt + USAGE_CACHE_TTL_MS).toISOString(), fromCache: false },
          });
        } catch (cause) {
          this.finishReplacementError(packageName, context, toProtocolError(cause));
        } finally {
          performance.finish();
        }
      }
    } finally {
      this.schedulingReplacements = false;
      if (this.replacementWakeRequested) this.triggerPendingBackgroundRefresh();
    }
  }

  /**
   * Reuses the existing opaque UsageReferenceStore boundary for compatibility
   * findings. The references were collected by the host. Display paths never
   * become navigation authority in the webview.
   */
  storeProjectCompatibilityReferences(
    packageName: string,
    references: readonly DependencyReference[],
    folder: WorkspaceFolder
  ): string | null {
    if (references.length === 0) return null;
    return this.referenceStore.store(packageName, {
      packageName,
      references: [...references],
      truncated: false,
      scannedFileCount: 0,
      scannedAt: new Date().toISOString(),
    }, folder);
  }

  /**
   * After an internal error no usage scan may start on its own: drops the
   * pending background request and refuses later ones, including one a
   * scheduler already awaiting the controller would otherwise start.
   * Foreground requests (Where used, Analyze cleanup) are unaffected.
   */
  stopBackground(): void {
    this.backgroundStopped = true;
    this.pendingBackgroundRequest = undefined;
    for (const [packageName, context] of this.replacements) {
      this.finishReplacementError(packageName, context, {
        code: 'USAGE_UNAVAILABLE', message: 'Usage recheck is unavailable. Analyze usage again.',
      });
    }
  }

  dispose(): void {
    this.disposed = true;
    this.pendingBackgroundRequest = undefined;
    if (this.activeCleanupRequest !== undefined) this.cancelCleanupRequest(this.activeCleanupRequest);
    if (this.activeRemovalImpactRequest !== undefined) this.activeRemovalImpactRequest.cancelled = true;
    this.activeScan?.cts.cancel();
    this.foregroundOperations.cancelActive((consumer) => {
      if (shouldCancelUnderlyingUsageScan(consumer.ownsScan)) consumer.scan.cts.cancel();
    });
    for (const context of this.replacements.values()) context.settleReplacement?.();
    this.replacements.clear();
    this.visibleUsageContexts.clear();
    this.pendingSourceReloads.clear();
    this.latestUsageRequests.clear();
    this.lastAcceptedUsageRequests.clear();
    this.referenceStore.clear();
  }

  private fingerprintFor(controller: DashboardController): ProjectSourceFingerprint {
    const source = controller.upgradeSource;
    return computeSourceFingerprint({
      manifestText: source.manifestText,
      lockfileText: source.lockfileText,
      packageManager: source.packageManager,
      importerId: source.importerId,
      lockfilePath: source.lockfilePath,
      ...targetFingerprintField(source.mutationTarget),
    });
  }

  private identityFor(controller: DashboardController, selected: DiscoveredProject): UsageSourceIdentity {
    return this.analysisState.identity(selected.id, this.fingerprintFor(controller));
  }

  private isCurrent(projectId: string, identity: UsageSourceIdentity): boolean {
    return this.analysisState.isCurrent(projectId, identity);
  }

  /**
   * Returns a host-only freshness guard for a canonical selected subset of the
   * exact visible removal-impact result Smart Cleanup is asking to execute.
   * Source/config watcher events synchronously revoke this guard, including
   * while the later removal review is open, so a newly-added import can never
   * reuse an old "unused" result. Blocked/unknown assessments are deliberately
   * excluded even if a forged webview asks for them.
   */
  smartCleanupRemovalEvidence(
    requestId: string,
    packages: readonly string[]
  ): { isCurrent(): boolean; revalidate(): Promise<boolean> } | null {
    const visible = this.visibleRemovalImpact;
    const selected = this.options.getSelectedProject();
    if (
      visible === undefined ||
      !visible.ready ||
      selected === undefined ||
      visible.projectId !== selected.id ||
      visible.requestId !== requestId ||
      packages.length === 0 ||
      packages.some((name, index) =>
        (index > 0 && (packages[index - 1]?.localeCompare(name) ?? -1) >= 0) ||
        !visible.selectablePackages.has(name)
      )
    ) return null;

    const captured = visible;
    const isCurrent = (): boolean => {
      const current = this.visibleRemovalImpact;
      return !this.disposed && !this.options.isDisposed() &&
        current === captured && current.ready && (captured.expiresAt === undefined || Date.now() < captured.expiresAt) &&
        this.options.getSelectedProject()?.id === captured.projectId &&
        !sourceEvidencePending(this.options.platform, path.join(selected.folder.path, selected.dir)) &&
        this.isCurrent(captured.projectId, captured.identity) &&
        usageSourceIdentitiesMatch(current.identity, captured.identity);
    };
    return {
      isCurrent,
      revalidate: async () => {
        const valid = await revalidateOutsideConfigProofs(captured.proofs ?? [], isCurrent);
        if (!valid && isCurrent()) this.revokeOutsideAuthority(captured.projectId);
        return valid && isCurrent();
      },
    };
  }

  private revokeOutsideAuthority(projectId: string): void {
    this.analysisState.invalidate(projectId);
    this.lastProjectAnalysis.delete(projectId);
    if (this.visibleRemovalImpact?.projectId === projectId) this.visibleRemovalImpact = undefined;
    this.referenceStore.clear();
  }

  private async validatedComplete(
    projectId: string,
    packageNames: readonly string[],
    identity: UsageSourceIdentity,
    current: () => boolean,
    performance?: ReturnType<typeof createPerformanceSession>
  ): Promise<{ entries: ReturnType<UsageAnalysisState['getComplete']>; revoked: boolean }> {
    const cached = this.analysisState.getComplete(projectId, packageNames, identity);
    if (cached === undefined) return { entries: undefined, revoked: false };
    const retained = (): boolean => current() && [...cached].every(([name, entry]) =>
      this.analysisState.get(projectId, name, identity) === entry);
    const endProof = performance?.start('outside config validation');
    const valid = await revalidateOutsideConfigProofs(outsideConfigProofs([...cached.values()].map(entry => entry.result)), retained);
    endProof?.();
    if (!current()) return { entries: undefined, revoked: false };
    if (!valid) {
      this.revokeOutsideAuthority(projectId);
      return { entries: undefined, revoked: true };
    }
    return { entries: cached, revoked: false };
  }

  private startScan(input: {
    projectId: string;
    identity: UsageSourceIdentity;
    selected: DiscoveredProject;
    manifestText: string;
    prettierMajor: number | null;
    packageNames: readonly string[];
    backgroundOwner: boolean;
    performance: ReturnType<typeof createPerformanceSession>;
    onProgress?: (scanned: number, total: number) => void;
  }): ActiveUsageScan {
    const cts = new CancellationTokenSource();
    const progressSubscribers = new Set<(scanned: number, total: number) => void>();
    if (input.onProgress !== undefined) progressSubscribers.add(bindRequest(input.onProgress));
    const scan = {
      projectId: input.projectId,
      identity: input.identity,
      packageNames: new Set(input.packageNames),
      backgroundOwner: input.backgroundOwner,
      cts,
      progressSubscribers,
      promise: Promise.resolve(new Map<string, DependencyUsageResult>()),
    } satisfies ActiveUsageScan;
    const currentScan = (): boolean => !this.disposed && !this.options.isDisposed() &&
      this.options.getSelectedProject()?.id === input.projectId && this.isCurrent(input.projectId, input.identity);
    const scanToken = {
      get isCancellationRequested(): boolean { return cts.token.isCancellationRequested || !currentScan(); },
      onCancellationRequested: cts.token.onCancellationRequested,
    };
    scan.promise = analyzeDependencyUsage({
      platform: this.options.platform,
      folder: input.selected.folder,
      dir: input.selected.dir,
      manifestText: input.manifestText,
      prettierMajor: input.prettierMajor,
      packageNames: input.packageNames,
      token: scanToken,
      performance: input.performance,
      ...(this.options.outsideConfigFileSystem === undefined ? {} : { outsideConfigFileSystem: this.options.outsideConfigFileSystem }),
      ...(this.options.outsideConfigLimits === undefined ? {} : { outsideConfigLimits: this.options.outsideConfigLimits }),
      onProgress: (scanned, total) => {
        for (const subscriber of progressSubscribers) subscriber(scanned, total);
      },
    }).finally(() => {
      if (this.activeScan === scan) {
        this.activeScan = undefined;
        cts.dispose();
        this.triggerPendingBackgroundRefresh();
      }
    });
    this.activeScan = scan;
    return scan;
  }

  private joinBackgroundScan(
    projectId: string,
    identity: UsageSourceIdentity,
    packageNames: readonly string[]
  ): ActiveUsageScan | undefined {
    const scan = this.activeScan;
    if (scan === undefined || !canJoinBackgroundUsageScan({
      backgroundOwner: scan.backgroundOwner,
      scanProjectId: scan.projectId,
      requestedProjectId: projectId,
      scanIdentity: scan.identity,
      requestedIdentity: identity,
      scannedPackages: scan.packageNames,
      requestedPackages: packageNames,
    })) return undefined;
    return scan;
  }

  private createForegroundConsumer(
    scan: ActiveUsageScan,
    ownsScan: boolean
  ): ForegroundUsageConsumer | undefined {
    return this.foregroundOperations.claim({ scan, ownsScan });
  }

  private releaseForegroundConsumer(consumer: ForegroundUsageConsumer): void {
    this.foregroundOperations.release(consumer);
    this.triggerPendingBackgroundRefresh();
  }

  private cancelForegroundConsumer(consumer: ForegroundUsageConsumer): void {
    this.foregroundOperations.cancel(consumer, (active) => {
      if (shouldCancelUnderlyingUsageScan(active.ownsScan)) active.scan.cts.cancel();
    });
  }

  private cacheResults(
    projectId: string,
    identity: UsageSourceIdentity,
    results: ReadonlyMap<string, DependencyUsageResult>
  ): void {
    if (!this.isCurrent(projectId, identity)) return;
    for (const [name, result] of results) this.analysisState.set(projectId, name, identity, result);
  }

  /** On-demand, single-package usage scan, never runs a full cleanup pass just to answer one package. */
  async handleWhereUsed(message: WhereUsedMessage, bypassCache = false): Promise<void> {
    const publication = this.usagePublication(message);
    const { correlation, projectId } = publication;
    const postUsage = (reply: { status: 'usage-analyzing'; package: string } |
      { status: 'usage-result'; package: string; analysis: import('../webviewProtocol.js').UsageAnalysisResult } |
      { status: 'usage-error'; package: string; error: ProtocolError }): void => {
      this.options.sink.postMessage({ ...reply, ...correlation });
    };
    if (projectId === undefined || projectId !== this.options.getSelectedProject()?.id) {
      postUsage({ status: 'usage-error', package: message.package,
        error: { code: 'STALE_SOURCE', message: 'The selected project changed. Analyze usage again.' } });
      return;
    }
    const lookupGeneration = correlation.generation;
    const request = ++this.usageRequestSequence;
    const ownsRequest = (): boolean => this.latestUsageRequests.get(message.package) === request;
    const canAcceptRequest = (): boolean => (this.lastAcceptedUsageRequests.get(message.package) ?? 0) <= request;
    const acceptRequest = (): void => {
      publication.staleRetries = 0;
      this.replacements.get(message.package)?.settleReplacement?.();
      this.replacements.delete(message.package);
      this.visibleUsageContexts.set(message.package, publication);
      this.lastAcceptedUsageRequests.set(message.package, request);
      this.latestUsageRequests.set(message.package, request);
    };
    try {
      const controller = await this.options.ensureController();
      // A slower controller lookup must not publish over a newer accepted request.
      if (controller === undefined || this.disposed || this.options.isDisposed() || !canAcceptRequest()) return;
      if (this.options.getSelectedProject()?.id !== projectId ||
        this.analysisState.generation(projectId) !== lookupGeneration) {
        postUsage({ status: 'usage-error', package: message.package,
          error: { code: 'STALE_SOURCE', message: 'Project source or configuration changed. Re-analyze usage.' } });
        return;
      }
      const row = controller.lastResultRows().find((candidate) => candidate.name === message.package);
      if (row === undefined) {
        acceptRequest();
        this.visibleUsageProjects.delete(message.package);
        postUsage({
          status: 'usage-error',
          package: message.package,
          error: { code: 'UNKNOWN_PACKAGE', message: 'This package is not part of the current scan.' },
        });
        return;
      }
      const selected = this.options.getSelectedProject();
      if (selected === undefined) return;

      let identity = this.identityFor(controller, selected);
      const sourceIsCurrent = (): boolean => this.options.getSelectedProject()?.id === selected.id &&
        this.isCurrent(selected.id, identity) &&
        usageSourceIdentitiesMatch(identity, this.identityFor(controller, selected));
      let cacheValidationHadVisibility = false;
      const postError = (error: { code: string; message: string }, pendingCache = false): void => {
        if (!(pendingCache ? canAcceptRequest() : ownsRequest()) || this.disposed || this.options.isDisposed()) return;
        const ownsVisible = this.visibleUsageProjects.get(message.package) === selected.id &&
          this.visibleUsageContexts.get(message.package) === publication;
        // A retired visible attempt was already settled by supersession. A
        // validation that never owned visibility still needs its own reply.
        if (!ownsVisible && (!pendingCache || cacheValidationHadVisibility)) return;
        if (ownsVisible && this.replaceStaleUsage(message.package, publication, error)) return;
        if (ownsVisible) this.visibleUsageProjects.delete(message.package);
        postUsage({ status: 'usage-error', package: message.package, error });
      };
      const interruptedError = (): { code: string; message: string } => !sourceIsCurrent()
        ? { code: 'STALE_SOURCE', message: 'Project source or configuration changed. Re-analyze usage.' }
        : { code: 'CANCELLED', message: 'Usage analysis was cancelled. Analyze usage again.' };
      const performance = createPerformanceSession(
        'Packageawy usage analysis',
        this.options.performanceEnabled?.() ?? false
      );
      const endCache = performance.start('usage cache lookup');
      let cached = bypassCache ? undefined : this.analysisState.get(selected.id, message.package, identity);
      if (cached !== undefined) {
        // Make validation visible to source invalidation, but defer ownership
        // until it can answer or start a scan. A failed proof followed by a busy
        // refusal must not steal an existing scan's publication rights.
        this.visibleUsageProjects.set(message.package, selected.id);
        if (!this.latestUsageRequests.has(message.package)) this.visibleUsageContexts.set(message.package, publication);
        cacheValidationHadVisibility = this.visibleUsageContexts.get(message.package) === publication;
        const current = (): boolean => canAcceptRequest() && !this.disposed && !this.options.isDisposed() && sourceIsCurrent();
        try {
          const valid = await revalidateOutsideConfigProofs(outsideConfigProofs([cached.result]), current);
          if (!current()) {
            postError(interruptedError(), true);
            endCache({ hit: false, bypassed: bypassCache });
            performance.finish({ cached: false });
            return;
          }
          if (!valid) {
            this.revokeOutsideAuthority(selected.id);
            // Retry within the same request. A recursive request would get a
            // newer sequence and could take ownership from a later user action.
            identity = this.identityFor(controller, selected);
            cached = undefined;
          }
        } catch (cause) {
          postError(sourceIsCurrent() ? toProtocolError(cause) : interruptedError(), true);
          endCache({ hit: false, bypassed: bypassCache });
          performance.finish({ cached: false });
          return;
        }
      }
      if (cached !== undefined) performance.increment('usage cache hits');
      endCache({ hit: cached !== undefined, bypassed: bypassCache });
      if (cached !== undefined) {
        acceptRequest();
        const usageId = this.referenceStore.store(message.package, cached.result, selected.folder);
        this.visibleUsageProjects.set(message.package, selected.id);
        postUsage({
          status: 'usage-result',
          package: message.package,
          analysis: {
            usageId,
            result: cached.result,
            cacheExpiresAt: new Date(cached.cachedAt + USAGE_CACHE_TTL_MS).toISOString(),
            fromCache: true,
          },
        });
        performance.finish({ cached: true });
        return;
      }

      if (this.foregroundOperations.isClaimed()) {
        postUsage(foregroundUsageBusyMessage('usage', message.package));
        performance.finish({ cached: false, joined: false });
        return;
      }

      let scan = this.joinBackgroundScan(selected.id, identity, [message.package]);
      const joined = scan !== undefined;
      if (joined) performance.increment('usage joined scans');
      if (scan === undefined && this.isBusy()) {
        postUsage(foregroundUsageBusyMessage('usage', message.package));
        performance.finish({ cached: false, joined: false });
        return;
      }
      const source = controller.upgradeSource;
      scan ??= this.startScan({
        projectId: selected.id,
        identity,
        selected,
        manifestText: source.manifestText,
        prettierMajor: prettierMajorFor(controller.root, source),
        packageNames: [message.package],
        backgroundOwner: false,
        performance,
      });
      const consumer = this.createForegroundConsumer(scan, !joined);
      if (consumer === undefined) {
        if (!joined) scan.cts.cancel();
        postUsage(foregroundUsageBusyMessage('usage', message.package));
        performance.finish({ cached: false, joined });
        return;
      }
      acceptRequest();
      this.visibleUsageProjects.set(message.package, selected.id);
      postUsage({ status: 'usage-analyzing', package: message.package });
      try {
        const resultsByPackage = await scan.promise;
        if (!ownsRequest()) return;
        if (
          consumer.cancelled ||
          scan.cts.token.isCancellationRequested ||
          this.disposed || this.options.isDisposed() ||
          !sourceIsCurrent()
        ) {
          postError(interruptedError());
          return;
        }

        const result = resultsByPackage.get(message.package);
        if (result === undefined) throw new Error('Usage analysis did not return a result for this package. Analyze usage again.');
        const cachedEntry = this.analysisState.set(selected.id, message.package, identity, result);
        const usageId = this.referenceStore.store(message.package, result, selected.folder);
        this.visibleUsageProjects.set(message.package, selected.id);
        postUsage({
          status: 'usage-result',
          package: message.package,
          analysis: {
            usageId,
            result,
            cacheExpiresAt: new Date(cachedEntry.cachedAt + USAGE_CACHE_TTL_MS).toISOString(),
            fromCache: false,
          },
        });
      } catch (cause) {
        postError(consumer.cancelled || scan.cts.token.isCancellationRequested || !sourceIsCurrent()
          ? interruptedError()
          : toProtocolError(cause));
      } finally {
        this.releaseForegroundConsumer(consumer);
        performance.finish({ cached: false, joined });
      }
    } finally {
      if (ownsRequest()) this.latestUsageRequests.delete(message.package);
    }
  }

  /**
   * "Analyze cleanup": every direct dependency at once, one pass over the
   * workspace's source files (see usageAnalyzer.ts for why this
   * costs the same I/O as a single package). Runs either from an explicit
   * user request (the 'analyze-cleanup' message handler in
   * dashboardPanel.ts) or automatically via requestBackgroundUsageRefresh.
   *
   * `background: true` (only ever set by requestBackgroundUsageRefresh)
   * skips the VS Code progress notification and every `cleanup-analyzing`
   * post, and swallows a failure instead of posting `cleanup-error`: an
   * auto-triggered run must never disable toolbar actions or announce
   * itself. It either quietly succeeds (badges appear) or quietly does
   * nothing. An explicit click always runs with `background: false`
   * (today's visible progress/error UI, unchanged).
   */
  handleAnalyzeCleanup(options: AnalyzeCleanupOptions & { pendingRequest: PendingBackgroundRequest }): Promise<boolean | PendingBackgroundRequest>;
  handleAnalyzeCleanup(options?: AnalyzeCleanupOptions): Promise<boolean>;
  handleAnalyzeCleanup(options: AnalyzeCleanupOptions = {}): Promise<boolean | PendingBackgroundRequest> {
    if (options.background === true) return withoutRequest(() => this.runCleanup(options));
    const active = this.activeCleanupRequest;
    if (active !== undefined && !active.cancelled && !active.superseded) {
      if (active.requestId === options.requestId && (active.snapshot?.isCurrent() ?? true)) {
        this.subscribeCleanup(active);
        return active.promise;
      }
      active.superseded = true;
    }

    const request: CleanupRequest = { requestId: options.requestId, cancelled: false, superseded: false, promise: Promise.resolve(false), replies: new Map() };
    this.subscribeCleanup(request);
    this.activeCleanupRequest = request;
    request.promise = this.options.platform.withProgress(
      'Analyzing dependency usage',
      async (progress, token) => {
        const cancellation = token.onCancellationRequested(() => this.cancelCleanupRequest(request, true));
        try {
          if (token.isCancellationRequested) this.cancelCleanupRequest(request, true);
          return await this.runCleanup(options, request, progress) === true;
        } finally {
          cancellation.dispose();
        }
      }
    ).finally(() => {
      if (this.activeCleanupRequest === request) this.activeCleanupRequest = undefined;
      this.triggerPendingBackgroundRefresh();
    });
    return request.promise;
  }

  private cleanupHasPriority(): boolean {
    return this.activeCleanupRequest !== undefined && !this.activeCleanupRequest.cancelled && !this.activeCleanupRequest.superseded;
  }

  private subscribeCleanup(request: CleanupRequest): void {
    const id = currentRequestContext()?.id ?? 'legacy';
    if (!request.replies.has(id)) request.replies.set(id, bindRequest(message => this.options.sink.postMessage(message)));
  }

  private publishCleanup(message: CleanupTerminal, request?: CleanupRequest): void {
    if (request === undefined) this.options.sink.postMessage(message);
    else for (const reply of request.replies.values()) reply(message);
  }

  private cancelCleanupRequest(request: CleanupRequest, publishError = false): void {
    if (request.cancelled) return;
    request.cancelled = true;
    if (request.consumer !== undefined) {
      this.cancelForegroundConsumer(request.consumer);
      this.releaseForegroundConsumer(request.consumer);
    }
    if (publishError && this.activeCleanupRequest === request && !request.superseded && !this.disposed && !this.options.isDisposed()) {
      this.publishCleanup({
        status: 'cleanup-error',
        ...(request.requestId === undefined ? {} : { requestId: request.requestId }),
        error: { code: 'CANCELLED', message: 'Cleanup analysis was cancelled. Select Analyze again.' },
      }, request);
    }
    this.triggerPendingBackgroundRefresh();
  }

  private async runCleanup(
    options: AnalyzeCleanupOptions,
    request?: CleanupRequest,
    progress?: ProgressReporter
  ): Promise<boolean | PendingBackgroundRequest> {
    const background = options.background === true;
    const correlation = options.requestId === undefined ? {} : { requestId: options.requestId };
    const cancelled = (): boolean => this.disposed || this.options.isDisposed() || (request !== undefined && (
      request.cancelled || this.activeCleanupRequest !== request
    ));
    const performance = createPerformanceSession(
      'Packageawy cleanup usage analysis',
      this.options.performanceEnabled?.() ?? false
    );
    performance.setMetadata('background', background);
    let currentSnapshot: (() => boolean) | undefined;
    let scan: ActiveUsageScan | undefined;
    let joined = false;
    let announced = false;
    let published = false;
    let finishPublication: (published: boolean) => void = () => undefined;
    const publication = new Promise<boolean>((resolve) => { finishPublication = resolve; });
    const staleSource = (): Error => Object.assign(
      new Error('Project files changed during the analysis. Select Analyze again.'),
      { name: 'STALE_SOURCE' }
    );
    try {
      while (!cancelled()) {
        if (background && this.backgroundStopped) return false;
        const lookupProject = this.options.getSelectedProject()?.id;
        const lookupGeneration = lookupProject === undefined ? 0 : this.analysisState.generation(lookupProject);
        const controller = options.controller ?? await this.options.ensureController();
        if (controller === undefined || cancelled() || this.options.getSelectedProject()?.id !== lookupProject) return false;
        if (lookupProject !== undefined && this.analysisState.generation(lookupProject) !== lookupGeneration) throw staleSource();
        if (request?.superseded === true) throw staleSource();
        if (background && this.backgroundStopped) return false;
        const selected = this.options.getSelectedProject();
        if (selected === undefined) return false;
        const packageNames = controller.lastResultRows().map((row) => row.name);
        let identity = this.identityFor(controller, selected);
        currentSnapshot = () => this.options.getSelectedProject()?.id === selected.id &&
          this.isCurrent(selected.id, identity) &&
          usageSourceIdentitiesMatch(identity, this.identityFor(controller, selected));
        if (request !== undefined) request.snapshot = { projectId: selected.id, identity, packageNames, isCurrent: currentSnapshot };
        if (!background && !announced) {
          announced = true;
          const previousAnalyzedAt = this.visibleCleanup?.projectId === selected.id
            ? this.visibleCleanup.analyzedAt
            : undefined;
          this.visibleCleanup = { projectId: selected.id, ...(previousAnalyzedAt === undefined
            ? {}
            : { analyzedAt: previousAnalyzedAt }) };
          this.options.sink.postMessage({ status: 'cleanup-analyzing', ...correlation, scanned: 0, total: 0 });
        }
        const validation = background ? { entries: undefined, revoked: false } : await this.validatedComplete(
          selected.id, packageNames, identity, () => !cancelled() && currentSnapshot!(), performance
        );
        if (cancelled()) return false;
        if (this.options.getSelectedProject()?.id !== selected.id) throw staleSource();
        const reusable = validation.entries;
        // A failed outside proof revokes the old generation before taking a new scan identity.
        if (validation.revoked) identity = this.identityFor(controller, selected);
        if (!currentSnapshot()) throw staleSource();
        scan = reusable === undefined ? this.joinBackgroundScan(selected.id, identity, packageNames) : undefined;
        joined = scan !== undefined;
        if (background && (this.cleanupHasPriority() || this.isBusy() || (this.options.isUpgradeBusy?.() ?? false))) {
          return options.pendingRequest ?? false;
        }
        if (!background && reusable === undefined) this.visibleRemovalImpact = undefined;
        if (request !== undefined) request.snapshot = { projectId: selected.id, identity, packageNames, isCurrent: currentSnapshot };
        if (reusable === undefined && !joined && this.activeScan !== undefined) {
          await this.activeScan.promise.catch(() => undefined);
          if (cancelled()) return false;
          if (!currentSnapshot()) throw staleSource();
          continue;
        }

        performance.setMetadata('direct dependencies', packageNames.length);
        const source = controller.upgradeSource;
        const sequenceAtStart = this.backgroundRequestSequence;
        let resultsByPackage = new Map<string, DependencyUsageResult>([...(reusable ?? [])].map(([name, entry]) => [name, entry.result]));
        if (reusable === undefined && (packageNames.length > 0 || joined)) {
          // Keep the final priority check and scan claim in the same turn.
          if (background && this.cleanupHasPriority()) {
            return options.pendingRequest ?? false;
          }
          scan ??= this.startScan({
            projectId: selected.id,
            identity,
            selected,
            manifestText: source.manifestText,
            prettierMajor: prettierMajorFor(controller.root, source),
            packageNames,
            backgroundOwner: background,
            performance,
          });
          if (!joined) scan.cleanupPublication = publication;
          if (request !== undefined && !joined) {
            const consumer = this.createForegroundConsumer(scan, true);
            if (consumer !== undefined) request.consumer = consumer;
            if (consumer === undefined) {
              scan.cts.cancel();
              throw new Error('Another usage analysis is already in progress for this project.');
            }
          }
          let lastScanned = 0;
          const onProgress = bindRequest((scanned: number, total: number): void => {
            if (background || cancelled() || request?.superseded === true || !currentSnapshot?.()) return;
            const increment = total > 0 ? ((scanned - lastScanned) / total) * 100 : 0;
            lastScanned = scanned;
            progress?.report({ message: `${scanned} of ${total} files checked`, increment });
            this.options.sink.postMessage({ status: 'cleanup-analyzing', ...correlation, scanned, total });
          });
          try {
            scan.progressSubscribers.add(onProgress);
            resultsByPackage = await scan.promise;
            if (cancelled()) return false;
            if (!currentSnapshot()) throw staleSource();
            // Scan completion alone does not mean the owner published findings.
            if (joined && !await scan.cleanupPublication && !cancelled()) {
              if (!currentSnapshot()) throw staleSource();
              throw Object.assign(new Error('Cleanup analysis was cancelled. Select Analyze again.'), { name: 'CANCELLED' });
            }
          } finally {
            scan.progressSubscribers.delete(onProgress);
            if (request?.consumer !== undefined) this.releaseForegroundConsumer(request.consumer);
          }
          if (!cancelled() && scan.cts.token.isCancellationRequested) {
            if (!currentSnapshot()) throw staleSource();
            throw Object.assign(new Error('Cleanup analysis was cancelled. Select Analyze again.'), { name: 'CANCELLED' });
          }
        }
        if (cancelled()) return false;
        if (!currentSnapshot()) throw staleSource();
        // Each foreground subscriber needs its own terminal reply after the
        // background publication, even without a legacy review requestId.

        const findings: DependencyFinding[] = [];
        let analyzedAt = new Date().toISOString();
        let expiresAt = Number.POSITIVE_INFINITY;
        const peerRequirementsOf = cleanupPeerRequirementLookup(controller.root, source);
        const directDependencies = new Set(packageNames);
        for (const [name, result] of resultsByPackage) {
          const cachedEntry = reusable?.get(name) ?? (joined ? this.analysisState.get(selected.id, name, identity) : undefined) ??
            this.analysisState.set(selected.id, name, identity, result);
          analyzedAt = analyzedAt < result.scannedAt ? analyzedAt : result.scannedAt;
          expiresAt = Math.min(expiresAt, cachedEntry.cachedAt + USAGE_CACHE_TTL_MS);
          const finding = buildUnusedFinding(name, result, {
            peerRequirements: peerRequirementsOf(name),
            directDependencies,
          });
          if (finding !== null) findings.push(finding);
        }
        const cacheExpiresAt = new Date(Number.isFinite(expiresAt) ? expiresAt : Date.now() + USAGE_CACHE_TTL_MS).toISOString();
        performance.setMetadata('source files', Math.max(0, ...[...resultsByPackage.values()].map(result => result.scannedFileCount)));
        performance.setMetadata('cached', reusable !== undefined);
        // Keep cached evidence without completing an incompatible foreground request.
        const foregroundSnapshot = this.activeCleanupRequest?.snapshot;
        if (background && this.cleanupHasPriority() && (foregroundSnapshot === undefined || !canJoinBackgroundUsageScan({
          backgroundOwner: true,
          scanProjectId: selected.id,
          requestedProjectId: foregroundSnapshot.projectId,
          scanIdentity: identity,
          requestedIdentity: foregroundSnapshot.identity,
          scannedPackages: new Set(packageNames),
          requestedPackages: foregroundSnapshot.packageNames,
        }))) return false;
        this.visibleCleanup = { projectId: selected.id, analyzedAt };
        if (reusable === undefined && !joined) this.lastProjectAnalysis.set(selected.id, { identity, analyzedAt: Date.now() });
        if (request !== undefined && scan !== undefined) {
          this.satisfiedBackgroundSequence = Math.max(this.satisfiedBackgroundSequence, sequenceAtStart);
          if (this.pendingBackgroundRequest !== undefined && this.pendingBackgroundRequest.sequence <= sequenceAtStart) {
            this.pendingBackgroundRequest = undefined;
          }
        }
        this.publishCleanup({ status: 'cleanup-result', ...correlation, findings, analyzedAt, cacheExpiresAt }, request);
        published = true;
        return true;
      }
      return false;
    } catch (cause) {
      const failureAudience = usageScanFailureAudience({
        backgroundOwner: scan?.backgroundOwner ?? background,
        foregroundWaiters: request !== undefined && !cancelled() ? 1 : 0,
      });
      if (failureAudience !== 'quiet' && !cancelled()) {
        this.publishCleanup({
          status: 'cleanup-error',
          ...correlation,
          error: toProtocolError(request?.superseded === true || currentSnapshot?.() === false ? staleSource() : cause),
        }, request);
      }
      return false;
    } finally {
      finishPublication(published);
      performance.finish({ joined });
    }
  }

  /**
   * Single entry point for "dependency data just settled, make sure a
   * current background usage pass eventually runs": every caller (first
   * `ready`, manual Refresh, and the reload after a successful Upgrade/
   * Remove) calls this instead of running its ad-hoc trigger. Never
   * spins or polls: if it can't run right now: another usage analysis
   * (foreground or background) is in flight, or the panel's upgrade/remove
   * mutation lock is still held: it records the request and returns;
   * `triggerPendingBackgroundRefresh` (called from every place this
   * coordinator's `activeScan` is cleared) and DashboardPanel's
   * post-mutation-lock-release hook both retry it the moment whatever was
   * blocking it clears.
   *
   * `force: true` (manual Refresh, and every successful mutation reload)
   * always eventually runs a fresh pass even if the project's source
   * fingerprint hasn't changed since the last auto-run. A plain request
   * (first open, background revalidation) only actually scans once the
   * fingerprint has changed. Multiple requests before either can run
   * collapse into one pending slot: force always wins, so a forced request
   * can never be dropped just because a plain one already claimed the slot.
   */
  async requestBackgroundUsageRefresh(options: { force?: boolean } = {}): Promise<void> {
    if (this.backgroundStopped) return;
    this.mergePendingBackgroundRequest({ force: options.force === true, sequence: ++this.backgroundRequestSequence });
    await this.runPendingBackgroundRefresh();
  }

  private mergePendingBackgroundRequest(request: PendingBackgroundRequest): void {
    if (this.backgroundStopped || this.disposed || this.options.isDisposed()) return;
    const pending = this.pendingBackgroundRequest;
    this.pendingBackgroundRequest = {
      force: request.force || (pending?.force ?? false),
      sequence: Math.max(request.sequence, pending?.sequence ?? 0),
    };
  }

  /**
   * Idempotent: safe to call after anything that might have unblocked a
   * pending request. A no-op if nothing is pending or something still
   * blocks it (busy, mutation lock, or another caller already servicing the
   * pending slot).
   */
  async runPendingBackgroundRefresh(): Promise<void> {
    if (this.replacements.size > 0) await this.runPendingUsageReplacements();
    if (this.schedulingBackgroundRefresh || this.backgroundStopped || this.disposed) return;
    if (this.pendingBackgroundRequest === undefined || this.replacements.size > 0) return;
    if (this.cleanupHasPriority() || this.isBusy() || (this.options.isUpgradeBusy?.() ?? false)) return;

    this.schedulingBackgroundRefresh = true;
    try {
      // Claimed synchronously, before the first await below, so a second
      // concurrent caller can't also decide to service the same request.
      const pending = this.pendingBackgroundRequest;
      this.pendingBackgroundRequest = undefined;

      const controller = await this.options.ensureController();
      // Stopped while waiting for the controller: the claimed request is dropped.
      if (this.backgroundStopped || this.disposed) return;
      if (
        controller === undefined ||
        this.options.isDisposed() ||
        this.cleanupHasPriority() ||
        this.isBusy() ||
        (this.options.isUpgradeBusy?.() ?? false)
      ) {
        // Keep the claimed force flag when merging a newer request.
        this.mergePendingBackgroundRequest(pending);
        return;
      }

      const selected = this.options.getSelectedProject();
      if (selected === undefined) return;
      const identity = this.identityFor(controller, selected);
      const last = this.lastProjectAnalysis.get(selected.id);
      // A foreground scan may have satisfied this request during lookup.
      const force = pending.force && pending.sequence > this.satisfiedBackgroundSequence;
      if (shouldRunBackgroundUsageRefresh(force, last, identity)) {
        const result = await this.handleAnalyzeCleanup({ background: true, controller, pendingRequest: pending });
        if (typeof result !== 'boolean') {
          this.mergePendingBackgroundRequest(result);
          return;
        }
      }
    } finally {
      this.schedulingBackgroundRefresh = false;
    }
    // A request that arrived while the above was scheduling/running gets
    // its turn now, without the caller having to poll for it.
    await this.runPendingBackgroundRefresh();
  }

  private triggerPendingBackgroundRefresh(): void {
    // This path has no foreground caller to receive a rejection. Background
    // refresh errors are intentionally quiet, but must never become an
    // unhandled promise rejection in the extension host.
    this.runPendingBackgroundRefresh().catch(() => undefined);
  }

  /**
   * A read-only removal-impact preview for one or more packages: the single
   * "Analyze removal" card in the Manage dependency modal, and the bulk
   * Review step's inline impact check,
   * both funnel through here. Shares this coordinator's single-flight
   * shared scan guard, the identical one-pass `analyzeDependencyUsage` batch
   * scan `handleAnalyzeCleanup` already uses (one workspace read regardless
   * of how many packages are requested), and the same `UsageReferenceStore`:
   * "View references" on a source-reference evidence entry opens through
   * the existing `open-usage-reference` trust boundary, never a new one.
   *
   * Deliberately lighter-weight than the upgrade/removal execution path:
   * this never mutates anything and never gates the actual removal
   * transaction, so (like `handleWhereUsed`/`handleAnalyzeCleanup`) it
   * trusts `controller.upgradeSource` (the source that produced the current
   * scan) directly rather than re-reading disk. The real security boundary
   * for execution is unchanged: `bulk-remove` -> `confirm-remove` always
   * re-reads disk and re-validates eligibility fresh, regardless of what
   * this preview showed.
   *
   * Package names that aren't a real direct dependency of the current scan
   * reject the whole correlated request as stale. Returning a smaller package
   * set would leave the webview waiting for the exact set it requested.
   */
  async handleAnalyzeRemovalImpact(message: AnalyzeRemovalImpactMessage): Promise<void> {
    const requestedPackages = [...new Set(message.packages)].sort((left, right) => left.localeCompare(right));
    const operation: NonNullable<UsageAnalysisCoordinator['activeRemovalImpactRequest']> = {
      requestId: message.requestId,
      packages: requestedPackages,
      cancelled: false,
    };
    if (this.activeRemovalImpactRequest !== undefined) {
      this.options.sink.postMessage({
        ...foregroundUsageBusyMessage('removal'),
        requestId: message.requestId,
        packages: requestedPackages,
      });
      return;
    }
    this.activeRemovalImpactRequest = operation;

    const lookupProject = this.options.getSelectedProject()?.id;
    const lookupGeneration = lookupProject === undefined ? 0 : this.analysisState.generation(lookupProject);
    const controller = await this.options.ensureController();
    if (controller === undefined || operation.cancelled || this.disposed || this.options.isDisposed() ||
      this.activeRemovalImpactRequest !== operation || this.options.getSelectedProject()?.id !== lookupProject ||
      (lookupProject !== undefined && this.analysisState.generation(lookupProject) !== lookupGeneration)) {
      if (this.activeRemovalImpactRequest === operation) this.activeRemovalImpactRequest = undefined;
      return;
    }
    const rowNames = new Set(controller.lastResultRows().map((row) => row.name));
    const packageNames = requestedPackages.filter((name) => rowNames.has(name));
    const selected = this.options.getSelectedProject();
    if (selected === undefined || operation.cancelled || this.options.isDisposed() || this.activeRemovalImpactRequest !== operation) {
      if (this.activeRemovalImpactRequest === operation) this.activeRemovalImpactRequest = undefined;
      return;
    }

    if (packageNames.length !== requestedPackages.length) {
      this.visibleRemovalImpact = undefined;
      this.options.sink.postMessage({
        status: 'removal-impact-error',
        requestId: message.requestId,
        packages: requestedPackages,
        error: {
          code: 'STALE_SOURCE',
          message: 'The selected dependencies are no longer current. Refresh and analyze removal impact again.',
        },
      });
      if (this.activeRemovalImpactRequest === operation) this.activeRemovalImpactRequest = undefined;
      return;
    }

    const performance = createPerformanceSession(
      'Packageawy removal impact analysis',
      this.options.performanceEnabled?.() ?? false
    );
    performance.setMetadata('candidates', packageNames.length);
    let identity = this.identityFor(controller, selected);
    const endCache = performance.start('removal usage cache lookup');
    const current = (): boolean => !operation.cancelled && !this.disposed && !this.options.isDisposed() &&
      this.activeRemovalImpactRequest === operation && this.options.getSelectedProject()?.id === selected.id &&
      this.isCurrent(selected.id, identity) && usageSourceIdentitiesMatch(identity, this.identityFor(controller, selected));
    const validation = await this.validatedComplete(selected.id, packageNames, identity, current, performance);
    const cached = validation.entries;
    if ((!current() && !validation.revoked) || operation.cancelled || this.disposed || this.options.isDisposed() ||
      this.activeRemovalImpactRequest !== operation || this.options.getSelectedProject()?.id !== selected.id) {
      if (this.activeRemovalImpactRequest === operation) this.activeRemovalImpactRequest = undefined;
      return;
    }
    identity = this.identityFor(controller, selected);
    if (cached !== undefined) performance.increment('usage cache hits', cached.size);
    endCache({ hit: cached !== undefined, packages: cached?.size ?? 0 });
    let consumer: ForegroundUsageConsumer | undefined;
    let joinedProgressSubscriber: ((scanned: number, total: number) => void) | undefined;
    let joined = false;

    if (cached === undefined && this.foregroundOperations.isClaimed()) {
      this.visibleRemovalImpact = undefined;
      this.options.sink.postMessage({
        ...foregroundUsageBusyMessage('removal'),
        requestId: message.requestId,
        packages: packageNames,
      });
      performance.finish({ packages: packageNames.length, cached: false, joined: false });
      if (this.activeRemovalImpactRequest === operation) this.activeRemovalImpactRequest = undefined;
      return;
    }

    try {
      const source = controller.upgradeSource;
      const manifest = parseManifest(source.manifestText);
      const graph = buildDependencyGraph({
        root: controller.root,
        manifest,
        lockfileText: source.lockfileText,
        packageManager: source.packageManager,
        importerId: source.importerId,
      });
      const removing = new Set(packageNames);
      const peerRequirementIndex = buildPeerRequirementIndex(graph);
      const whyInstalledIndex = buildWhyInstalledIndex(graph);

      let resultsByPackage: ReadonlyMap<string, DependencyUsageResult>;
      if (cached !== undefined) {
        resultsByPackage = new Map([...cached].map(([name, entry]) => [name, entry.result]));
      } else {
        let scan = this.joinBackgroundScan(selected.id, identity, packageNames);
        joined = scan !== undefined;
        if (joined) performance.increment('usage joined scans');
        if (scan === undefined && this.isBusy()) {
          this.visibleRemovalImpact = undefined;
          this.options.sink.postMessage({
            ...foregroundUsageBusyMessage('removal'),
            requestId: message.requestId,
            packages: packageNames,
          });
          return;
        }
        this.visibleRemovalImpact = {
          projectId: selected.id,
          requestId: message.requestId,
          packages: packageNames,
          selectablePackages: new Set(),
          identity,
          ready: false,
        };
        this.options.sink.postMessage({
          status: 'removal-impact-analyzing',
          requestId: message.requestId,
          packages: packageNames,
          scanned: 0,
          total: 0,
        });
        scan ??= this.startScan({
          projectId: selected.id,
          identity,
          selected,
          manifestText: source.manifestText,
          prettierMajor: projectPrettierMajor(graph, manifest),
          packageNames,
          backgroundOwner: false,
          performance,
          onProgress: (scanned, total) => {
            if (operation.cancelled || this.activeRemovalImpactRequest !== operation) return;
            this.options.sink.postMessage({
              status: 'removal-impact-analyzing',
              requestId: message.requestId,
              packages: packageNames,
              scanned,
              total,
            });
          },
        });
        if (joined) {
          joinedProgressSubscriber = bindRequest((scanned: number, total: number) => {
            if (consumer?.cancelled === true || operation.cancelled || this.activeRemovalImpactRequest !== operation) return;
            this.options.sink.postMessage({
              status: 'removal-impact-analyzing',
              requestId: message.requestId,
              packages: packageNames,
              scanned,
              total,
            });
          });
          scan.progressSubscribers.add(joinedProgressSubscriber);
        }
        consumer = this.createForegroundConsumer(scan, !joined);
        if (consumer !== undefined) operation.consumer = consumer;
        if (consumer === undefined) {
          if (!joined) scan.cts.cancel();
          this.visibleRemovalImpact = undefined;
          this.options.sink.postMessage({
            ...foregroundUsageBusyMessage('removal'),
            requestId: message.requestId,
            packages: packageNames,
          });
          return;
        }
        resultsByPackage = await scan.promise;
        if (
          operation.cancelled ||
          this.activeRemovalImpactRequest !== operation ||
          consumer.cancelled ||
          scan.cts.token.isCancellationRequested ||
          !current()
        ) return;
        // Fresh removal scans and joined cleanup scans both make their
        // bounded parsed results reusable by later usage/removal requests.
        this.cacheResults(selected.id, identity, resultsByPackage);
      }
      // Cancellation means the user closed the review before results were
      // ready: same discipline as a cancelled background cleanup scan:
      // never publish a partial result as if it were complete.
      if (
        operation.cancelled ||
        this.activeRemovalImpactRequest !== operation ||
        this.disposed || this.options.isDisposed() ||
        !current()
      ) return;

      // analyzeDependencyUsage always returns an entry for every name it was
      // given (see its implementation), so `usageResult` is only ever
      // undefined here as a defensive fallback, never in practice.
      const assessments: RemovalImpactAssessment[] = packageNames.flatMap((name) => {
        const usageResult = resultsByPackage.get(name);
        if (usageResult === undefined) return [];
        const usageId = this.referenceStore.store(name, usageResult, selected.folder);
        const assessment = assessRemoval({
          usage: {
            references: usageResult.references,
            truncated: usageResult.truncated,
            ...(usageResult.coverageReasons === undefined ? {} : { coverageReasons: usageResult.coverageReasons }),
            conventionUncertainty: isFrameworkConventionPackage(name),
          },
          peerRequirements: peerRequirementsFor(graph, name, removing, peerRequirementIndex),
          stillRequiredBy: stillRequiredBy(graph, manifest.dependencies, name, removing, whyInstalledIndex),
        });
        return [{ packageName: name, assessment, usageId }];
      });

      this.visibleRemovalImpact = {
        projectId: selected.id,
        requestId: message.requestId,
        packages: packageNames,
        selectablePackages: new Set(
          assessments
            .filter(({ assessment }) => assessment.status === 'low-risk' || assessment.status === 'review')
            .map(({ packageName }) => packageName)
        ),
        identity,
        proofs: outsideConfigProofs(resultsByPackage.values()),
        expiresAt: Math.min(...[...resultsByPackage].map(([name, result]) =>
          cached?.get(name)?.cachedAt ?? this.analysisState.get(selected.id, name, identity)?.cachedAt ??
          Date.parse(result.scannedAt))) + USAGE_CACHE_TTL_MS,
        ready: true,
      };
      this.options.sink.postMessage({
        status: 'removal-impact-result',
        requestId: message.requestId,
        packages: packageNames,
        assessments,
        generatedAt: new Date().toISOString(),
      });
    } catch (cause) {
      const failureAudience = usageScanFailureAudience({
        backgroundOwner: consumer?.value.scan.backgroundOwner ?? false,
        foregroundWaiters: consumer?.cancelled === true ? 0 : 1,
      });
      if (
        failureAudience !== 'quiet' &&
        consumer?.cancelled !== true &&
        !operation.cancelled &&
        this.activeRemovalImpactRequest === operation &&
        !this.options.isDisposed() &&
        this.isCurrent(selected.id, identity)
      ) {
        this.visibleRemovalImpact = undefined;
        this.options.sink.postMessage({
          status: 'removal-impact-error',
          requestId: message.requestId,
          packages: packageNames,
          error: toProtocolError(cause),
        });
      }
    } finally {
      if (joinedProgressSubscriber !== undefined && consumer !== undefined) {
        consumer.value.scan.progressSubscribers.delete(joinedProgressSubscriber);
      }
      if (consumer !== undefined) this.releaseForegroundConsumer(consumer);
      if (this.activeRemovalImpactRequest === operation) this.activeRemovalImpactRequest = undefined;
      performance.finish({ packages: packageNames.length, cached: cached !== undefined, joined });
    }
  }

  handleCancelRemovalImpact(message: CancelRemovalImpactMessage): void {
    const operation = this.activeRemovalImpactRequest;
    if (operation === undefined || operation.requestId !== message.requestId || operation.cancelled) return;
    operation.cancelled = true;
    if (this.visibleRemovalImpact?.requestId === message.requestId) this.visibleRemovalImpact = undefined;
    const consumer = operation.consumer;
    if (consumer !== undefined) {
      this.foregroundOperations.cancel(consumer, (value) => {
        if (shouldCancelUnderlyingUsageScan(value.ownsScan)) value.scan.cts.cancel();
      });
    }
  }

  handleCancel(): void {
    if (this.activeCleanupRequest !== undefined) {
      this.cancelCleanupRequest(this.activeCleanupRequest);
      return;
    }
    this.foregroundOperations.cancelActive((consumer) => {
      if (shouldCancelUnderlyingUsageScan(consumer.ownsScan)) consumer.scan.cts.cancel();
    });
  }

  /**
   * The only place a usage-analysis reference is ever opened. See
   * usageReferenceStore.ts's doc for the trust boundary. A forged/stale
   * id or an out-of-range index resolves to null and is silently a no-op,
   * matching how DashboardPanel.openAdvisory already treats the equivalent
   * case for advisory URLs.
   */
  handleOpenReference(message: OpenUsageReferenceMessage): void {
    const resolved = this.referenceStore.resolveReference(message.usageId, message.referenceIndex);
    if (resolved === null) return;
    const { folder, reference } = resolved;
    this.options.platform.openFile(
      path.join(folder.path, ...reference.filePath.split('/')),
      reference.line > 0 ? { line: reference.line, column: reference.column } : undefined
    );
  }
}
