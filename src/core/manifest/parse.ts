/**
 * package.json parsing and dependency-specifier classification.
 *
 * The classification here decides which packages ever reach the registry. A
 * specifier like `file:../local` or `git+ssh://…` has no registry entry, so
 * fetching it would produce a guaranteed 404 that reads as an error to the user
 * when it is really a normal, healthy dependency. Spec: those are tagged, not
 * errored, and they never enter the fetch pool.
 *
 * Prototype-pollution note: parsed JSON is only ever read with Object.hasOwn and
 * copied key-by-key into fresh objects. Nothing here deep-merges parsed input.
 */

import type { PackageManagerKind, UnresolvableReason } from '../types.js';
import { parseProjectJson } from '../projectJson.js';

export interface PackageManagerDeclaration {
  name: PackageManagerKind;
  /** The unmodified version portion after `npm@`/`pnpm@`, or null when absent. */
  version: string | null;
}

export interface DeclaredDependency {
  name: string;
  /** The raw specifier as written in package.json, e.g. "^18.2.0" or "file:../x". */
  range: string;
  dev: boolean;
  optional: boolean;
  /** Set when the specifier can never resolve against a registry. */
  unresolvable?: UnresolvableReason;
  /** For `npm:` aliases, the real package name the alias points at. */
  aliasTarget?: string;
  /** Set for pnpm `catalog:` specifiers: the version lives in pnpm-workspace.yaml, so the specifier is never rewritten. */
  catalog?: true;
}

export interface Manifest {
  name: string | null;
  version: string | null;
  /** Declared workspace globs, when this manifest is an npm-workspaces root. */
  workspaces: string[];
  /** A recognized package.json `packageManager` declaration. */
  packageManager: PackageManagerDeclaration | null;
  /** A `packageManager` value naming anything other than npm or pnpm: `unknown` for an unrecognized value. */
  otherPackageManager: OtherPackageManager | null;
  dependencies: DeclaredDependency[];
}

/** Package managers Packageawy reads but never runs. */
export type OtherPackageManager = 'yarn' | 'bun' | 'unknown';

function readOtherPackageManager(value: unknown): OtherPackageManager | null {
  if (typeof value !== 'string' || value.trim() === '') return null;
  if (readPackageManager(value) !== null) return null;
  const match = /^(yarn|bun)(?:@.*)?$/.exec(value.trim());
  if (match?.[1] === 'yarn' || match?.[1] === 'bun') return match[1];
  return 'unknown';
}

function readPackageManager(value: unknown): PackageManagerDeclaration | null {
  if (typeof value !== 'string') return null;
  const match = /^(npm|pnpm)(?:@(.+))?$/.exec(value.trim());
  if (match === null) return null;
  const name = match[1];
  if (name !== 'npm' && name !== 'pnpm') return null;
  return { name, version: match[2] ?? null };
}

export const CATALOG_SPECIFIER_MESSAGE = 'Version comes from the pnpm catalog in pnpm-workspace.yaml.';

/** pnpm catalog protocol: `catalog:` (default catalog) or `catalog:name`. */
export function isCatalogSpecifier(spec: string): boolean {
  return spec.trim().startsWith('catalog:');
}

/** Leading forms npm always reads as a local path: ".x", "./x", "../x", "~/x", "/x", "\\x", "C:". */
const LOCAL_PATH = /^(?:\.|~[\\/]|[\\/]|[a-zA-Z]:(?:[\\/]|$))/;
const LOCAL_TARBALL = /\.(?:tgz|tar\.gz|tar)$/i;
/** SCP-style git remote, e.g. "git@github.com:user/repo.git". */
const SCP_GIT = /^[^\s@/:]+@[^\s/:]+:/;

/** Shorthand GitHub form, e.g. "user/repo" or "user/repo#semver:^1.0.0". */
const GITHUB_SHORTHAND = /^[\w.-]+\/[\w.-]+(?:#.*)?$/;

const GIT_PREFIXES = [
  'git:',
  'git+ssh:',
  'git+https:',
  'git+http:',
  'git+file:',
  'github:',
  'gitlab:',
  'bitbucket:',
];

/**
 * Classify a dependency specifier.
 *
 * Returns undefined for ordinary registry ranges (`^1.0.0`, `~2`, `*`, `latest`,
 * `1.x`, or ""), which are the only ones that get a registry lookup.
 */
export function classifySpecifier(spec: string): {
  unresolvable?: UnresolvableReason;
  aliasTarget?: string;
  catalog?: true;
} {
  const value = spec.trim();

  // A catalog dependency still resolves from the registry through the
  // lockfile, so it keeps its versions and advisories. Only edits to its
  // specifier are off limits.
  if (isCatalogSpecifier(value)) return { catalog: true };

  if (value.startsWith('file:')) return { unresolvable: 'file' };
  if (value.startsWith('link:')) return { unresolvable: 'workspace-link' };
  if (value.startsWith('workspace:')) return { unresolvable: 'workspace-link' };

  for (const prefix of GIT_PREFIXES) {
    if (value.startsWith(prefix)) return { unresolvable: 'git' };
  }

  if (value.startsWith('npm:')) {
    // "npm:real-package@^1.0.0": the alias target is a real registry package,
    // so we keep its name for the caller. Scoped targets keep their leading @.
    const rest = value.slice('npm:'.length);
    const at = rest.lastIndexOf('@');
    const target = at > 0 ? rest.slice(0, at) : rest;
    return target === ''
      ? { unresolvable: 'alias' }
      : { unresolvable: 'alias', aliasTarget: target };
  }

  // Any other URL. git+ and ssh protocols are git sources, http(s) points
  // at a tarball. The scheme is matched case-insensitively, as npm does.
  const scheme = /^([a-z][a-z0-9+.-]*):\/\//i.exec(value)?.[1]?.toLowerCase();
  if (scheme !== undefined) {
    if (scheme === 'http' || scheme === 'https') return { unresolvable: 'tarball' };
    if (scheme === 'ssh' || scheme === 'git' || scheme.startsWith('git+')) return { unresolvable: 'git' };
    return { unresolvable: 'tarball' };
  }

  // npm reads these as local directories or tarballs even without file:.
  if (LOCAL_PATH.test(value)) return { unresolvable: 'file' };

  if (SCP_GIT.test(value)) return { unresolvable: 'git' };

  // Bare "user/repo" (optionally "#ref", even when it ends in .tgz) is
  // GitHub shorthand. Scoped names (@scope/name) are not specifiers.
  if (!value.startsWith('@') && GITHUB_SHORTHAND.test(value)) {
    return { unresolvable: 'git' };
  }

  // "pkg.tgz", "pkg.tar.gz", "pkg.tar": a local tarball.
  if (LOCAL_TARBALL.test(value)) return { unresolvable: 'file' };

  // Any other value with a path separator ("vendor/local/subdir") is a
  // directory to npm; registry ranges and tags never contain one.
  if (!value.startsWith('@') && /[\\/]/.test(value)) return { unresolvable: 'file' };

  return {};
}

function readDepBlock(
  source: unknown,
  dev: boolean,
  optional: boolean,
  into: Map<string, DeclaredDependency>
): void {
  if (typeof source !== 'object' || source === null) return;

  for (const key of Object.keys(source)) {
    // Never let __proto__/constructor keys from parsed JSON become entries.
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
    if (!Object.hasOwn(source, key)) continue;

    const raw = (source as Record<string, unknown>)[key];
    const range = typeof raw === 'string' ? raw : '';
    const { unresolvable, aliasTarget, catalog } = classifySpecifier(range);

    const entry: DeclaredDependency = { name: key, range, dev, optional };
    if (unresolvable !== undefined) entry.unresolvable = unresolvable;
    if (aliasTarget !== undefined) entry.aliasTarget = aliasTarget;
    if (catalog !== undefined) entry.catalog = catalog;

    // dependencies wins over devDependencies when a name appears in both,
    // matching npm's precedence.
    const existing = into.get(key);
    if (existing === undefined || (existing.dev && !dev)) {
      into.set(key, entry);
    }
  }
}

function readWorkspaces(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value.filter((v): v is string => typeof v === 'string');
  }
  // The object form: { "packages": ["packages/*"], "nohoist": [...] }
  if (typeof value === 'object' && value !== null && Object.hasOwn(value, 'packages')) {
    const packages = (value as Record<string, unknown>)['packages'];
    if (Array.isArray(packages)) {
      return packages.filter((v): v is string => typeof v === 'string');
    }
  }
  return [];
}

/**
 * Parse raw package.json text.
 *
 * Throws only on invalid JSON. A structurally odd but parseable manifest yields
 * an empty dependency list rather than an exception: one malformed manifest in
 * a monorepo must not take down the scan.
 */
export function parseManifest(contents: string): Manifest {
  const json = parseProjectJson(contents, 'manifest');
  if (typeof json !== 'object' || json === null) {
    return {
      name: null,
      version: null,
      workspaces: [],
      packageManager: null,
      otherPackageManager: null,
      dependencies: [],
    };
  }

  const obj = json as Record<string, unknown>;
  const deps = new Map<string, DeclaredDependency>();

  // Read dev first so the prod pass can override it.
  readDepBlock(obj['devDependencies'], true, false, deps);
  readDepBlock(obj['optionalDependencies'], false, true, deps);
  readDepBlock(obj['dependencies'], false, false, deps);

  return {
    name: typeof obj['name'] === 'string' ? obj['name'] : null,
    version: typeof obj['version'] === 'string' ? obj['version'] : null,
    workspaces: readWorkspaces(obj['workspaces']),
    packageManager: readPackageManager(obj['packageManager']),
    otherPackageManager: readOtherPackageManager(obj['packageManager']),
    dependencies: [...deps.values()],
  };
}
