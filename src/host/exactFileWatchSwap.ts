import path from 'node:path';
import { planExactFileWatches, type ExactFileWatchPlan } from './exactFileWatchPlan.js';
import { ExactFileWatchPool, ExactWatchSwapError, type WatchLease } from './exactFileWatchPool.js';
import { exactWatchSpellingKey } from './platform/exactFileWatchIdentity.js';
import { exactFileWatchMatcher, type ExactFileWatchEvent } from './platform/exactFileWatchMatcher.js';
import type { Disposable } from './platform/hostPlatform.js';
import { ProjectInputRecorder } from './projectInputDependencies.js';
import {
  EXACT_WATCH_EVENTS_PER_ROUND, EXACT_WATCH_ROUND_LIMIT, EXACT_WATCH_SWAP_TIMEOUT_MS,
  type ExactWatchSwapOptions, type ExactWatchSwapRequest, type ExactWatchSwapResult,
  type ExactWatchSwapRun, type ExactWatchSwapState,
} from './exactFileWatchSwapTypes.js';

export * from './exactFileWatchSwapTypes.js';
type Stop = 'cancelled' | 'superseded' | 'disposed' | 'deadline';
interface Attempt {
  owner: symbol;
  selection: string;
  round: number;
  dirty: boolean;
  events: number;
  published: boolean;
  matches: ((event: ExactFileWatchEvent) => boolean)[];
  interrupted: Promise<Stop>;
  stopped?: Stop;
  stop(reason: Stop): void;
}
interface Committed {
  owner: symbol;
  selection: string;
  matches: Attempt['matches'];
}
interface Observation<T> {
  snapshot: T;
  plan: ExactFileWatchPlan;
  signature: string;
  identities: Set<string>;
}
class Interrupted extends Error {
  constructor(readonly reason: Stop) { super(reason); }
}

/** Preparation only. Callers supply discovery, synchronous publication and the existing refresh owner. */
export class ExactFileWatchSwap implements Disposable {
  private readonly pool: ExactFileWatchPool;
  private readonly clock;
  private readonly p;
  private active: Attempt | undefined;
  private committed: Committed | undefined;
  private selection: string | undefined;
  private refreshRequested = false;
  private idleEvents = 0;
  private disposed = false;

  constructor(private readonly options: ExactWatchSwapOptions) {
    this.clock = options.clock ?? { setTimeout: (callback: () => void, delay: number) => setTimeout(callback, delay),
      clearTimeout: (handle: unknown) => clearTimeout(handle as NodeJS.Timeout) };
    this.p = options.fileSystem?.path ?? path;
    this.pool = new ExactFileWatchPool(options.watch, event => this.event(event), this.p);
  }

  swap<T>(request: ExactWatchSwapRequest<T>): ExactWatchSwapRun<T> {
    this.active?.stop('superseded');
    this.selection = request.selection;
    this.refreshRequested = false;
    this.idleEvents = 0;
    let interrupt!: (reason: Stop) => void;
    const attempt: Attempt = {
      owner: Symbol(request.selection), selection: request.selection, round: 0, dirty: false,
      events: 0, published: false, matches: [], interrupted: new Promise(resolve => { interrupt = resolve; }),
      stop: reason => {
        if (attempt.stopped !== undefined || attempt.published) return;
        attempt.stopped = reason;
        this.pool.release(attempt.owner);
        interrupt(reason);
      },
    };
    this.active = attempt;
    if (this.disposed) attempt.stop('disposed');
    if (request.token?.isCancellationRequested) attempt.stop('cancelled');
    const cancel = () => attempt.stop('cancelled');
    return { result: this.run(request, attempt), cancel, dispose: cancel };
  }

  private state(attempt: Attempt, state: ExactWatchSwapState): void {
    try { this.options.onState?.(state, attempt.round); } catch { /* Diagnostics cannot own preparation. */ }
  }

  private current(attempt: Attempt): void {
    if (attempt.stopped !== undefined) throw new Interrupted(attempt.stopped);
    if (this.disposed) throw new Interrupted('disposed');
    if (this.active !== attempt) throw new Interrupted('superseded');
  }

  private async wait<T>(attempt: Attempt, work: Promise<T>): Promise<T> {
    // Observe work even if a synchronous factory callback just cancelled this attempt.
    const value = await Promise.race([work, attempt.interrupted.then(reason => { throw new Interrupted(reason); })]);
    this.current(attempt);
    return value;
  }

  private async observe<T>(request: ExactWatchSwapRequest<T>, attempt: Attempt, phase: ExactWatchSwapState): Promise<Observation<T>> {
    this.current(attempt);
    this.state(attempt, phase);
    this.current(attempt);
    const recorder = new ProjectInputRecorder();
    let snapshot: T;
    try { snapshot = await this.wait(attempt, recorder.run(() => request.discover())); }
    catch (cause) { if (cause instanceof Interrupted) throw cause; throw new ExactWatchSwapError('read', cause); }
    const inputs = recorder.snapshot();
    this.state(attempt, 'planning');
    this.current(attempt);
    let plan: ExactFileWatchPlan;
    try {
      plan = await this.wait(attempt, this.options.plan?.(inputs, request.scope)
        ?? planExactFileWatches(inputs, request.scope, this.options.fileSystem));
    } catch (cause) { if (cause instanceof Interrupted) throw cause; throw new ExactWatchSwapError('plan', cause); }
    // Match A's identity contract: dots after a symlink cannot be collapsed lexically.
    const key = (file: string) => exactWatchSpellingKey(file, this.p, request.scope.casePolicy);
    const identities = new Set(plan.identities.map(identity => key(identity.path)));
    for (const watch of plan.requests) {
      for (const file of [...watch.files, ...watch.structuralPaths]) identities.add(key(file));
    }
    const sort = (values: readonly unknown[]) => values.map(value => JSON.stringify(value)).sort();
    const signature = JSON.stringify([
      sort(inputs.map(input => [key(input.path), input.kind, input.reason, input.operation, input.status, input.signature])),
      sort(plan.requests.map(watch => [key(watch.parent), watch.caseSensitivity, watch.caseSensitivityBySegment,
        sort(watch.files.map(key)), sort(watch.structuralPaths.map(key))])),
      sort(plan.identities.map(identity => [key(identity.path), identity.kind])), plan.complete, sort(plan.incomplete),
    ]);
    return { snapshot, plan, signature, identities };
  }

  private check<T>(attempt: Attempt, observed: Observation<T>): void {
    if (!observed.plan.complete) throw new ExactWatchSwapError('coverage');
    this.pool.check(observed.plan, attempt.owner, observed.identities);
  }

  private async prepare<T>(attempt: Attempt, observed: Observation<T>): Promise<WatchLease> {
    this.current(attempt);
    this.check(attempt, observed);
    // Earlier discovered inputs remain relevant throughout preparation.
    attempt.matches.push(...observed.plan.requests.map(request => exactFileWatchMatcher(request, this.p)));
    this.state(attempt, 'registering');
    this.current(attempt);
    const lease = this.pool.acquire(observed.plan, attempt.owner);
    this.state(attempt, 'awaiting-readiness');
    await this.wait(attempt, this.pool.ready(lease));
    return lease;
  }

  private async run<T>(request: ExactWatchSwapRequest<T>, attempt: Attempt): Promise<ExactWatchSwapResult<T>> {
    const timer = this.clock.setTimeout(() => attempt.stop('deadline'), EXACT_WATCH_SWAP_TIMEOUT_MS);
    let subscription: Disposable | undefined;
    let latest: Observation<T> | undefined;
    try {
      this.current(attempt);
      subscription = request.token?.onCancellationRequested(() => attempt.stop('cancelled'));
      for (attempt.round = 1; attempt.round <= EXACT_WATCH_ROUND_LIMIT; attempt.round += 1) {
        attempt.dirty = false;
        attempt.events = 0;
        latest ??= await this.observe(request, attempt, 'discovering');
        await this.prepare(attempt, latest);
        latest = await this.observe(request, attempt, 'rereading');
        const lease = await this.prepare(attempt, latest);
        const validation = await this.observe(request, attempt, 'revalidating');
        this.check(attempt, validation);
        const stable = latest.signature === validation.signature;
        latest = validation;
        if (!stable || attempt.dirty) continue;
        this.state(attempt, 'publishing');
        this.current(attempt);
        if (attempt.dirty) continue;
        // No await between the last validation, publication and ownership transfer.
        attempt.published = true;
        try { request.publish(latest.snapshot, 'complete'); }
        catch (cause) { attempt.published = false; throw new ExactWatchSwapError('publish', cause); }
        if (this.disposed || this.active !== attempt) {
          this.pool.release(attempt.owner);
          return { status: 'complete', observation: 'complete', snapshot: latest.snapshot, rounds: attempt.round };
        }
        const previous = this.committed;
        this.committed = { owner: attempt.owner, selection: attempt.selection,
          matches: latest.plan.requests.map(watch => exactFileWatchMatcher(watch, this.p)) };
        attempt.matches = this.committed.matches;
        this.state(attempt, 'retiring');
        if (!this.disposed && this.committed?.owner === attempt.owner) this.pool.commit(attempt.owner, lease, latest.identities);
        else this.pool.release(attempt.owner);
        if (previous !== undefined) this.pool.release(previous.owner);
        this.state(attempt, 'complete');
        return { status: 'complete', observation: 'complete', snapshot: latest.snapshot, rounds: attempt.round };
      }
      throw new ExactWatchSwapError('round-limit');
    } catch (cause) {
      this.pool.release(attempt.owner);
      const rounds = Math.min(attempt.round, EXACT_WATCH_ROUND_LIMIT);
      if (cause instanceof Interrupted && cause.reason !== 'deadline') {
        this.state(attempt, cause.reason);
        return { status: cause.reason, observation: 'incomplete', evidenceFreshness: false, reviveRemovalEvidence: false, rounds };
      }
      const reason = cause instanceof ExactWatchSwapError ? cause.reason
        : cause instanceof Interrupted ? 'deadline' : 'read';
      const retainedPrevious = request.context === 'same-project' && this.committed?.selection === request.selection;
      if (!retainedPrevious && this.active === attempt && this.committed !== undefined) {
        this.pool.release(this.committed.owner);
        this.committed = undefined;
      }
      this.state(attempt, 'incomplete');
      return { status: 'incomplete', observation: 'incomplete', evidenceFreshness: false, reviveRemovalEvidence: false,
        reason, retainedPrevious, cause: cause instanceof ExactWatchSwapError ? cause.cause : cause, ...(latest === undefined ? {} : { snapshot: latest.snapshot }), rounds };
    } finally {
      this.clock.clearTimeout(timer);
      subscription?.dispose();
      if (this.active === attempt) this.active = undefined;
    }
  }

  private event(event: ExactFileWatchEvent): void {
    if (this.disposed) return;
    const attempt = this.active;
    const preparing = attempt !== undefined && attempt.stopped === undefined && !attempt.published;
    const matchesCandidate = attempt !== undefined && attempt.stopped === undefined
      && attempt.matches.some(matches => matches(event));
    const matchesCommitted = this.committed?.selection === this.selection
      && this.committed?.matches.some(matches => matches(event));
    if ((!matchesCandidate && !matchesCommitted) || this.selection === undefined) return;
    try { this.options.onAcceptedEvent?.({ selection: this.selection, event, preparing }); }
    catch { /* Owner failures must not suppress dirty tracking or the scheduling signal. */ }
    if (this.disposed || this.active !== attempt) return;
    if (preparing) {
      attempt.dirty = true;
      attempt.events = Math.min(attempt.events + 1, EXACT_WATCH_EVENTS_PER_ROUND + 1);
      if (attempt.events > EXACT_WATCH_EVENTS_PER_ROUND) this.refresh('overflow');
    } else {
      this.idleEvents = Math.min(this.idleEvents + 1, EXACT_WATCH_EVENTS_PER_ROUND + 1);
      this.refresh(this.idleEvents > EXACT_WATCH_EVENTS_PER_ROUND ? 'overflow' : 'change');
    }
  }

  private refresh(reason: 'change' | 'overflow'): void {
    if (this.refreshRequested || this.selection === undefined) return;
    this.refreshRequested = true;
    try { this.options.requestRefresh({ selection: this.selection, reason }); }
    catch { /* The refresh owner handles its own failures. */ }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.active?.stop('disposed');
    if (this.active?.published) this.pool.release(this.active.owner);
    if (this.committed !== undefined) this.pool.release(this.committed.owner);
    this.committed = undefined;
  }
}
