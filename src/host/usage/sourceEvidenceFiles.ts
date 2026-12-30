/** Host-only input identities (including resolution misses) for the last and in-flight scans. */
import * as path from 'node:path';
import { isFsError } from '../expectedFsError.js';
import { canonicalPath, canonicalPathSync } from '../pathIdentity.js';
import type { HostPlatform } from '../platform/hostPlatform.js';
import { sourceEvidenceDelivery } from './sourceEvidenceDelivery.js';
import { fileWatchMatcher } from '../platform/fileWatchFilter.js';
import { USAGE_FILE_WATCH_FILTER, USAGE_FILE_WATCH_GLOB } from './workspaceFiles.js';

type ScanKind = 'usage' | 'compatibility';
interface EvidenceFiles { last: Set<string>; current?: Set<string> }
interface EvidenceRoot {
  base: string;
  canonical: string;
  matcher: ReturnType<typeof fileWatchMatcher>;
  classifications: Set<symbol>;
  scans: Map<ScanKind, EvidenceFiles>;
  listeners: Set<(paths: readonly string[], replace: boolean) => void>;
}
const projects = new WeakMap<HostPlatform, Map<string, EvidenceRoot>>();

function evidenceRootPath(file: string): string {
  try { return canonicalPathSync(file); }
  catch (cause) {
    if (!isFsError(cause)) throw cause;
    return path.resolve(file);
  }
}

function evidenceRoot(platform: HostPlatform, projectRoot: string): EvidenceRoot {
  let roots = projects.get(platform);
  if (roots === undefined) projects.set(platform, roots = new Map());
  const lexical = path.resolve(projectRoot);
  const existing = roots.get(lexical);
  if (existing !== undefined) return existing;
  // Canonicalize only on registration, never on the file-event hot path.
  const canonical = evidenceRootPath(projectRoot);
  const root = roots.get(canonical) ?? { base: lexical, canonical, matcher: fileWatchMatcher(projectRoot, USAGE_FILE_WATCH_FILTER), classifications: new Set<symbol>(), scans: new Map(), listeners: new Set() };
  roots.set(lexical, root);
  roots.set(canonical, root);
  return root;
}

function watchedPaths(root: EvidenceRoot): string[] {
  return [...new Set([...root.scans.values()].flatMap(evidence => [...evidence.last, ...evidence.current ?? []]))];
}

/** Keep old evidence watched until its replacement finishes; stale scans cannot replace newer ones. */
export function trackSourceEvidenceFiles(platform: HostPlatform, projectRoot: string, kind: ScanKind): {
  discover(files: readonly string[]): void;
  record(file: string): Promise<void>;
  finish(publish?: boolean): void;
} {
  const root = evidenceRoot(platform, projectRoot);
  let evidence = root.scans.get(kind);
  if (evidence === undefined) root.scans.set(kind, evidence = { last: new Set() });
  const current = new Set<string>();
  evidence.current = current;
  const discover = (files: readonly string[]): void => {
    if (evidence.current !== current) return;
    const added = files.map(file => path.resolve(file)).filter(file => !current.has(file));
    for (const file of added) current.add(file);
    root.matcher.updatePaths(added, false);
    if (added.length > 0) for (const listener of root.listeners) listener(added, false);
  };
  return {
    discover,
    record: async file => {
      if (evidence.current !== current) return;
      discover([file]);
      const added: string[] = [];
      // Record canonical targets and lexical links/misses, so delete/retarget
      // events need only an in-memory lookup, even inside node_modules.
      // Await registration before reading its evidence. Resolve afresh on each
      // call so a deleted file or retargeted symlink never reuses an old identity.
      let canonical: string;
      try { canonical = await canonicalPath(file); }
      catch (cause) {
        if (!isFsError(cause)) throw cause;
        canonical = path.resolve(file);
      }
      // A replacement may finish while realpath is pending. Its published
      // membership must not be extended by this superseded registration.
      if (evidence.current !== current) return;
      const identities = new Set([canonical, path.resolve(file)]);
      for (const identity of [...identities]) {
        const relative = path.relative(root.canonical, identity);
        if (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)) {
          identities.add(path.resolve(root.base, relative));
        }
      }
      for (const identity of identities) {
        // Keep directories even if their names match a source glob. Callers also
        // record missing directories; conservatively retain subtree membership
        // for every evidence path rather than probing the filesystem on events.
        if (current.has(identity)) continue;
        current.add(identity);
        added.push(identity);
      }
      root.matcher.updatePaths(added, false);
      if (added.length > 0) for (const listener of root.listeners) listener(added, false);
    },
    finish: (publish = true) => {
      if (evidence.current !== current) return;
      if (publish) evidence.last = current;
      delete evidence.current;
      const paths = watchedPaths(root);
      root.matcher.updatePaths(paths, true);
      for (const listener of root.listeners) listener(paths, true);
    },
  };
}

/** Synchronous, filesystem-free rejection before revoking removal authority. */
export function shouldInvalidateSourceEvidence(platform: HostPlatform, projectRoot: string, file: string): boolean {
  const root = projects.get(platform)?.get(path.resolve(projectRoot));
  return (root?.matcher ?? fileWatchMatcher(projectRoot, USAGE_FILE_WATCH_FILTER)).matches(file);
}

/** Pending structural classification cannot authorize unused-package removal. */
export function sourceEvidencePending(platform: HostPlatform, projectRoot: string): boolean {
  return (projects.get(platform)?.get(path.resolve(projectRoot))?.classifications.size ?? 0) > 0;
}

/** Mirror evidence membership additions/pruning to the IDE filter before RPC delivery. */
export function watchSourceEvidenceFiles(platform: HostPlatform, projectRoot: string, listener: (file: string) => void,
  inspect?: Parameters<typeof sourceEvidenceDelivery>[2]): { dispose(): void; whenSettled(): Promise<void> } {
  const root = evidenceRoot(platform, projectRoot);
  const classifications = new Set<symbol>();
  const delivery = sourceEvidenceDelivery(root.matcher, listener, inspect, () => {
    const owner = Symbol();
    classifications.add(owner);
    root.classifications.add(owner);
    return () => { classifications.delete(owner); root.classifications.delete(owner); };
  });
  const watcher = platform.watchFiles(projectRoot, USAGE_FILE_WATCH_GLOB, delivery.accept,
    { ...USAGE_FILE_WATCH_FILTER, paths: watchedPaths(root) });
  let disposed = false;
  let pending = new Set<string>();
  let replacePending = false;
  let scheduled = false;
  const update = (paths: readonly string[], replace: boolean): void => {
    if (replace) { pending = new Set(); replacePending = true; }
    for (const file of paths) pending.add(file);
    if (scheduled) return;
    scheduled = true;
    queueMicrotask(() => {
      scheduled = false;
      if (disposed) return;
      watcher.updatePaths?.([...pending], replacePending);
      pending.clear();
      replacePending = false;
    });
  };
  root.listeners.add(update);
  return { whenSettled: () => delivery.whenSettled(), dispose() { disposed = true; delivery.dispose(); for (const owner of classifications) root.classifications.delete(owner); root.listeners.delete(update); watcher.dispose(); } };
}
