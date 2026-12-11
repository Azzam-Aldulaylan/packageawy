import path from 'node:path';
import type { ExactFileWatchPlan, ExactFileWatchRequest } from './exactFileWatchPlan.js';
import { exactWatchPathKey } from './platform/exactFileWatchIdentity.js';
import type { ExactFileWatchEvent, FileWatchReadiness } from './platform/fileWatchRegistration.js';
import type { FileWatcher } from './platform/fileWatchFilter.js';
import { CancellationTokenSource } from './platform/cancellation.js';
import {
  EXACT_WATCH_COMMITTED_PARENT_LIMIT, EXACT_WATCH_IDENTITY_LIMIT, EXACT_WATCH_SWAP_PARENT_LIMIT,
  EXACT_WATCH_REGISTRATION_LIMIT,
  type ExactWatchSwapFailure, type ExactWatchSwapOptions,
} from './exactFileWatchSwapTypes.js';

export class ExactWatchSwapError extends Error {
  constructor(readonly reason: ExactWatchSwapFailure, cause?: unknown) { super(reason, { cause }); }
}

interface Registration {
  parent: string;
  atoms: Set<string>;
  reserved: Set<string>;
  updating: boolean;
  updateCancel?: CancellationTokenSource | undefined;
  updateFailed: boolean;
  paths: Map<string, string>;
  request: ExactFileWatchRequest;
  owners: Map<symbol, Set<string>>;
  ready: Promise<FileWatchReadiness>;
  installed: Promise<FileWatchReadiness>;
  watcher?: FileWatcher;
  pending: boolean;
  closed: boolean;
}
export type WatchLease = Map<Registration, Set<string>>;

/** Owners share one mutable exact filter per installed parent and naming policy. */
export class ExactFileWatchPool {
  private readonly registrations = new Set<Registration>();
  private readonly identities = new Map<symbol, Set<string>>();

  constructor(
    private readonly watch: ExactWatchSwapOptions['watch'],
    private readonly onEvent: (event: ExactFileWatchEvent) => void,
    private readonly p: path.PlatformPath,
  ) {}

  private key(request: ExactFileWatchRequest, file: string): string {
    return exactWatchPathKey(file, this.p, request.caseSensitivityBySegment ?? request.caseSensitivity);
  }

  private parent(request: ExactFileWatchRequest): string {
    // Child policies can differ from the parent's own naming policy.
    return JSON.stringify([this.key(request, request.parent), request.caseSensitivity,
      request.caseSensitivityBySegment]);
  }

  check(plan: ExactFileWatchPlan, owner: symbol, identities: Set<string>): void {
    if (new Set(plan.requests.map(request => this.parent(request))).size > EXACT_WATCH_COMMITTED_PARENT_LIMIT) {
      throw new ExactWatchSwapError('committed-parent-limit');
    }
    const parents = new Set([...this.registrations].map(registration => registration.parent));
    for (const request of plan.requests) parents.add(this.parent(request));
    if (parents.size > EXACT_WATCH_SWAP_PARENT_LIMIT) throw new ExactWatchSwapError('swap-parent-limit');
    const all = new Set([...this.identities.values()].flatMap(entries => [...entries]));
    // Include filters still reserved by cancelled asynchronous factories.
    for (const registration of this.registrations) {
      for (const atom of registration.reserved) all.add(atom.slice(atom.indexOf(':') + 1));
    }
    for (const identity of identities) all.add(identity);
    if (all.size > EXACT_WATCH_IDENTITY_LIMIT) throw new ExactWatchSwapError('identity-limit');
    const retained = this.identities.get(owner) ?? new Set<string>();
    for (const identity of identities) retained.add(identity);
    this.identities.set(owner, retained);
  }

  acquire(plan: ExactFileWatchPlan, owner: symbol): WatchLease {
    const lease: WatchLease = new Map();
    for (const request of plan.requests) {
      if (!this.identities.has(owner)) break;
      const parent = this.parent(request);
      const files = new Map(request.files.map(file => [`file:${this.key(request, file)}`, file]));
      const structural = new Map(request.structuralPaths.map(file => [`structure:${this.key(request, file)}`, file]));
      const atoms = new Set([...files.keys(), ...structural.keys()]);
      const shared = [...this.registrations].find(registration => !registration.closed && registration.parent === parent);
      if (shared !== undefined) {
        for (const [atom, file] of [...files, ...structural]) shared.paths.set(atom, file);
        this.retain(shared, owner, atoms);
        lease.set(shared, atoms);
        this.update(shared, true);
        continue;
      }
      // Count reservations, not distinct parents. A cancelled factory still owns its slot.
      if (this.registrations.size >= EXACT_WATCH_REGISTRATION_LIMIT) throw new ExactWatchSwapError('registration-limit');
      const registration: Registration = { parent, atoms, reserved: new Set(atoms), updating: false, updateFailed: false, paths: new Map([...files, ...structural]), request,
        owners: new Map(), installed: Promise.resolve({ ready: false, reason: 'rejected' }),
        ready: Promise.resolve({ ready: false, reason: 'rejected' }), pending: true, closed: false };
      this.registrations.add(registration);
      this.retain(registration, owner, atoms);
      lease.set(registration, atoms);
      try {
        // Reserve ownership before invoking a factory that may emit or cancel synchronously.
        const pending = this.watch(request, event => { if (!registration.closed) this.onEvent(event); });
        registration.ready = registration.installed = Promise.resolve(pending).then(async watcher => {
          registration.pending = false;
          registration.watcher = watcher;
          if (registration.closed) {
            this.disposeWatcher(watcher);
            this.registrations.delete(registration);
          }
          return await watcher.ready;
        }).catch(() => {
          registration.pending = false;
          if (registration.closed) this.registrations.delete(registration);
          return { ready: false, reason: 'rejected' };
        });
      } catch {
        registration.pending = false;
        if (registration.closed) this.registrations.delete(registration);
      }
    }
    return lease;
  }

  private retain(registration: Registration, owner: symbol, atoms: Set<string>): void {
    const held = registration.owners.get(owner) ?? new Set<string>();
    for (const atom of atoms) held.add(atom);
    registration.owners.set(owner, held);
  }

  async ready(lease: WatchLease): Promise<void> {
    await Promise.all([...lease.keys()].map(async registration => {
      const result = await registration.ready;
      if (!result.ready) throw new ExactWatchSwapError(result.reason);
    }));
  }

  /** Trim accumulated intermediate rounds only after successful publication. */
  commit(owner: symbol, lease: WatchLease, identities: Set<string>): void {
    if (!this.identities.has(owner)) return;
    this.identities.set(owner, identities);
    this.release(owner, lease);
  }

  release(owner: symbol, keep?: WatchLease): void {
    if (keep === undefined) this.identities.delete(owner);
    for (const registration of this.registrations) {
      const atoms = keep?.get(registration);
      if (atoms === undefined) registration.owners.delete(owner);
      else if (registration.owners.has(owner) && !registration.closed) registration.owners.set(owner, atoms);
      if (registration.owners.size !== 0) { this.update(registration); continue; }
      registration.closed = true;
      registration.updateCancel?.cancel();
      // An async factory cannot be unregistered until it returns its handle.
      // Keep that reservation in both budgets until late cleanup has run.
      if (!registration.pending) {
        this.registrations.delete(registration);
        if (registration.watcher !== undefined) this.disposeWatcher(registration.watcher);
      }
    }
  }

  /** Partial observation retains old inputs under the new owner without accumulating owners. */
  retainPrevious(previous: symbol, owner: symbol): void {
    const identities = this.identities.get(owner);
    if (identities === undefined) return;
    for (const identity of this.identities.get(previous) ?? []) identities.add(identity);
    for (const registration of this.registrations) {
      const atoms = registration.owners.get(previous);
      if (atoms !== undefined) this.retain(registration, owner, atoms);
    }
    this.release(previous);
  }

  private update(registration: Registration, retry = false): void {
    const desired = new Set([...registration.owners.values()].flatMap(atoms => [...atoms]));
    const unchanged = desired.size === registration.atoms.size && [...desired].every(atom => registration.atoms.has(atom));
    if (unchanged && (registration.updating || !retry || !registration.updateFailed)) return;
    registration.atoms = desired;
    // Keep every possibly remote identity reserved until the latest filter is acknowledged.
    for (const atom of desired) registration.reserved.add(atom);
    if (registration.updating) {
      // The existing worker will apply the latest owners before releasing its waiters.
      registration.updateCancel?.cancel();
      return;
    }
    registration.updating = true;
    // Publish the wait before a local replacement can synchronously reenter the pool.
    let finish!: (result: FileWatchReadiness) => void;
    registration.ready = new Promise(resolve => { finish = resolve; });
    void this.applyUpdates(registration).then(finish, () => {
      registration.updateCancel?.dispose();
      registration.updateCancel = undefined;
      registration.updating = false;
      registration.updateFailed = true;
      finish({ ready: false, reason: 'rejected' });
    });
  }

  private async applyUpdates(registration: Registration): Promise<FileWatchReadiness> {
    while (true) {
      const desired = registration.atoms;
      const source = new CancellationTokenSource();
      registration.updateCancel = source;
      const request = { ...registration.request,
        files: [...desired].filter(atom => atom.startsWith('file:')).map(atom => registration.paths.get(atom)!),
        structuralPaths: [...desired].filter(atom => atom.startsWith('structure:')).map(atom => registration.paths.get(atom)!) };
      const apply = async (): Promise<FileWatchReadiness> => {
        if (registration.closed) return { ready: false, reason: 'disposed' };
        if (source.token.isCancellationRequested) return { ready: false, reason: 'rejected' };
        return await registration.watcher?.updateExact?.(request, source.token) ?? { ready: false, reason: 'rejected' };
      };
      // Preserve synchronous local filtering and B's initial registration readiness barrier.
      const installed = registration.installed;
      const updating = registration.watcher === undefined ? installed.then(apply) : apply();
      const result = await Promise.all([installed, updating]).then(([before, after]) => before.ready ? after : before)
        .catch((): FileWatchReadiness => ({ ready: false, reason: 'rejected' }));
      source.dispose();
      registration.updateCancel = undefined;
      if (!registration.closed && desired !== registration.atoms) continue;
      registration.updating = false;
      registration.updateFailed = !result.ready;
      if (result.ready) {
        registration.reserved = new Set(desired);
        for (const atom of registration.paths.keys()) {
          if (!desired.has(atom)) registration.paths.delete(atom);
        }
      }
      return result;
    }
  }

  private disposeWatcher(watcher: FileWatcher): void {
    try { watcher.dispose(); } catch { /* Teardown must not prevent other releases. */ }
  }
}
