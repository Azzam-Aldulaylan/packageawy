import { isExpectedFsError, isFsError } from './expectedFsError.js';
import { observeProjectInput, observeLockfileSearch, recordProjectInputs } from './projectInputDependencies.js';
import type { ProjectInputReason } from './projectInputDependencies.js';
/**
 * Finds the project(s) the dashboard can render, using the platform's
 * workspace search rather than a recursive filesystem walk.
 *
 * Every decision worth testing already lives in src/core/workspace/scan.ts,
 * this file is the adapter that feeds it raw paths and reads the chosen
 * files off disk. Split in two:
 *   - `discoverProjects` scans every open WorkspaceFolder and returns the
 *     full, host-owned candidate list: cheap, no file content read yet.
 *   - `loadProject` reads one specific candidate's manifest/lockfile and
 *     resolves its registry, given a candidate `discoverProjects` (or a
 *     picker built from it) produced. It never reads anything the caller
 *     didn't already discover.
 * DashboardPanel decides which candidate to load (auto-selected when there's
 * exactly one, chosen via QuickPick when there's more than one): this file
 * has no opinion on selection, only discovery and loading.
 */

import { readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import * as path from 'node:path';
import { parse as parseIni } from 'ini';

import { resolvePeerResolutionPolicy, resolveRegistry, type PeerResolutionPolicy, type ResolveOptions } from '../core/registry/npmrc.js';
import { parseManifest } from '../core/manifest/parse.js';
import type { PerformanceRecorder } from '../core/performance/measurement.js';
import { NOOP_PERFORMANCE_RECORDER } from '../core/performance/measurement.js';
import type { PackageManagerKind, ResolvedRegistry } from '../core/types.js';
import { isRecord } from '../core/validation.js';
import type { DiscoveredProjectCandidate, ProjectCandidateSource } from '../core/workspace/scan.js';
import {
  DEFAULT_EXCLUDED_DIRS,
  PACKAGE_LOCK,
  SHRINKWRAP,
  chooseLockfile,
  discoverProjectCandidates,
  dirOf,
  nearestLockfileDir,
  lockfileWatchDirs,
  otherPackageManagerForLockfiles,
  packageManagerForLockfile,
  PNPM_LOCK,
  BUN_LOCK,
  BUN_LOCKB,
  YARN_LOCK,
} from '../core/workspace/scan.js';
import type { OtherPackageManager } from '../core/manifest/parse.js';
import type { HostPlatform, WorkspaceFolder } from './platform/hostPlatform.js';
import { resolveMutationTarget } from './mutationTarget.js';
import type { MutationTargetEnvironment, MutationTargetResolution } from './mutationTarget.js';

export class NoProjectFoundError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'NoProjectFoundError';
  }
}

/** The picker was shown and the user dismissed it without choosing: distinct from zero candidates existing at all. */
export class NoProjectSelectedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'NoProjectSelectedError';
  }
}

export interface ResolvedProject {
  /** Absolute path to the directory holding package.json. */
  root: string;
  manifestText: string;
  lockfileText: string | null;
  /** Absolute path to the resolved lockfile, or null if none. Used for file-watcher wiring. May live outside `root` for an npm workspace member. */
  lockfilePath: string | null;
  registry: string;
  resolvedRegistry: ResolvedRegistry;
  peerPolicy: PeerResolutionPolicy;
  packageManager: PackageManagerKind;
  lockfileName: 'package-lock.json' | 'npm-shrinkwrap.json' | 'pnpm-lock.yaml' | null;
  lockfileRoot: string;
  /** Lock-root-relative POSIX npm member path or pnpm importer id. `.` at the lock root. */
  importerId: string;
  /** Set when the project is managed by Yarn, Bun, or an unrecognized package manager: shown read-only. */
  otherPackageManager?: OtherPackageManager | null;
  omitLockfileInstallHint?: true;
  /**
   * The directory and exact lockfile a dependency change writes, or why
   * changes are refused. Every mutation path reads this, never `lockfilePath`.
   */
  mutationTarget: MutationTargetResolution;
}

/**
 * A host-owned project candidate: everything needed to load or label it,
 * plus its workspace folder (never serialized to the webview;
 * `SelectedProjectInfo` in webviewProtocol.ts is the webview-safe subset).
 */
export interface DiscoveredProject extends DiscoveredProjectCandidate {
  folder: WorkspaceFolder;
}

const EXCLUDE_GLOB = `**/{${DEFAULT_EXCLUDED_DIRS.join(',')}}/**`;

async function readIfExists(absolutePath: string, strict = false, reason: ProjectInputReason = 'registry'): Promise<string | undefined> {
  try {
    return await observeProjectInput(absolutePath, reason, 'read', () => readFile(absolutePath, 'utf8'));
  } catch (cause) {
    if (!(strict ? isExpectedFsError(cause, 'read') : isFsError(cause))) throw cause;
    return undefined;
  }
}

async function hasNoPnpmWorkspaceFile(root: string): Promise<boolean> {
  return await readIfExists(path.join(root, 'pnpm-workspace.yaml'), false, 'membership') === undefined;
}

/**
 * Workspace-folder-relative, POSIX-separated: the shape src/core/workspace
 * expects. Unlike resolving against whichever workspace folder contains the
 * path (an ambiguous choice when folders overlap), this is computed against
 * the specific `folder` being scanned, and returns null if the path turns
 * out not to actually be inside it: `findFiles` is scoped to one folder by
 * contract, but this cheap, explicit check guarantees that a candidate can
 * never end up attributed to a folder it doesn't actually live in.
 */
function relativeToFolder(folder: WorkspaceFolder, absolutePath: string): string | null {
  const rel = path.relative(folder.path, absolutePath).split(path.sep).join('/');
  if (rel === '' || rel.startsWith('../') || path.isAbsolute(rel)) return null;
  return rel;
}

/**
 * npm workspaces keep a single lockfile at the repo root covering every
 * member, so a member's lockfile is not in its directory: hence the walk
 * up via nearestLockfileDir rather than a lookup at `dir`.
 */
async function findLockfile(
  folder: WorkspaceFolder,
  projectDir: string,
  preferredPackageManager: PackageManagerKind
): Promise<{ lockfile: { dir: string; name: string } | null; other: 'yarn' | 'bun' | null }> {
  const candidates = lockfileWatchDirs(projectDir).flatMap(dir =>
    [PACKAGE_LOCK, SHRINKWRAP, PNPM_LOCK, YARN_LOCK, BUN_LOCK, BUN_LOCKB].map(name => path.join(folder.path, dir, name)));
  const files = await observeLockfileSearch(candidates, async () => {
    const present = await Promise.all(candidates.map(async file => {
      try { return (await stat(file)).isFile(); }
      catch (cause) { if (!isExpectedFsError(cause, 'missingPath')) throw cause; return false; }
    }));
    return candidates.filter((_file, index) => present[index]);
  });

  const namesByDir = new Map<string, string[]>();
  const allNamesByDir = new Map<string, string[]>();
  for (const file of files) {
    const rel = relativeToFolder(folder, file);
    if (rel === null) continue;
    const dir = dirOf(rel);
    const name = dir === '' ? rel : rel.slice(dir.length + 1);
    allNamesByDir.set(dir, [...(allNamesByDir.get(dir) ?? []), name]);
    if (packageManagerForLockfile(name) === null) continue;
    namesByDir.set(dir, [...(namesByDir.get(dir) ?? []), name]);
  }
  const other = otherPackageManagerForLockfiles(projectDir, allNamesByDir);

  const dir = nearestLockfileDir(projectDir, [...namesByDir.keys()]);
  if (dir === null) return { lockfile: null, other };

  const name = chooseLockfile(namesByDir.get(dir) ?? [], preferredPackageManager);
  return { lockfile: name === null ? null : { dir, name }, other };
}

async function resolveRegistryConfiguration(
  platform: HostPlatform,
  projectRoot: string,
  lockfileRoot: string,
  strict = false
): Promise<{
  registry: ResolvedRegistry;
  peerPolicy: PeerResolutionPolicy;
}> {
  // Project .npmrc is attacker-controlled content in a cloned repo. Trust is
  // checked here as well as at activation because this is the read that
  // actually consumes it. See the SECURITY block in core/registry/npmrc.ts.
  const configured = platform.getSetting<boolean>('registry.useProjectNpmrc', true);
  const allowProjectNpmrc = configured && platform.isWorkspaceTrusted();

  const resolveOptions = await readNpmrcLayers(projectRoot, lockfileRoot, allowProjectNpmrc, strict);
  const { registry } = resolveRegistry(resolveOptions);
  return { registry, peerPolicy: resolvePeerResolutionPolicy(resolveOptions) };
}

async function readNpmrcLayers(projectRoot: string, lockfileRoot: string, allowProjectNpmrc: boolean, strict: boolean): Promise<ResolveOptions> {
  const projectNpmrc = allowProjectNpmrc
    ? await readIfExists(path.join(projectRoot, '.npmrc'), strict)
    : undefined;
  // A workspace member inherits the workspace root's .npmrc (the lockfile
  // root), and its own .npmrc overrides it.
  const workspaceRootNpmrc =
    allowProjectNpmrc && path.resolve(lockfileRoot) !== path.resolve(projectRoot)
      ? await readIfExists(path.join(lockfileRoot, '.npmrc'), strict)
      : undefined;
  const userNpmrc = await readIfExists(path.join(homedir(), '.npmrc'), strict);

  return {
    allowProjectNpmrc,
    ...(projectNpmrc === undefined ? {} : { projectNpmrc }),
    ...(workspaceRootNpmrc === undefined ? {} : { workspaceRootNpmrc }),
    ...(userNpmrc === undefined ? {} : { userNpmrc }),
  };
}

export async function readInstallPeerPolicy(projectRoot: string, lockfileRoot: string, manager: 'npm' | 'pnpm'): Promise<{
  legacy: boolean;
  strict: boolean;
  autoInstallPeers?: boolean;
}> {
  // npm uses the workspace root's .npmrc. pnpm also loads the member's .npmrc.
  const configRoot = manager === 'npm' ? lockfileRoot : projectRoot;
  const { projectNpmrc, workspaceRootNpmrc, userNpmrc } = await readNpmrcLayers(configRoot, lockfileRoot, true, true);
  const layers = [projectNpmrc, workspaceRootNpmrc, userNpmrc]
    .flatMap(text => text === undefined ? [] : [parseIni(text) as Record<string, unknown>]);
  const enabled = (key: string, defaultValue = false): boolean => {
    const value = layers.find(layer => Object.hasOwn(layer, key))?.[key];
    return value === undefined ? defaultValue : value === true || value === '';
  };
  if (manager === 'pnpm') {
    return { legacy: false, strict: enabled('strict-peer-dependencies'), autoInstallPeers: enabled('auto-install-peers', true) };
  }
  const legacy = enabled('legacy-peer-deps');
  return { legacy, strict: !legacy && enabled('strict-peer-deps') };
}

/**
 * Scans every open WorkspaceFolder for package.json candidates: cheap, no
 * file content read. `findFiles` is scoped per folder, never a raw
 * recursive walk. Returns [] when no folder
 * is open or none contain a package.json. The caller decides what that
 * means (DashboardPanel reports it as the existing "no project" error).
 */
export async function discoverProjects(
  platform: HostPlatform,
  performance: PerformanceRecorder = NOOP_PERFORMANCE_RECORDER
): Promise<DiscoveredProject[]> {
  const endDiscovery = performance.start('project discovery');
  const folders = platform.workspaceFolders();
  const foldersById = new Map<string, WorkspaceFolder>();
  const sources: ProjectCandidateSource[] = [];

  for (const folder of folders) {
    const folderId = folder.id;
    foldersById.set(folderId, folder);
    const manifestFiles = await platform.findFiles({
      folder,
      dir: '',
      include: '**/package.json',
      exclude: EXCLUDE_GLOB,
    });
    const manifestPaths = manifestFiles
      .map((file) => relativeToFolder(folder, file))
      .filter((rel): rel is string => rel !== null);
    sources.push({ folderId, folderName: folder.name, manifestPaths });
  }

  const candidates = discoverProjectCandidates(sources).map((candidate) => {
    const folder = foldersById.get(candidate.folderId);
    // Every id here was derived from a folderId this same loop just put in
    // the map, so this is always found: the assertion documents that
    // invariant rather than papering over a real possibility of failure.
    if (folder === undefined) throw new Error('unreachable: candidate references an unknown workspace folder');
    return { ...candidate, folder };
  });
  endDiscovery({ 'workspace folders': folders.length, candidates: candidates.length });
  return candidates;
}

/** Reads one specific, already-discovered candidate's manifest/lockfile and resolves its registry. Never reads anything not already produced by `discoverProjects`. */
export async function loadProject(
  platform: HostPlatform,
  candidate: DiscoveredProject,
  performance: PerformanceRecorder = NOOP_PERFORMANCE_RECORDER,
  /** Test seam. Production reads the real environment, home directory and Node installations. */
  environment?: MutationTargetEnvironment,
  strict = false,
  /** Rollback rechecks the existing target even if the install removed the local lockfile. */
  skipOutsidePnpmInference = false
): Promise<ResolvedProject> {
  return recordProjectInputs(() => readProject(platform, candidate, performance, environment, strict, skipOutsidePnpmInference));
}

async function readProject(
  platform: HostPlatform,
  candidate: DiscoveredProject,
  performance: PerformanceRecorder = NOOP_PERFORMANCE_RECORDER,
  /** Test seam. Production reads the real environment, home directory and Node installations. */
  environment?: MutationTargetEnvironment,
  strict = false,
  skipOutsidePnpmInference = false
): Promise<ResolvedProject> {
  const base = candidate.folder.path;
  const root = candidate.dir === '' ? base : path.join(base, candidate.dir);
  const endManifestRead = performance.start('manifest read');
  const manifestPath = path.join(base, candidate.manifestPath);
  const manifestText = await observeProjectInput(manifestPath, 'manifest', 'read', () => readFile(manifestPath, 'utf8'));
  endManifestRead({ bytes: Buffer.byteLength(manifestText) });
  const endManifestParse = performance.start('manifest parse');
  const manifest = parseManifest(manifestText);
  endManifestParse({ dependencies: manifest.dependencies.length });
  const preferredPackageManager = manifest.packageManager?.name ?? 'npm';

  const endLockfileDiscovery = performance.start('lockfile discovery');
  const { lockfile, other: otherLockfileManager } = await findLockfile(
    candidate.folder,
    candidate.dir,
    preferredPackageManager
  );
  const otherPackageManager = manifest.otherPackageManager ?? otherLockfileManager;
  endLockfileDiscovery({ found: lockfile !== null });
  const packageManager =
    (lockfile === null ? null : packageManagerForLockfile(lockfile.name)) ?? preferredPackageManager;
  const noManagerSignal = !skipOutsidePnpmInference && lockfile === null &&
    manifest.packageManager === null && otherPackageManager === null;
  const localManifest: unknown = noManagerSignal ? JSON.parse(manifestText) : null;

  const endTargetResolution = performance.start('mutation target resolution');
  const mutationTarget = await resolveMutationTarget({
    projectDir: root,
    folderPath: base,
    packageManager,
    inferOutsidePnpmWorkspace: isRecord(localManifest) &&
      !Object.hasOwn(localManifest, 'workspaces') && !Object.hasOwn(localManifest, 'packageManager'),
    throwOnUnexpectedError: strict,
    ...(environment === undefined ? {} : { environment }),
  });
  endTargetResolution({ resolved: mutationTarget.ok });

  // A resolved target names the lockfile the package manager will write, so
  // the dashboard reads that one too. A refused project keeps the lockfile
  // found inside the opened folder, which is enough for viewing.
  let lockfilePath = lockfile === null ? null : path.join(base, lockfile.dir, lockfile.name);
  let lockfileName = lockfile === null
    ? null
    : (lockfile.name as 'package-lock.json' | 'npm-shrinkwrap.json' | 'pnpm-lock.yaml');
  let lockfileRoot = lockfile === null ? root : path.join(base, lockfile.dir);
  if (mutationTarget.ok) {
    const { target } = mutationTarget;
    lockfilePath = target.lockfileExists ? target.lockfilePath : null;
    lockfileName = target.lockfileExists ? target.lockfileName : null;
    lockfileRoot = target.root;
  }
  const endLockfileRead = performance.start('lockfile read');
  const lockfileText = lockfilePath === null ? null : ((await readIfExists(lockfilePath, false, 'lockfile')) ?? null);
  endLockfileRead({ bytes: lockfileText === null ? 0 : Buffer.byteLength(lockfileText) });
  const importerRelative = path.relative(lockfileRoot, root).split(path.sep).join('/');
  const importerId = importerRelative === '' ? '.' : importerRelative;

  const standalone = mutationTarget.ok ? !mutationTarget.target.workspaceMember : mutationTarget.standalone === true;
  let omitLockfileInstallHint: true | undefined;
  if (lockfilePath === null && standalone &&
      manifest.dependencies.length === 0 && manifest.workspaces.length === 0 &&
      otherPackageManager !== 'yarn' && otherPackageManager !== 'bun') {
    const declarations: unknown = noManagerSignal ? localManifest : JSON.parse(manifestText);
    if (isRecord(declarations) && ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies'].every(field => {
      const block = declarations[field];
      return block === undefined || (isRecord(block) && Object.keys(block).length === 0);
    }) && await hasNoPnpmWorkspaceFile(root)) {
      omitLockfileInstallHint = true;
    }
  }

  const configuration = await resolveRegistryConfiguration(platform, root, lockfileRoot, strict);
  return {
    root,
    manifestText,
    lockfileText,
    lockfilePath,
    registry: configuration.registry.url,
    resolvedRegistry: configuration.registry,
    peerPolicy: configuration.peerPolicy,
    packageManager,
    lockfileName,
    lockfileRoot,
    importerId,
    otherPackageManager,
    ...(omitLockfileInstallHint === true ? { omitLockfileInstallHint } : {}),
    mutationTarget,
  };
}
