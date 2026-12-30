import * as path from 'node:path';
import type { ExactFileWatchRequest, FileWatchReadiness } from './fileWatchRegistration.js';
import type { CancellationToken } from './hostPlatform.js';

/** Portable globs plus evidence paths, including directory membership and resolution misses. */
export interface FileWatchFilter {
  include: readonly string[];
  excludeDirectories: readonly string[];
  /** May be directories or missing paths; ancestors and descendants matter too. */
  paths: readonly string[];
}

export interface FileWatcher {
  /** Registration completion only. Callers must reread and revalidate after readiness. */
  readonly ready: Promise<FileWatchReadiness>;
  dispose(): void;
  /** Replace identities on the same shallow parent and case policy. Await before rereading.
   * Failed updates never authorize publication. Cancellation settles obsolete transport waits
   * without releasing the installed parent. Disposal cancels pending updates.
   */
  updateExact?(request: ExactFileWatchRequest, token?: CancellationToken): Promise<FileWatchReadiness>;
  /** Incremental additions during scans; replacement when old evidence is retired. */
  updatePaths?(paths: readonly string[], replace: boolean): void;
}

/** The portable subset used here: *, ?, and whole-segment **. */
function compile(glob: string): RegExp {
  const segments = glob.split('/');
  return new RegExp('^' + segments.map((segment, index) => segment === '**'
    ? (index === segments.length - 1 ? '.*' : '(?:[^/]+/)*')
    : segment.split('').map(char => char === '*' ? '[^/]*' : char === '?' ? '[^/]'
      : char.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('') + (index < segments.length - 1 ? '/' : '')).join('') + '$');
}

export function fileWatchMatcher(base: string, filter: FileWatchFilter): {
  matches(file: string, structural?: boolean): boolean;
  updatePaths(paths: readonly string[], replace: boolean): void;
} {
  const patterns = filter.include.map(compile);
  let paths = new Set(filter.paths.map(file => path.resolve(file)));
  return {
    matches(file, structural = true) {
      const absolute = path.resolve(file);
      const relative = path.relative(base, absolute);
      if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) return false;
      // Evidence may describe a directory (even a missing one). Retain membership
      // changes and moves/deletes of its ancestors, using path segment boundaries.
      for (const evidence of paths) {
        if (absolute === evidence || absolute.startsWith(evidence + path.sep) || evidence.startsWith(absolute + path.sep)) return true;
      }
      if (relative === '') return patterns.length > 0;
      const segments = relative.split(path.sep);
      if (segments.slice(0, -1).some(dir => filter.excludeDirectories.includes(dir))) return false;
      if (patterns.some(pattern => pattern.test(segments.join('/')))) return true;
      // Structural paths may be moved/deleted directories, including dotted
      // names. Keep them for the host's evidence/type check. Ordinary content
      // events need an included pattern or a consumed evidence identity.
      return structural && patterns.length > 0 && !filter.excludeDirectories.includes(segments[segments.length - 1]!);
    },
    updatePaths(files, replace) {
      if (replace) paths = new Set();
      for (const file of files) paths.add(path.resolve(file));
    },
  };
}
