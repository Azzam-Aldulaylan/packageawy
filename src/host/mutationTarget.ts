import { isFsError } from './expectedFsError.js';
import { observeProjectInput, recordProjectInputs } from './projectInputDependencies.js';
/**
 * Decides, once, which directory and which lockfile a dependency change
 * writes, and refuses when that cannot be established safely.
 *
 * Every mutation consumer (the project lock, analysis, the transaction file
 * allowlist, removal, transitive fixes, Smart Cleanup restore, watchers and
 * the cache fingerprint) reads this one answer, so no consumer can invent a
 * lockfile next to package.json while the package manager writes another.
 *
 * Commands still run in the selected project directory. Only ownership (the
 * lock key, snapshot, restore and allowlist) moves to the workspace root.
 *
 * Filesystem reads only. Nothing here starts a process.
 */

import { constants } from 'node:fs';
import { lstat, open, readdir, readFile, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';

import { load as loadYaml, YAMLException } from 'js-yaml';

import { isRecord } from '../core/validation.js';
import { parseManifest } from '../core/manifest/parse.js';
import { matchWorkspacePatterns } from '../core/workspace/patterns.js';
import { PACKAGE_LOCK, PNPM_LOCK, SHRINKWRAP } from '../core/workspace/scan.js';
import { rethrowUnexpectedResolverError } from './npmResolver.js';
import { candidateNodePathsAsync, resolverListDirAsync } from './npmResolverAsync.js';
import { canonicalPath, isMissingPathError, nativeRealpath, relatePaths, segmentsBelow } from './pathIdentity.js';
import { WORKSPACE_ROOT_INSTRUCTION } from './partialResultsCopy.js';
import {
  findPnpmLockfileOverride,
  LOCKFILE_UNDETERMINED_REASON,
  type PnpmSettingsEnvironment,
} from './pnpmLockfileSettings.js';

export const OUTSIDE_FOLDER_REASON =
  'Dependency changes would write outside this opened folder. Open the workspace root to enable changes.';
export const INFERRED_OUTSIDE_PNPM_WORKSPACE_REASON =
  `This project belongs to a pnpm workspace outside the opened folder. ${WORKSPACE_ROOT_INSTRUCTION}`;
const OUTSIDE_FOLDER_IDENTITY = JSON.stringify(['refused', 'OUTSIDE_FOLDER', OUTSIDE_FOLDER_REASON]);
export const PATH_ESCAPES_REASON =
  'Dependency file paths use a symbolic link or leave this opened folder. Changes are unavailable.';

export type MutationRefusalCode =
  | 'OUTSIDE_FOLDER'
  | 'PATH_ESCAPES'
  | 'LOCKFILE_UNDETERMINED'
  | 'PNPMFILE'
  | 'PNPM_CONFIG_DEPENDENCIES';

export type MutationRefusal =
  | { code: 'OUTSIDE_FOLDER'; reason: string; workspacePackageManager: MutationTarget['packageManager'] }
  | { code: Exclude<MutationRefusalCode, 'OUTSIDE_FOLDER'>; reason: string };

export interface MutationTarget {
  /** The directory that owns the lockfile, spelled under the opened folder's path. */
  root: string;
  /** Exact lockfile path, whether or not the file exists yet. */
  lockfilePath: string;
  lockfileName: typeof PACKAGE_LOCK | typeof SHRINKWRAP | typeof PNPM_LOCK;
  lockfileExists: boolean;
  packageManager: 'npm' | 'pnpm';
  /** Root-relative POSIX path of the project, `.` at the root. */
  importerId: string;
  /** The root is an npm or pnpm workspace above the project directory. */
  workspaceMember: boolean;
}

type RefusedMutationTarget = { ok: false; refusal: MutationRefusal; identity: string; standalone?: true };

export type MutationTargetResolution = { ok: true; target: MutationTarget; identity: string } | RefusedMutationTarget;

export type MutationTargetEnvironment = PnpmSettingsEnvironment;

export interface ResolveMutationTargetInput {
  /** Absolute project directory (where package.json is). */
  projectDir: string;
  /** The workspace folder the project was discovered in. Never a union of folders. */
  folderPath: string;
  packageManager: 'npm' | 'pnpm';
  /** Check for an installed pnpm workspace above the opened folder. */
  inferOutsidePnpmWorkspace?: boolean;
  environment?: MutationTargetEnvironment;
  /** Recovery must fence unexpected resolution failures instead of reporting a safe skip. */
  throwOnUnexpectedError?: boolean;
}

async function nodePrefixes(platform: NodeJS.Platform, env: Readonly<Record<string, string | undefined>>, homeDir: string, strict: boolean): Promise<string[]> {
  const prefixes = new Set<string>();
  const candidates = await candidateNodePathsAsync({
    platform,
    pathEnv: env['PATH'],
    homeDir,
    fnmDirEnv: env['FNM_DIR'],
    listDir: candidate => resolverListDirAsync(candidate, strict),
  });
  for (const candidate of candidates) {
    try {
      const real = await realpath(candidate);
      prefixes.add(platform === 'win32' ? path.dirname(real) : path.dirname(path.dirname(real)));
    } catch (cause) {
      rethrowUnexpectedResolverError(cause, strict);
      // Not installed there.
    }
  }
  return [...prefixes];
}

/** The real host: process environment, home directory and every Node installation a task could pick. */
export async function defaultMutationTargetEnvironment(strict = false): Promise<MutationTargetEnvironment> {
  const env = { ...process.env };
  const homeDir = homedir();
  return { env, homeDir, platform: process.platform, nodePrefixes: await nodePrefixes(process.platform, env, homeDir, strict) };
}

function refused(code: Exclude<MutationRefusalCode, 'OUTSIDE_FOLDER'>, reason: string): RefusedMutationTarget {
  return { ok: false, refusal: { code, reason }, identity: JSON.stringify(['refused', code, reason]) };
}

function outsideFolder(workspacePackageManager: MutationTarget['packageManager'], reason = OUTSIDE_FOLDER_REASON): MutationTargetResolution {
  return {
    ok: false,
    refusal: { code: 'OUTSIDE_FOLDER', reason, workspacePackageManager },
    identity: OUTSIDE_FOLDER_IDENTITY,
  };
}

function undetermined(detail?: string): RefusedMutationTarget {
  return refused('LOCKFILE_UNDETERMINED', detail === undefined ? LOCKFILE_UNDETERMINED_REASON : `${LOCKFILE_UNDETERMINED_REASON} ${detail}`);
}

/**
 * Workspace patterns are matched with a strict subset of glob syntax, so
 * anything outside it is refused by name rather than guessed.
 */
function unsupportedPattern(pattern: string): RefusedMutationTarget {
  return undetermined(`Workspace pattern not supported: ${pattern}`);
}

type ReadResult = { status: 'absent' } | { status: 'read'; text: string } | { status: 'unreadable' };

async function readText(filePath: string, strict = false): Promise<ReadResult> {
  try {
    return { status: 'read', text: await observeProjectInput(filePath, 'membership', 'read', () => readFile(filePath, 'utf8')) };
  } catch (cause) {
    if (!(strict ? isMissingPathError(cause) : isFsError(cause))) throw cause;
    return isMissingPathError(cause) ? { status: 'absent' } : { status: 'unreadable' };
  }
}

async function probeFile(
  filePath: string, strict: boolean, reason: 'membership' | 'lockfile', operation: 'probe' | 'lstat' = 'probe'
): Promise<Awaited<ReturnType<typeof lstat>> | 'unreadable' | null> {
  try {
    return await observeProjectInput(filePath, reason, operation, () => lstat(filePath));
  } catch (cause) {
    if (!(strict ? isMissingPathError(cause) : isFsError(cause))) throw cause;
    return isMissingPathError(cause) ? null : 'unreadable';
  }
}

/** True when the folder itself or any directory from it down to `dir` is a symbolic link. */
async function hasSymlinkFrom(folder: string, segments: readonly string[]): Promise<boolean> {
  let current = folder;
  for (const segment of ['', ...segments]) {
    if (segment !== '') current = path.join(current, segment);
    const stat = await observeProjectInput(current, 'structure', 'probe', () => lstat(current));
    if (stat.isSymbolicLink()) return true;
  }
  return false;
}

function posixRelative(from: string, to: string): string {
  const relative = path.relative(from, to).split(path.sep).join('/');
  return relative === '' ? '.' : relative;
}

type Membership = { root: string; workspaceManifest: Record<string, unknown> | null } | { refusal: RefusedMutationTarget };

/**
 * npm: the nearest ancestor whose package.json `workspaces` includes the
 * project, as npm 8.5 and later find it from a member directory. An
 * ancestor that does not include the project never captures it.
 */
async function npmMembership(project: string, strict: boolean): Promise<Membership> {
  for (let dir = path.dirname(project); ; dir = path.dirname(dir)) {
    const source = await readText(path.join(dir, 'package.json'), strict);
    if (source.status === 'unreadable') return { refusal: undetermined() };
    if (source.status === 'read') {
      let manifest: unknown;
      try {
        manifest = JSON.parse(source.text);
      } catch (cause) {
        if (!(cause instanceof SyntaxError)) throw cause;
        // npm cannot use a broken manifest either, but one that names
        // workspaces might have been meant to own this project.
        if (source.text.includes('"workspaces"')) return { refusal: undetermined() };
        manifest = undefined;
      }
      const workspaces = isRecord(manifest) ? manifest['workspaces'] : undefined;
      if (workspaces !== undefined) {
        const patterns = Array.isArray(workspaces)
          ? workspaces
          : isRecord(workspaces) && Array.isArray(workspaces['packages']) ? workspaces['packages'] : null;
        if (patterns === null || !patterns.every((entry): entry is string => typeof entry === 'string')) {
          return { refusal: undetermined() };
        }
        const match = matchWorkspacePatterns(patterns, posixRelative(dir, project));
        if (match.result === 'unsupported') return { refusal: unsupportedPattern(match.pattern) };
        if (match.result === 'included') return { root: dir, workspaceManifest: null };
      }
    }
    if (path.dirname(dir) === dir) return { root: project, workspaceManifest: null };
  }
}

function parseWorkspaceManifest(text: string): Record<string, unknown> | null {
  try {
    const document: unknown = loadYaml(text) ?? {};
    return isRecord(document) ? document : null;
  } catch (cause) {
    if (!(cause instanceof YAMLException)) throw cause;
    return null;
  }
}

/** For pnpm, the nearest workspace file owns resolution even when membership is uncertain. */
async function pnpmMembership(project: string, strict: boolean): Promise<Membership> {
  for (let dir = project; ; dir = path.dirname(dir)) {
    if (await probeFile(path.join(dir, 'pnpm-workspace.yml'), strict, 'membership') !== null) return { refusal: undetermined() };
    const source = await readText(path.join(dir, 'pnpm-workspace.yaml'), strict);
    if (source.status === 'unreadable') return { refusal: undetermined() };
    if (source.status === 'read') {
      const document = parseWorkspaceManifest(source.text);
      if (document === null) return { refusal: undetermined() };
      if (dir !== project) {
        const packages = document['packages'];
        if (!Array.isArray(packages) || !packages.every((entry): entry is string => typeof entry === 'string')) {
          return { refusal: undetermined() };
        }
        const match = matchWorkspacePatterns(packages, posixRelative(dir, project));
        if (match.result === 'unsupported') return { refusal: unsupportedPattern(match.pattern) };
        if (match.result !== 'included') return { refusal: undetermined() };
      }
      return { root: dir, workspaceManifest: document };
    }
    if (path.dirname(dir) === dir) return { root: project, workspaceManifest: null };
  }
}

const PNPM_WORKSPACE = 'pnpm-workspace.yaml';
const MISNAMED_PNPM_WORKSPACES = [
  'pnpm-workspace.yml', 'pnpm-workspaces.yaml', 'pnpm-workspaces.yml',
  '.pnpm-workspace.yaml', '.pnpm-workspace.yml', '.pnpm-workspaces.yaml', '.pnpm-workspaces.yml',
];

function isCatalog(value: unknown): boolean {
  return isRecord(value) && Object.values(value).every(specifier => typeof specifier === 'string');
}

async function allowsPnpmAtRoot(root: string): Promise<boolean> {
  const source = await readText(path.join(root, 'package.json'));
  if (source.status !== 'read') return source.status === 'absent';
  try {
    const manifest = parseManifest(source.text);
    return manifest.otherPackageManager === null && manifest.packageManager?.name !== 'npm';
  } catch (cause) {
    if (!(cause instanceof SyntaxError)) throw cause;
    return false;
  }
}

async function readInferredWorkspace(filePath: string): Promise<string | null> {
  try {
    // Windows relies on the preceding lstat because O_NOFOLLOW is unavailable.
    const handle = await open(filePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    try {
      if (!(await handle.stat()).isFile()) return null;
      return await observeProjectInput(filePath, 'membership', 'read-no-follow', () => handle.readFile('utf8'));
    } finally {
      await handle.close();
    }
  } catch (cause) {
    if (!isFsError(cause)) throw cause;
    return null;
  }
}

async function hasInstalledOutsidePnpmWorkspace(project: string, folder: string): Promise<boolean> {
  // Standalone npm resolution already walked these ancestors.
  for (let dir = project; ; dir = path.dirname(dir)) {
    const workspacePath = path.join(dir, PNPM_WORKSPACE);
    const workspace = await probeFile(workspacePath, false, 'membership', 'lstat');
    if (workspace !== null) {
      if (workspace === 'unreadable' || !workspace.isFile()) return false;
      if (relatePaths(folder, dir) !== 'outside') return false;
      const source = await readInferredWorkspace(workspacePath);
      if (source === null) return false;
      const document = parseWorkspaceManifest(source);
      if (document === null) return false;
      const { packages, catalog, catalogs } = document;
      if (!Array.isArray(packages) || !packages.every((pattern): pattern is string => typeof pattern === 'string')) return false;
      if (catalog != null && !isCatalog(catalog)) return false;
      if (catalogs != null && (!isRecord(catalogs) || !Object.values(catalogs).every(isCatalog))) return false;
      const relative = posixRelative(dir, project);
      if (relative.split('/').some(segment => segment === 'node_modules' || segment === 'bower_components')) return false;
      if (matchWorkspacePatterns(packages, relative).result !== 'included') return false;
      const lockfile = await probeFile(path.join(dir, PNPM_LOCK), false, 'lockfile', 'lstat');
      if (lockfile === null || lockfile === 'unreadable' || !lockfile.isFile()) return false;
      // A read can succeed with different casing on some filesystems.
      const entries: string[] = await observeProjectInput(dir, 'structure', 'search', () => readdir(dir)).catch((cause: unknown) => {
        if (!isFsError(cause)) throw cause;
        return [];
      });
      return entries.includes(PNPM_WORKSPACE) && await allowsPnpmAtRoot(dir);
    }
    const misnamed = await Promise.all(MISNAMED_PNPM_WORKSPACES.map(name => probeFile(path.join(dir, name), false, 'membership')));
    if (misnamed.some(candidate => candidate !== null) || path.dirname(dir) === dir) return false;
  }
}

/** Resolves the mutation target for one project in its owning folder. */
export async function resolveMutationTarget(input: ResolveMutationTargetInput): Promise<MutationTargetResolution> {
  return recordProjectInputs(async () => {
    try {
      return await resolveOrRefuse(input);
    } catch (cause) {
      if (input.throwOnUnexpectedError || !isFsError(cause)) throw cause;
      // A filesystem error part way through means the answer is unknown, and
      // an unknown answer is an expected refusal, not an internal failure.
      return undetermined();
    }
  });
}

async function resolveOrRefuse(input: ResolveMutationTargetInput): Promise<MutationTargetResolution> {
  const strict = input.throwOnUnexpectedError === true;
  const folder = path.resolve(input.folderPath);
  const projectDir = path.resolve(input.projectDir);
  const lexical = path.relative(folder, projectDir);
  if (lexical === '..' || lexical.startsWith(`..${path.sep}`) || path.isAbsolute(lexical)) {
    return refused('PATH_ESCAPES', PATH_ESCAPES_REASON);
  }
  // Links above the opened folder (a home directory alias, /tmp on macOS)
  // are fine. From the folder down they could point a write anywhere.
  if (await hasSymlinkFrom(folder, lexical === '' ? [] : lexical.split(path.sep))) {
    return refused('PATH_ESCAPES', PATH_ESCAPES_REASON);
  }
  // The native realpath gives the on-disk spelling, so the comparisons
  // below are exact and never fold case.
  const canonicalFolder = await canonicalPath(folder, { path, realpath: candidate => observeProjectInput(candidate, 'structure', 'probe', () => nativeRealpath(candidate)) });
  const project = await canonicalPath(projectDir, { path, realpath: candidate => observeProjectInput(candidate, 'structure', 'probe', () => nativeRealpath(candidate)) });
  if (relatePaths(canonicalFolder, project) === 'outside') return refused('PATH_ESCAPES', PATH_ESCAPES_REASON);

  const membership = input.packageManager === 'npm' ? await npmMembership(project, strict) : await pnpmMembership(project, strict);
  if ('refusal' in membership) return membership.refusal;
  const root = membership.root;
  if (relatePaths(canonicalFolder, root) === 'outside') return outsideFolder(input.packageManager);

  let lockfileName: MutationTarget['lockfileName'];
  if (input.packageManager === 'pnpm') {
    lockfileName = PNPM_LOCK;
  } else {
    const shrinkwrap = await probeFile(path.join(root, SHRINKWRAP), strict, 'lockfile');
    if (shrinkwrap === 'unreadable') return undetermined();
    lockfileName = shrinkwrap === null ? PACKAGE_LOCK : SHRINKWRAP;
  }
  const canonicalLockfile = path.join(root, lockfileName);
  let lockfileExists = false;
  try {
    const stat = await observeProjectInput(canonicalLockfile, 'lockfile', 'probe', () => lstat(canonicalLockfile));
    if (stat.isSymbolicLink() || !stat.isFile()) return refused('PATH_ESCAPES', PATH_ESCAPES_REASON);
    lockfileExists = true;
  } catch (cause) {
    if (!isMissingPathError(cause)) {
      if (input.throwOnUnexpectedError || !isFsError(cause)) throw cause;
      return undetermined();
    }
  }

  if (input.packageManager === 'pnpm') {
    const override = await findPnpmLockfileOverride({
      projectDir: project,
      workspaceRoot: root,
      workspaceManifest: membership.workspaceManifest,
      environment: input.environment ?? await defaultMutationTargetEnvironment(strict),
      throwOnUnexpectedError: strict,
    });
    if (override !== null) {
      const resolution = refused(override.code, override.reason);
      return root === project && membership.workspaceManifest === null &&
        override.code === 'LOCKFILE_UNDETERMINED' && override.lockfileDisabled
        ? { ...resolution, standalone: true } : resolution;
    }
  } else if (input.inferOutsidePnpmWorkspace && root === project && !lockfileExists &&
      await hasInstalledOutsidePnpmWorkspace(project, canonicalFolder)) {
    return outsideFolder('pnpm', INFERRED_OUTSIDE_PNPM_WORKSPACE_REASON);
  }

  // Consumers compare these with paths built from the folder's own
  // spelling, so express them the same way. Identity uses canonical paths.
  const lexicalRoot = path.join(input.folderPath, ...segmentsBelow(canonicalFolder, root));
  const importerId = posixRelative(root, project);
  const target: MutationTarget = {
    root: lexicalRoot,
    lockfilePath: path.join(lexicalRoot, lockfileName),
    lockfileName,
    lockfileExists,
    packageManager: input.packageManager,
    importerId,
    workspaceMember: importerId !== '.',
  };
  return {
    ok: true,
    target,
    identity: JSON.stringify(['target', input.packageManager, root, canonicalLockfile, importerId]),
  };
}

/** The identity two resolutions are compared by. Undefined when none was resolved. */
export function mutationTargetIdentity(resolution: MutationTargetResolution | null | undefined): string | undefined {
  return resolution?.identity;
}

/** Spread into `computeSourceFingerprint` input, so every fingerprint of one project agrees on the target. */
export function targetFingerprintField(
  resolution: MutationTargetResolution | null | undefined
): { mutationTargetIdentity?: string } {
  return resolution === null || resolution === undefined ? {} : { mutationTargetIdentity: resolution.identity };
}

/** Answer for a source that carries no resolution at all: never authority to write. */
export const UNRESOLVED_MUTATION_TARGET: MutationTargetResolution = {
  ok: false,
  refusal: { code: 'LOCKFILE_UNDETERMINED', reason: LOCKFILE_UNDETERMINED_REASON },
  identity: JSON.stringify(['refused', 'LOCKFILE_UNDETERMINED', LOCKFILE_UNDETERMINED_REASON]),
};
