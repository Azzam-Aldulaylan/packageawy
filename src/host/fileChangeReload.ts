/**
 * Re-reads a project from disk and replaces a live `DashboardController`'s
 * snapshot with it: the actual "reload" behind a file-watcher-triggered
 * invalidation. It must never rescan the controller's stale
 * construction-time strings.
 *
 * Generic over `TCandidate` and takes every disk/vscode-touching operation
 * as an injected `ReloadSource`, rather than importing `loadProject`/
 * `toProjectInfo` from projectResolution.ts directly, so this function
 * itself stays free of any vscode import and is fully exercisable with
 * node:test against a fake source and a real `DashboardController`, proving
 * actual snapshot replacement rather than only the surrounding coordination
 * logic (see fileChangeCoordinator.ts, which owns that half).
 */

import type { DashboardController, MessageSink } from './dashboardController.js';
import type { PeerResolutionPolicy } from '../core/registry/npmrc.js';
import type { ResolvedRegistry } from '../core/types.js';
import type { SelectedProjectInfo } from './webviewProtocol.js';
import type { MutationTargetResolution } from './mutationTarget.js';

export interface ReloadedProject {
  root: string;
  manifestText: string;
  lockfileText: string | null;
  lockfilePath: string | null;
  registry: string;
  /** Full registry routing, including scoped overrides. */
  resolvedRegistry?: ResolvedRegistry;
  peerPolicy: PeerResolutionPolicy;
  packageManager?: 'npm' | 'pnpm';
  importerId?: string;
  lockfileName?: 'package-lock.json' | 'npm-shrinkwrap.json' | 'pnpm-lock.yaml' | null;
  otherPackageManager?: 'yarn' | 'bun' | 'unknown' | null;
  omitLockfileInstallHint?: true;
  /** Re-resolved with every reload, so a topology or settings change reaches eligibility and the banner. */
  mutationTarget?: MutationTargetResolution;
}

export interface ReloadSource<TCandidate> {
  loadProject(candidate: TCandidate): Promise<ReloadedProject>;
  toProjectInfo(candidate: TCandidate): SelectedProjectInfo;
  cacheKeyFor(
    candidate: TCandidate,
    registry: string,
    packageManager?: 'npm' | 'pnpm',
    scopedRegistries?: Readonly<Record<string, string>>,
    blocked?: readonly string[]
  ): string;
}

export interface ReloadControllerFromDiskParams<TCandidate> {
  candidate: TCandidate;
  controller: DashboardController;
  canChangeProject: boolean;
  sink: MessageSink;
  source: ReloadSource<TCandidate>;
  /**
   * The caller's `controller.beginRevalidation()` return value, captured
   * before this function's `loadProject` call: threaded straight
   * through to `updateProjectSnapshot` so it can tell whether anything else
   * (a watcher event, an independent reload) called `beginRevalidation()`
   * again while this disk read was in flight. See
   * `DashboardController.updateProjectSnapshot`'s doc for why this
   * can't just be re-derived here after the fact.
   */
  generationAtReadStart: number;
  /**
   * Re-checked right after the disk read resolves, before anything about
   * `controller` is mutated: catches a project switch that started and
   * finished entirely during the `loadProject` await. Omit to skip the
   * check (the caller has nothing else to compare against).
   */
  isStillCurrent?: () => boolean;
  /** Watch preparation owns the synchronous publication boundary. */
  prepare?: (discover: () => Promise<ReloadedProject>, publish: (project: ReloadedProject, generation: number) => void) => Promise<ReloadedProject | undefined>;
}

export type ReloadOutcome = { applied: true; project: ReloadedProject } | { applied: false; reason: 'superseded' };

/**
 * Always re-reads from disk (never trusts `controller`'s existing options),
 * then (unless superseded while reading) invalidates the persisted entry,
 * replaces the controller's project snapshot with the fresh read, and runs
 * `refreshInBackground` so the previously-rendered table stays on screen
 * until (and unless) the new scan actually completes.
 */
export async function reloadControllerFromDisk<TCandidate>(
  params: ReloadControllerFromDiskParams<TCandidate>
): Promise<ReloadOutcome> {
  let applied: ReloadedProject | undefined;
  const publish = (project: ReloadedProject, generation: number) => {
    if (params.isStillCurrent?.() === false) return;
    const projectInfo = params.source.toProjectInfo(params.candidate);
    const resolvedRegistry = project.resolvedRegistry ?? { url: project.registry, source: 'default' as const, scoped: {} };
    const cacheKey = params.source.cacheKeyFor(
      params.candidate,
      project.registry,
      project.packageManager,
      resolvedRegistry.scoped,
      resolvedRegistry.blocked
    );

    params.controller.invalidateCache();
    params.controller.updateProjectSnapshot(
      {
        root: project.root,
        manifestText: project.manifestText,
        lockfileText: project.lockfileText,
        lockfilePath: project.lockfilePath,
        registry: project.registry,
        resolvedRegistry,
        peerPolicy: project.peerPolicy,
        packageManager: project.packageManager ?? 'npm',
        importerId: project.importerId ?? '.',
        lockfileName: project.lockfileName ?? null,
        otherPackageManager: project.otherPackageManager ?? null,
        omitLockfileInstallHint: project.omitLockfileInstallHint,
        mutationTarget: project.mutationTarget ?? null,
        projectInfo,
        canChangeProject: params.canChangeProject,
        cacheKey,
      },
      generation
    );
    applied = project;
  };
  if (params.prepare !== undefined) {
    await params.prepare(() => params.source.loadProject(params.candidate), publish);
  } else {
    publish(await params.source.loadProject(params.candidate), params.generationAtReadStart);
  }
  if (applied === undefined) return { applied: false, reason: 'superseded' };
  await params.controller.refreshInBackground(params.sink);

  return { applied: true, project: applied };
}
