import type { Advisory, AttributedAdvisory, PatchedVersionResult } from './types.js';

/** Private provenance for JSON graphs whose own data is audited and deeply frozen. */
const immutableGraphs = new WeakSet<object>();

export function isImmutableJson(value: object): boolean {
  return immutableGraphs.has(value);
}

/**
 * Own the parser's fresh graph before publishing it. Native JSON.parse (no
 * reviver) guarantees plain own data, dense arrays, and no aliases or cycles;
 * only overflowed numbers and own toJSON keys still need rejection. Never
 * accept an object here: caller-owned graphs require immutableJsonCopy.
 */
export function parseImmutableJson(text: string): unknown {
  if (typeof text !== 'string') throw new Error('Expected JSON text');
  const root: unknown = JSON.parse(text);
  const freeze = (value: unknown): void => {
    if (typeof value === 'number' && !Number.isFinite(value)) throw new Error('Unsafe JSON number');
    if (typeof value !== 'object' || value === null) return;
    const array = Array.isArray(value);
    if (array) {
      for (const child of value) freeze(child);
    } else {
      if (Object.hasOwn(value, 'toJSON')) throw new Error('Unsafe JSON hook');
      for (const child of Object.values(value)) freeze(child);
    }
    Object.freeze(value);
  };
  freeze(root);
  if (typeof root === 'object' && root !== null) immutableGraphs.add(root);
  return root;
}

/** Reuse an own-data subtree of a proven graph without re-auditing its nodes. */
export function immutableJsonSubgraph(root: object, ...path: Array<string | number>): unknown {
  if (!immutableGraphs.has(root)) throw new Error('Unowned JSON root');
  let value: unknown = root;
  for (const key of path) {
    if (typeof value !== 'object' || value === null) throw new Error('Missing JSON subtree');
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (descriptor === undefined || !('value' in descriptor)) throw new Error('Missing JSON subtree');
    value = descriptor.value;
  }
  if (typeof value === 'object' && value !== null) immutableGraphs.add(value);
  return value;
}

/**
 * Copy unowned input without reading accessors. Already owned children can be
 * reused: their complete graphs are immutable, not just their root objects.
 */
export function immutableJsonCopy<T>(input: T): T {
  const copied = new Map<object, unknown>();
  const copy = (value: unknown): unknown => {
    if (value === null || value === undefined || typeof value === 'string' || typeof value === 'boolean') return value;
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    if (typeof value !== 'object' || value === null) throw new Error('Unsafe JSON value');
    if (immutableGraphs.has(value)) return value;
    if (copied.has(value)) {
      const previous = copied.get(value);
      if (previous === undefined) throw new Error('Cyclic JSON data');
      return previous;
    }
    const array = Array.isArray(value);
    const prototype: unknown = Object.getPrototypeOf(value);
    if (prototype !== (array ? Array.prototype : Object.prototype) && !(prototype === null && !array)) throw new Error('Unsafe JSON prototype');
    if (Object.getOwnPropertySymbols(value).length !== 0) throw new Error('Symbol in JSON data');
    const keys = Object.getOwnPropertyNames(value);
    if (array && keys.length !== value.length + 1) throw new Error('Sparse or extended JSON array');
    const target: Record<string, unknown> = array ? [] as unknown as Record<string, unknown> : {};
    copied.set(value, undefined);
    const length = array ? value.length : keys.length;
    for (let index = 0; index < length; index++) {
      const key = array ? String(index) : keys[index]!;
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (descriptor === undefined || !descriptor.enumerable || !('value' in descriptor) || key === 'toJSON' ||
          (array && descriptor.value === undefined)) throw new Error('Unsafe JSON descriptor');
      const child = copy(descriptor.value);
      if (Object.hasOwn(Object.prototype, key)) Object.defineProperty(target, key, { value: child, enumerable: true });
      else target[key] = child;
    }
    Object.freeze(target);
    immutableGraphs.add(target);
    copied.set(value, target);
    return target;
  };
  return copy(input) as T;
}

/**
 * The rest array is allocated here, so it cannot contain accessors, holes or
 * expandos. Only primitives and previously audited immutable children qualify.
 * An unowned child takes the descriptor-audited copy path instead.
 */
export function immutableJsonArray<T>(...values: T[]): T[] {
  if (!values.every(isSafeChild)) return immutableJsonCopy(values);
  Object.freeze(values);
  immutableGraphs.add(values);
  return values;
}

function isSafeChild(value: unknown): boolean {
  return value === null || typeof value === 'string' || typeof value === 'boolean' ||
    (typeof value === 'number' && Number.isFinite(value)) ||
    (typeof value === 'object' && value !== null && immutableGraphs.has(value));
}

// Fixed-shape entries stay private until the completed frozen array is
// published. Register the array once rather than every temporary entry.
const attributionLists = new WeakSet<object>();
export function isImmutableAttributionList(value: object): boolean {
  return attributionLists.has(value);
}

export function createImmutableAttributionList() {
  const entries: AttributedAdvisory[] = [];
  return {
    append(advisory: Advisory, flaggedPackage: string, flaggedVersion: string | null,
      path: string[], patchedVersion: PatchedVersionResult): void {
      const entry = { advisory, flaggedPackage, flaggedVersion, path, patchedVersion };
      if (isSafeChild(advisory) && typeof flaggedPackage === 'string' &&
          (flaggedVersion === null || typeof flaggedVersion === 'string') &&
          isSafeChild(path) && isSafeChild(patchedVersion)) {
        entries.push(Object.freeze(entry));
      } else {
        entries.push(immutableJsonCopy(entry));
      }
    },
    finish(): AttributedAdvisory[] {
      Object.freeze(entries);
      immutableGraphs.add(entries);
      attributionLists.add(entries);
      return entries;
    },
  };
}

const unknownPatch = Object.freeze({ status: 'unknown' as const });
const noPatch = Object.freeze({ status: 'none' as const });
immutableGraphs.add(unknownPatch);
immutableGraphs.add(noPatch);
const knownPatches = new Map<string, { status: 'known'; version: string }>();

export function immutablePatchedVersion(status: 'known', version: string): { status: 'known'; version: string };
export function immutablePatchedVersion(status: 'none' | 'unknown'): { status: 'none' | 'unknown' };
export function immutablePatchedVersion(status: 'known' | 'none' | 'unknown', version?: string):
  { status: 'known'; version: string } | { status: 'none' | 'unknown' } {
  if (status === 'unknown') return unknownPatch;
  if (status === 'none') return noPatch;
  if (status !== 'known' || typeof version !== 'string') throw new Error('Unsafe patched version');
  const cached = knownPatches.get(version);
  if (cached !== undefined) return cached;
  const result = { status: 'known' as const, version };
  Object.freeze(result);
  immutableGraphs.add(result);
  // Bound interning even for scans containing many distinct fix versions.
  if (knownPatches.size >= 256) knownPatches.clear();
  knownPatches.set(version, result);
  return result;
}
