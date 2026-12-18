/**
 * Whether a workspace's package patterns (npm `workspaces`, pnpm
 * `packages`) include one directory.
 *
 * Deliberately a strict subset: plain relative directory paths spelled
 * without `.` segments or a trailing slash, `*` as a whole last segment, and
 * `**` as whole segments. npm and pnpm each layer their own rules for
 * negation, braces, classes and extended globs on top of different glob
 * libraries, and a near miss here would pick a lockfile the
 * package manager does not write. Any other syntax is reported as
 * unsupported, and the caller refuses changes naming the pattern.
 */

export type PatternMatch =
  | { result: 'included' | 'excluded' }
  | { result: 'unsupported'; pattern: string };

type Segment = { kind: 'name'; name: string } | { kind: 'star' } | { kind: 'globstar' };
type DirectoryMatch = 'included' | 'ancestor' | 'excluded';

/** Characters any glob library could read as syntax. A name containing one is not a plain path. */
const GLOB_SYNTAX = /[*?[\]{}()!+@\\,]/;

/**
 * The parsed segments, or null when the pattern is outside the supported
 * subset. Nothing is normalized: npm's mapper reads ` packages/* `,
 * `./packages/a` and `packages/a/` differently from the plain spelling, so
 * those spellings are refused rather than tidied into one that matches.
 */
function parse(pattern: string): Segment[] | null {
  if (pattern === '' || pattern !== pattern.trim() || pattern.startsWith('/') || pattern.endsWith('/')) return null;
  const parts = pattern.split('/');
  const segments: Segment[] = [];
  for (const [index, part] of parts.entries()) {
    if (part === '**') segments.push({ kind: 'globstar' });
    else if (part === '*' && index === parts.length - 1) segments.push({ kind: 'star' });
    else if (part === '' || part === '.' || part === '..' || GLOB_SYNTAX.test(part)) return null;
    else segments.push({ kind: 'name', name: part });
  }
  return segments;
}

/** A wildcard never matches a name that starts with a dot, as in npm's and pnpm's globs. */
const wildcardMatches = (name: string): boolean => !name.startsWith('.');

function matchDirectory(segments: readonly Segment[], names: readonly string[]): DirectoryMatch {
  // Each cell records whether the pattern so far matches that prefix of the path.
  let prefixes = [true, ...names.map(() => false)];
  let ancestor = false;
  for (const segment of segments) {
    ancestor ||= prefixes[names.length]!;
    const next = [segment.kind === 'globstar' && prefixes[0]!];
    for (const [index, name] of names.entries()) {
      if (segment.kind === 'globstar') {
        next.push(prefixes[index + 1]! || (next[index]! && wildcardMatches(name)));
      } else {
        next.push(prefixes[index]! && (segment.kind === 'star' ? wildcardMatches(name) : name === segment.name));
      }
    }
    prefixes = next;
  }
  return prefixes[names.length] ? 'included' : ancestor ? 'ancestor' : 'excluded';
}

function relativeNames(relativeDir: string): string[] {
  return relativeDir === '' || relativeDir === '.' ? [] : relativeDir.split('/');
}

/**
 * `relativeDir` is the project directory relative to the workspace root,
 * POSIX-separated, `.` for the root itself. The first unsupported pattern
 * is returned, even when another pattern already includes the directory.
 */
export function matchWorkspacePatterns(patterns: readonly string[], relativeDir: string): PatternMatch {
  const names = relativeNames(relativeDir);
  const parsed: Segment[][] = [];
  for (const pattern of patterns) {
    const segments = parse(pattern);
    if (segments === null) return { result: 'unsupported', pattern };
    parsed.push(segments);
  }
  return { result: parsed.some((segments) => matchDirectory(segments, names) === 'included') ? 'included' : 'excluded' };
}

/** Returns a matcher for install discovery, or undefined when the walk cannot prune. */
export function workspaceDirectoryMatcher(patterns: readonly string[]): ((relativeDir: string) => DirectoryMatch) | undefined {
  const parsed = patterns.map(pattern => parse(pattern.replace(/^\.\//, '').replace(/\/$/, '').toLowerCase()));
  if (!parsed.every(segments => segments !== null)) return undefined;
  return relativeDir => {
    const names = relativeNames(relativeDir.toLowerCase());
    let result: DirectoryMatch = 'excluded';
    for (const segments of parsed) {
      const match = matchDirectory(segments, names);
      if (match === 'included') return match;
      if (match === 'ancestor') result = match;
    }
    return result;
  };
}
