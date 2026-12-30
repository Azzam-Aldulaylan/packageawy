import { lstat, readlink } from 'node:fs/promises';
import path from 'node:path';

import { canonicalPath, isMissingPathError, nativeRealpath } from './pathIdentity.js';
import { exactWatchCaseSensitivities, exactWatchSpellingKey, type FileSystemCasePolicy, type FileSystemCaseSensitivity } from './platform/exactFileWatchIdentity.js';
import type { ProjectInputDependency } from './projectInputDependencies.js';

/** Literal paths only. Hosts must use the fixed shallow pattern without interpolating names. */
export interface ExactFileWatchRequest {
  parent: string;
  pattern: '*';
  recursive: false;
  caseSensitivity: FileSystemCaseSensitivity;
  /** Root and entry naming policies through the shallow child, preserved for host matching. */
  caseSensitivityBySegment?: readonly FileSystemCaseSensitivity[];
  files: readonly string[];
  structuralPaths: readonly string[];
}

export interface ExactFileWatchPlan {
  requests: readonly ExactFileWatchRequest[];
  identities: readonly { path: string; kind: 'lexical' | 'target' | 'symlink' }[];
  /** Recorder provenance for content events. Naming rules belong to each identity's volume. */
  inputIdentities?: readonly { input: Pick<ProjectInputDependency, 'path'> & Partial<Pick<ProjectInputDependency, 'reason'>>;
    paths: readonly { path: string; caseSensitivityBySegment: readonly FileSystemCaseSensitivity[] }[] }[];
  complete: boolean;
  incomplete: readonly { path: string; reason: 'root' | 'node_modules' | 'unreadable' | 'symlink-cycle' }[];
}

export interface ExactWatchScope {
  folderPath: string;
  homeDir: string;
  /** Resolved before planning. Policies can differ for different volumes. */
  casePolicy: FileSystemCasePolicy;
}

/** Async filesystem seam also permits Windows planning tests on a POSIX host. */
export interface ExactWatchFileSystem {
  path: path.PlatformPath;
  lstat(file: string): Promise<{ isDirectory(): boolean; isSymbolicLink(): boolean }>;
  readlink(file: string): Promise<string>;
  realpath(file: string): Promise<string>;
}

const HOST: ExactWatchFileSystem = { path, lstat, readlink, realpath: nativeRealpath };
type Input = Pick<ProjectInputDependency, 'path'> & Partial<Pick<ProjectInputDependency, 'kind' | 'reason' | 'operation'>>;

/** Missing suffixes protect the next segment at the nearest existing parent. No live registration. */
export async function planExactFileWatches(
  inputs: readonly Input[], scope: ExactWatchScope, system: ExactWatchFileSystem = HOST
): Promise<ExactFileWatchPlan> {
  const p = system.path;
  const key = (file: string) => exactWatchSpellingKey(file, p, scope.casePolicy);
  const inside = (parent: string, file: string) => {
    const base = key(parent);
    const target = key(file);
    return target === base || target.startsWith(base.endsWith(p.sep) ? base : base + p.sep);
  };
  const requests = new Map<string, { parent: string; files: Map<string, string>; structuralPaths: Map<string, string> }>();
  const identities = new Map<string, { path: string; kind: 'lexical' | 'target' | 'symlink' }>();
  const incomplete = new Map<string, { path: string; reason: ExactFileWatchPlan['incomplete'][number]['reason'] }>();
  const visited = new Set<string>();
  const stats = new Map<string, ReturnType<ExactWatchFileSystem['lstat']>>();
  const links = new Map<string, Promise<string>>();
  const identify = (file: string, kind: 'lexical' | 'target' | 'symlink') => {
    const identity = `${kind}:${key(file)}`;
    if (!identities.has(identity)) identities.set(identity, { path: file, kind });
  };
  const limit = (file: string, reason: ExactFileWatchPlan['incomplete'][number]['reason']) =>
    incomplete.set(`${reason}:${key(file)}`, { path: file, reason });
  const inspect = (file: string) => {
    let result = stats.get(key(file));
    if (result === undefined) {
      result = system.lstat(file);
      stats.set(key(file), result);
    }
    return result;
  };
  const add = (parent: string, child: string, content: boolean, rootInput = false) => {
    // Only recorded immediate file inputs may use a local filesystem/drive root.
    // Share roots remain refused until native host cost and readiness are measured.
    if (key(parent) === key(p.parse(parent).root) && (!rootInput || parent.startsWith('\\\\'))) {
      limit(child, 'root');
      return;
    }
    let request = requests.get(key(parent));
    if (request === undefined) {
      request = { parent, files: new Map(), structuralPaths: new Map() };
      requests.set(key(parent), request);
    }
    request.structuralPaths.set(key(child), child);
    if (content) request.files.set(key(child), child);
  };
  const canonical = (file: string) => canonicalPath(file, { path: p, realpath: candidate => system.realpath(candidate) });
  const folder = p.resolve(scope.folderPath);
  const home = p.resolve(scope.homeDir);
  const physical = async (boundary: string) => {
    try { return await canonical(boundary); } catch { return boundary; }
  };
  const [physicalFolder, physicalHome] = await Promise.all([physical(folder), physical(home)]);
  const boundaries = [folder, physicalFolder, home, physicalHome];
  // Classify each visited entry's own normalized path, never the walk's destination.
  // Boundaries and their ancestors are lifecycle-owned, including missing frontiers.
  // Every other directory needs replacement protection, inside or outside the boundaries.
  const lifecycleOwned = (file: string) => boundaries.some(boundary => inside(p.resolve(file), boundary));
  const pending = inputs.map(input => ({
    file: p.resolve(input.path), kind: input.kind ?? 'file', chain: new Set<string>(), homeRoute: false,
    followFinalSymlink: input.operation !== 'lstat' && input.operation !== 'read-no-follow',
  }));
  const inputIdentities: { input: Input; paths: string[] }[] = [];
  for (const [index, { file, kind, followFinalSymlink }] of [...pending].entries()) {
    const provenance = { input: inputs[index]!, paths: [file] };
    inputIdentities.push(provenance);
    identify(file, 'lexical');
    try {
      const resolved = followFinalSymlink ? await canonical(file) : p.join(await canonical(p.dirname(file)), p.basename(file));
      provenance.paths.push(resolved);
      identify(resolved, 'target');
      if (key(resolved) !== key(file)) pending.push({ file: resolved, kind, chain: new Set(), homeRoute: false, followFinalSymlink });
    } catch (cause) {
      limit(file, (cause as NodeJS.ErrnoException)?.code === 'ELOOP' ? 'symlink-cycle' : 'unreadable');
    }
  }
  for (let index = 0; index < pending.length; index += 1) {
    const { file, kind, chain, homeRoute, followFinalSymlink } = pending[index]!;
    if (chain.has(key(file)) || chain.size >= 64) {
      limit(file, 'symlink-cycle');
      continue;
    }
    const visit = `${kind}:${homeRoute}:${followFinalSymlink}:${key(file)}`;
    if (visited.has(visit)) continue;
    visited.add(visit);
    // Traverse raw target segments: collapsing alias/../file before resolving alias is wrong.
    const root = p.parse(file).root;
    const segments = file.slice(root.length).split(p.sep === '\\' ? /[\\/]+/ : /\/+/).filter(Boolean);
    if (segments.length === 0) {
      limit(file, 'root');
      continue;
    }
    let parent = root;
    for (const [offset, segment] of segments.entries()) {
      if (segment === '.' || segment === '..') {
        if (segment === '..') parent = p.dirname(parent);
        continue;
      }
      const child = p.join(parent, segment);
      const last = offset === segments.length - 1;
      const protectedEntry = !lifecycleOwned(child);
      const nodeModules = (scope.casePolicy(parent) === 'insensitive' ? segment.toLowerCase() : segment) === 'node_modules';
      if (last) identify(child, 'target');
      if (protectedEntry) add(parent, child, last && kind === 'file', last && kind === 'file' && offset === 0 && !nodeModules);
      if (nodeModules) {
        limit(child, 'node_modules');
        break;
      }
      try {
        const stat = await inspect(child);
        if (stat.isSymbolicLink()) {
          identify(child, 'symlink');
          // Home links need retarget protection even along a lifecycle-owned path.
          const protectsHome = homeRoute || inside(child, home);
          if (protectedEntry || protectsHome) add(parent, child, true, last && kind === 'file' && offset === 0);
          if (last && !followFinalSymlink) break;
          let target = links.get(key(child));
          if (target === undefined) {
            target = system.readlink(child);
            links.set(key(child), target);
          }
          const destination = await target;
          const suffix = segments.slice(offset + 1);
          // Windows collapses dots when it builds the new path for a reparse. POSIX follows each link before interpreting dots.
          const resolved = p.sep === '\\' ? p.resolve(parent, destination, ...suffix) :
            [p.isAbsolute(destination) ? destination : parent + p.sep + destination, ...suffix].join(p.sep);
          identify(resolved, 'target');
          pending.push({ file: resolved, kind, chain: new Set([...chain, key(file)]), homeRoute: protectsHome, followFinalSymlink });
          break;
        }
        if (!last && !stat.isDirectory()) {
          break;
        }
      } catch (cause) {
        if (isMissingPathError(cause)) {
          identify(p.resolve(child, ...segments.slice(offset + 1)), 'target');
        } else limit(child, 'unreadable');
        break;
      }
      parent = child;
    }
  }
  return {
    requests: [...requests.values()].map(request => ({
      parent: request.parent, pattern: '*', recursive: false, caseSensitivity: scope.casePolicy(request.parent),
      caseSensitivityBySegment: [...exactWatchCaseSensitivities(request.parent, p, scope.casePolicy), scope.casePolicy(request.parent)],
      files: [...request.files.values()], structuralPaths: [...request.structuralPaths.values()],
    })),
    identities: [...identities.values()], complete: incomplete.size === 0, incomplete: [...incomplete.values()],
    inputIdentities: inputIdentities.map(input => ({ input: { path: input.input.path,
      ...(input.input.reason === undefined ? {} : { reason: input.input.reason }) },
      paths: [...new Set(input.paths)].map(file => ({ path: file,
        caseSensitivityBySegment: exactWatchCaseSensitivities(file, p, scope.casePolicy) })) })),
  };
}
