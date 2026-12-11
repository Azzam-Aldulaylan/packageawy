import type { CachedResponse, EtagStore } from './versions.js';

// One scalar for all stores also works through instrumentation/cancellation
// wrappers. No key, store, or completed request is retained here.
let dispatchSequence = 0n;
const stamp = Symbol('registry request dispatch');
type OrderedResponse = CachedResponse & { [stamp]?: bigint };
const sequenceOf = (entry: OrderedResponse | undefined): bigint => entry?.[stamp] ?? 0n;

function mark(entry: OrderedResponse, sequence: bigint): void {
  // Session-only metadata: keep persistence, ETag/body serialization, TTL and
  // eviction order unchanged. A 304 advances only this in-memory stamp.
  Object.defineProperty(entry, stamp, { value: sequence, writable: true, configurable: true });
}

/** Capture the conditional representation, then stamp via dispatch at transport start.
 * Freshest dispatched successful request wins against a live cache entry.
 * Eviction/deletion intentionally forgets ordering; no tombstones accumulate.
 */
export function prepareCacheRequest(store: EtagStore, key?: string): {
  cached: CachedResponse | undefined;
  dispatch(): void;
  set(value: CachedResponse, target?: string): void;
  refresh(): void;
  delete(): void;
} {
  const cached = key === undefined ? undefined : store.get(key);
  const observedSequence = sequenceOf(cached);
  let sequence = 0n;
  const matchesRepresentation = (): boolean => key !== undefined && store.get(key, 'ordering') === cached;
  const matchesSnapshot = (): boolean => matchesRepresentation() && sequenceOf(cached) === observedSequence;
  return {
    cached,
    dispatch() { sequence = ++dispatchSequence; },
    set(value, target = key) {
      if (target === undefined || sequence <= sequenceOf(store.get(target, 'ordering'))) return;
      mark(value, sequence);
      store.set(target, value);
    },
    refresh() {
      if (cached !== undefined && matchesRepresentation() && sequence > sequenceOf(cached)) mark(cached, sequence);
    },
    delete() {
      // A corrupt 304 must never delete a replacement or a newer validation,
      // even when both requests originally observed the very same object.
      if (key !== undefined && cached !== undefined && matchesSnapshot()) store.delete?.(key);
    },
  };
}
