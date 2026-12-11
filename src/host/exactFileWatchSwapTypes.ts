import type { ExactFileWatchPlan, ExactWatchFileSystem, ExactWatchScope } from './exactFileWatchPlan.js';
import type { CancellationToken, Disposable } from './platform/hostPlatform.js';
import type { ExactFileWatchEvent, ExactFileWatchListener, ExactFileWatchRequest, FileWatchReadiness } from './platform/fileWatchRegistration.js';
import type { FileWatcher } from './platform/fileWatchFilter.js';
import type { ProjectInputDependency } from './projectInputDependencies.js';
import type { MatchedWatchInput } from './exactWatchInputMatch.js';

export const EXACT_WATCH_COMMITTED_PARENT_LIMIT = 128;
export const EXACT_WATCH_SWAP_PARENT_LIMIT = 256;
/** Includes closed registrations whose asynchronous factories have not returned. */
export const EXACT_WATCH_REGISTRATION_LIMIT = 256;
/** Distinct path spellings across inputs, targets, symlinks and structural match paths. */
export const EXACT_WATCH_IDENTITY_LIMIT = 2_048;
export const EXACT_WATCH_ROUND_LIMIT = 4;
export const EXACT_WATCH_EVENTS_PER_ROUND = 256;
/** Whole preparation deadline, including discovery, planning and host readiness. */
export const EXACT_WATCH_SWAP_TIMEOUT_MS = 60_000;

export interface ExactWatchSwapClock {
  setTimeout(callback: () => void, delayMs: number): unknown;
  clearTimeout(handle: unknown): void;
}

export type ExactWatchSwapState = 'discovering' | 'planning' | 'registering' | 'awaiting-readiness'
  | 'rereading' | 'revalidating' | 'publishing' | 'retiring' | 'complete' | 'incomplete'
  | 'cancelled' | 'superseded' | 'disposed';
export type ExactWatchSwapFailure = 'coverage' | 'committed-parent-limit' | 'swap-parent-limit'
  | 'registration-limit' | 'identity-limit' | 'round-limit' | 'deadline' | 'read' | 'plan' | 'publish'
  | Extract<FileWatchReadiness, { ready: false }>['reason'];

export type ExactWatchSwapResult<T> =
  // Complete observation is a prerequisite, not a replacement for usage/removal evidence checks.
  | { status: 'complete'; observation: 'complete'; snapshot: T; rounds: number }
  | { status: 'incomplete'; observation: 'incomplete'; evidenceFreshness: false; reviveRemovalEvidence: false;
    reason: ExactWatchSwapFailure; retainedPrevious: boolean; currentRead?: boolean; cause?: unknown; snapshot?: T; rounds: number }
  | { status: 'cancelled' | 'superseded' | 'disposed'; observation: 'incomplete'; evidenceFreshness: false;
    reviveRemovalEvidence: false; rounds: number };

export interface ExactWatchSwapRequest<T> {
  /** Project/selection ownership captured by the refresh owner, never inferred from events. */
  selection: string;
  context: 'startup' | 'same-project' | 'project-switch';
  scope: ExactWatchScope;
  /** Must perform real reads. Cached discovery cannot establish stability. Recorded automatically. */
  discover(): Promise<T>;
  /** Synchronous publication is the ownership boundary. Keep other evidence checks in the caller. */
  publish(snapshot: T, observation: 'complete'): void;
  /** Callers may display stable reads with partial coverage, without granting freshness.
   * Retains previous same-project watches until a complete swap can retire them. */
  publishIncomplete?(snapshot: T): void;
  token?: CancellationToken;
}

export interface ExactWatchSwapOptions {
  /** Callers may bound action waiting more tightly than the standalone default. */
  timeoutMs?: number;
  /** HostPlatform.watchExactFiles fits directly. Async factories also get late-completion cleanup. */
  watch(request: ExactFileWatchRequest, listener: ExactFileWatchListener): FileWatcher | Promise<FileWatcher>;
  /** Synchronous for every matching event, including preparation and overflow bursts.
   * The sole owner invalidates immediately and unions classified kinds in its own
   * self-draining queue before cache eviction.
   */
  onAcceptedEvent?(notification: { selection: string; event: ExactFileWatchEvent;
    /** Undefined when accepted without an identifiable recorded input. */
    inputs: readonly MatchedWatchInput[] | undefined;
    preparing: boolean }): void;
  /** Scheduling signal only, coalesced until the next swap. Event data is delivered independently above. */
  requestRefresh(request: { selection: string; reason: 'change' | 'overflow' }): void;
  clock?: ExactWatchSwapClock;
  fileSystem?: ExactWatchFileSystem;
  /** Test seam. Production defaults to the exact watch planner. */
  plan?(inputs: readonly ProjectInputDependency[], scope: ExactWatchScope): Promise<ExactFileWatchPlan>;
  onState?(state: ExactWatchSwapState, round: number): void;
}

export interface ExactWatchSwapRun<T> extends Disposable {
  readonly result: Promise<ExactWatchSwapResult<T>>;
  isActive(): boolean;
  cancel(): void;
}
