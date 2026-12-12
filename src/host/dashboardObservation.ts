import { homedir } from 'node:os';
import { ExactFileWatchSwap, type ExactWatchSwapClock, type ExactWatchSwapOptions } from './exactFileWatchSwap.js';
import type { ExactWatchScope } from './exactFileWatchPlan.js';
import type { FileChangeKind } from '../core/cache/fileChangeCoordinator.js';
import type { DiscoveredProject, ResolvedProject } from './projectResolution.js';
import { observedWatchPlan } from './observedWatchPlan.js';
import type { Disposable, HostPlatform } from './platform/hostPlatform.js';
import type { BackgroundRefreshOutcome } from './dashboardController.js';

export const OBSERVATION_RETRY_DELAYS_MS = [2_000, 4_000, 8_000] as const;
export const OBSERVATION_ACTION_WAIT_MS = 5_000;

/** Preparation and bounded retry policy. All refresh requests return to the panel's coordinator. */
export class DashboardObservation implements Disposable {
  private swapper: ExactFileWatchSwap;
  private readonly clock: ExactWatchSwapClock;
  private active: { cancel(): void } | undefined;
  private timer: unknown;
  private retries = 0;
  private retryDue = false;
  private selection: string | undefined;
  private disposed = false;
  private worked = false;
  private settling: Promise<unknown> = Promise.resolve();
  private readOwner: symbol | undefined;
  showNote = false;
  private reading = false;
  private refreshPending = false;
  private refreshFailure: number | undefined;
  private terminalReadDue = false;
  private retryRefresh: () => void = () => {};
  private releaseRefreshHold: (generation: number) => Promise<boolean> = async () => false;
  private subscription: Disposable | undefined;
  private refreshSettled: Promise<void> = Promise.resolve();
  private releaseRefresh: () => void = () => {};
  get pending(): boolean { return this.reading || this.refreshPending; }
  set pending(value: boolean) { this.reading = value; }

  subscribe(platform: Pick<HostPlatform, 'onDidChangeObservationPending' | 'retryObservation' | 'releaseObservation'>): void {
    this.subscription?.dispose();
    this.retryRefresh = () => platform.retryObservation?.();
    this.releaseRefreshHold = generation => platform.releaseObservation?.(generation) ?? Promise.resolve(false);
    this.subscription = platform.onDidChangeObservationPending?.((pending, failure) => this.setRefreshPending(pending, failure));
  }

  setRefreshPending(pending: boolean, failure?: number): void {
    if (this.disposed || this.refreshPending === pending && this.refreshFailure === failure) return;
    const failed = failure !== undefined && this.refreshFailure !== failure;
    this.refreshFailure = failure;
    if (this.refreshPending !== pending) {
      this.refreshPending = pending;
      if (pending) this.refreshSettled = new Promise(resolve => { this.releaseRefresh = resolve; });
      else this.releaseRefresh();
    }
    if (failed) { this.terminalReadDue = true; this.complete = false; }
    this.note(this.complete, this.showNote, this.pending);
    if (failed) this.options.refresh();
  }

  private note(complete: boolean, show: boolean, pending: boolean): void {
    this.options.note(complete, show, pending || this.refreshPending);
  }
  revision = 0;
  readSettled: Promise<ResolvedProject | undefined> = Promise.resolve(undefined);
  displaySettled: Promise<BackgroundRefreshOutcome | void> = Promise.resolve();
  complete = true;

  constructor(private readonly options: {
    platform: Pick<HostPlatform, 'watchExactFiles'>;
    accepted(selection: string, kind: FileChangeKind, preparing: boolean): void;
    refresh(): void;
    isRefreshing?(): boolean;
    log?(line: string): void;
    note(complete: boolean, show: boolean, pending: boolean): void;
    clock?: ExactWatchSwapClock;
    swap?: Partial<ExactWatchSwapOptions>;
    scope?: (candidate: DiscoveredProject) => ExactWatchScope;
  }) {
    this.clock = options.clock ?? { setTimeout: (fn, ms) => setTimeout(fn, ms),
      clearTimeout: handle => clearTimeout(handle as NodeJS.Timeout) };
    this.swapper = this.createSwapper();
  }

  private createSwapper(): ExactFileWatchSwap {
    const options = this.options;
    return new ExactFileWatchSwap({
      plan: options.swap?.plan ?? observedWatchPlan,
      timeoutMs: OBSERVATION_ACTION_WAIT_MS, ...options.swap, clock: this.clock,
      watch: (request, listener) => options.platform.watchExactFiles(request, listener),
      onAcceptedEvent: ({ selection, preparing, inputs }) => {
        // Both panel eviction sites consume this classification. Unknown provenance
        // must evict the selected shared lockfile rather than guess from its name.
        const lockfile = inputs === undefined || inputs.some(input => input.reason === 'lockfile');
        options.accepted(selection, lockfile ? 'lockfile' : inputs.some(input => input.reason === 'manifest')
          ? 'manifest' : 'configuration', preparing);
      },
      requestRefresh: ({ reason }) => { if (reason === 'overflow') options.refresh(); },
    });
  }

  cancel(): void {
    this.revision++;
    this.pending = false;
    this.active?.cancel();
    this.active = undefined;
    this.retryDue = false;
    if (this.timer !== undefined) this.clock.clearTimeout(this.timer);
    this.timer = undefined;
  }

  read<T extends object>(candidate: DiscoveredProject, discover: () => Promise<T>,
    publish: (snapshot: T, complete: boolean) => void, isCurrent: () => boolean,
    initial?: (snapshot: T) => void): Promise<T | undefined> {
    const owner = Symbol(candidate.id);
    this.readOwner = owner;
    const run = this.readRun(candidate, discover, publish, isCurrent, initial).finally(() => {
      if (this.readOwner === owner) { this.pending = false; this.active = undefined; }
    });
    const settled = run.catch(() => {});
    if (this.readOwner === owner) this.settling = settled;
    return run;
  }

  async whenSettled(): Promise<void> {
    while (this.pending && !this.disposed) await Promise.all([this.settling, this.refreshSettled]);
  }

  /** Repeated supersession cannot extend a single action's wait indefinitely. */
  async waitForActions(): Promise<void> {
    if (!this.pending) return;
    const preparing = this.settling;
    let timer: unknown;
    try {
      await Promise.race([this.whenSettled(), new Promise<void>(resolve => {
        timer = this.clock.setTimeout(resolve, OBSERVATION_ACTION_WAIT_MS);
      })]);
    } finally { if (timer !== undefined) this.clock.clearTimeout(timer); }
    // Its swap deadline was installed first. Let that same run finish settling
    // when both fake-clock deadlines fire before either promise continuation.
    if (this.reading && this.settling === preparing) await preparing;
  }

  private async readRun<T extends object>(candidate: DiscoveredProject, discover: () => Promise<T>,
    publish: (snapshot: T, complete: boolean) => void, isCurrent: () => boolean,
    initial?: (snapshot: T) => void): Promise<T | undefined> {
    if (this.disposed) return undefined;
    if (this.refreshFailure !== undefined && !this.terminalReadDue) this.retryRefresh();
    const failure = this.refreshFailure;
    this.terminalReadDue = false;
    this.cancel();
    const previous = this.selection;
    if (previous !== candidate.id) {
      this.retries = 0;
      this.worked = false; this.showNote = false;
    }
    this.selection = candidate.id;
    this.pending = true;
    let published = false;
    const apply = (snapshot: T, complete: boolean) => {
      if (this.disposed || !isCurrent()) return;
      this.complete = complete && this.refreshFailure === undefined;
      publish(snapshot, this.complete);
      published = true;
    };
    let cancelRun = () => {};
    let cancelled = false;
    const owner = { cancel: () => { cancelled = true; cancelRun(); } };
    // Reserve ownership before discovery or a synchronous host callback can reenter.
    this.active = owner;
    this.note(this.complete, this.showNote, true);
    if (this.active !== owner) return undefined;
    let first = true;
    const run = this.swapper.swap({ selection: candidate.id,
      context: previous === undefined ? 'startup' : previous === candidate.id ? 'same-project' : 'project-switch',
      scope: this.options.scope?.(candidate) ?? { folderPath: candidate.folder.path, homeDir: homedir(),
        casePolicy: () => 'insensitive' },
      discover: () => discover().then(snapshot => {
        if (first && this.active === owner && run.isActive() && !cancelled && isCurrent()) { first = false; initial?.(snapshot); }
        return snapshot;
      }), publish: snapshot => apply(snapshot, true), publishIncomplete: snapshot => apply(snapshot, false),
    });
    cancelRun = () => run.cancel();
    if (cancelled) run.cancel();
    const result = await run.result;
    if (this.active !== owner || this.disposed || !isCurrent()) return undefined;
    this.active = undefined;
    this.pending = false;
    if (result.status === 'incomplete') {
      if (result.reason === 'publish') throw result.cause;
      if ('snapshot' in result && result.reason !== 'coverage' && result.currentRead) apply(result.snapshot as T, false);
    }
    if (failure !== undefined && this.refreshFailure === failure && published &&
        (result.status === 'complete' || result.status === 'incomplete' && result.reason !== 'read')) {
      const revision = this.revision;
      try { await this.releaseRefreshHold(failure); } catch { /* Keep the authoritative hold until RPC confirms release. */ }
      if (this.disposed || revision !== this.revision || !isCurrent() || this.refreshFailure !== failure) return undefined;
      this.complete = false;
      this.showNote = this.worked;
      this.note(false, this.showNote, this.refreshPending);
      return result.snapshot;
    }
    if (result.status === 'complete' && this.refreshFailure !== undefined) {
      this.complete = false;
      this.note(false, this.showNote, true);
      return result.snapshot;
    }
    if (result.status === 'complete') {
      this.complete = true;
      this.retries = 0;
      this.worked = true; this.showNote = false;
      this.note(true, false, false);
      return result.snapshot;
    }
    if (result.status !== 'incomplete') return undefined;
    try { this.options.log?.(`File observation incomplete: ${result.reason}`); } catch { /* Diagnostics do not own refresh. */ }
    this.complete = false;
    const delay = OBSERVATION_RETRY_DELAYS_MS[this.retries];
    if (delay !== undefined) {
      this.retries++;
      this.timer = this.clock.setTimeout(() => {
        this.timer = undefined;
        if (!this.disposed && isCurrent()) { this.retryDue = true; this.resumeRetry(); }
      }, delay);
    }
    this.showNote = this.worked && delay === undefined;
    this.note(false, this.showNote, false);
    if (result.reason === 'read') throw result.cause ?? new Error('Could not read project data.');
    if (result.reason !== 'coverage' && !result.currentRead) return undefined;
    if (!('snapshot' in result)) throw result.cause ?? new Error('Could not read project data.');
    return result.snapshot;
  }

  /** A slow scan retains one due retry without starting another read or scan. */
  resumeRetry(): void {
    if (this.disposed || !this.retryDue || this.active !== undefined || this.options.isRefreshing?.()) return;
    this.retryDue = false;
    this.options.refresh();
  }

  reset(): void {
    this.cancel();
    this.swapper.dispose();
    this.swapper = this.createSwapper();
    this.selection = undefined;
    this.retries = 0;
    this.worked = false; this.showNote = false; this.pending = false;
    this.note(false, false, false);
  }

  dispose(): void {
    this.disposed = true;
    this.subscription?.dispose();
    this.subscription = undefined;
    this.releaseRefresh();
    this.cancel();
    this.swapper.dispose();
  }
}
