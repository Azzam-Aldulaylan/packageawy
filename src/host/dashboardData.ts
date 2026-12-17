/**
 * ScanSnapshot -> the wire shape the webview renders.
 *
 * Pure, no vscode. Takes `ScanSnapshot` (src/core/cache/schema.ts) rather
 * than `BuildPackageRowsResult` (src/core/pipeline.ts) directly: the two
 * are structurally compatible (a `BuildPackageRowsResult`'s live
 * `FetchError` satisfies `ScanSnapshot`'s plain `{code,message}` shape, so
 * every existing caller passing a real pipeline result keeps working
 * unchanged), but `DashboardController` also needs to build the same
 * outgoing message from a `ScanSnapshot` hydrated straight out of the
 * persisted cache, where there never was a live `FetchError` to begin with.
 * Flattening `advisoriesError` to `{ code, message }` still happens exactly
 * once, here, so no caller can accidentally post a class instance.
 */

import { safeDiagnosticCode } from '../core/diagnostics.js';
import type { ScanSnapshot } from '../core/cache/schema.js';
import type { ResolvedRegistry } from '../core/types.js';
import type { DashboardData, HostToWebviewMessage, SelectedProjectInfo } from './webviewProtocol.js';
import { immutableJsonCopy } from '../core/immutableJson.js';
import { readOnlyReasonFor, type ChangeSource } from './packageManagerSupport.js';
import { updatesSettled } from './registrySignIn.js';

/** Caller-built/legacy cache rows still cross the descriptor-audited copy boundary. */
function immutableRows(rows: DashboardData['rows']): DashboardData['rows'] {
  try {
    return immutableJsonCopy(rows);
  } catch {
    // Retain invalid input for the normal outbound drop/correlated fallback.
    return rows;
  }
}

/** Static per-session identity for the running extension build. See DashboardData's doc. */
export interface BuildInfo {
  extensionVersion: string;
  builtAt: string;
}

type DashboardSource = ChangeSource & {
  resolvedRegistry?: ResolvedRegistry;
  omitLockfileInstallHint?: true | undefined;
};

/**
 * `generatedAt` is a parameter rather than always `Date.now()` because a
 * cached result gets re-sent later as `stale`, and that message must carry the
 * timestamp of the run that produced the rows, not the moment it was replayed.
 *
 * `project`/`canChangeProject` are required, not optional: every message
 * that carries `data` is for some selected project, and the caller
 * (DashboardController, via its options) always has both on hand.
 */
export function toDashboardData(
  result: ScanSnapshot,
  project: SelectedProjectInfo,
  canChangeProject: boolean,
  buildInfo: BuildInfo,
  generatedAt: string = new Date().toISOString(),
  changeSource?: DashboardSource
): DashboardData {
  const data: DashboardData = {
    rows: immutableRows(result.rows),
    availability: result.availability,
    generatedAt,
    project,
    canChangeProject,
    hygieneFindings: result.hygieneFindings ?? [],
    extensionVersion: buildInfo.extensionVersion,
    builtAt: buildInfo.builtAt,
  };
  if (result.advisoriesError !== undefined) {
    // The raw message can carry full registry URLs; send only a safe code.
    const code = safeDiagnosticCode(result.advisoriesError.code);
    data.advisoriesError = { code, message: `Vulnerability data could not be loaded (${code}).` };
  }
  if (result.auditUnavailable === true) {
    data.auditUnavailable = true;
    data.auditUnavailableReason = result.auditUnavailableReason ?? 'failed';
  }
  if (result.packageManager !== undefined) data.packageManager = result.packageManager;
  if (result.lockfileMissing === true) data.lockfileMissing = true;
  if (changeSource !== undefined) {
    const manager = changeSource.otherPackageManager;
    if (manager === 'yarn' || manager === 'bun') data.otherPackageManager = manager;
    if (changeSource.resolvedRegistry?.projectTlsSettings === true) data.projectTlsSettings = true;
    if (changeSource.omitLockfileInstallHint === true && data.rows.length === 0) data.omitLockfileInstallHint = true;
    const readOnlyReason = readOnlyReasonFor(changeSource);
    if (readOnlyReason !== undefined) data.readOnlyReason = readOnlyReason;
    const target = changeSource.mutationTarget;
    if (changeSource.otherPackageManager == null && target?.ok === false && target.refusal.code === 'OUTSIDE_FOLDER') {
      data.workspaceRootOutsideFolder = target.refusal.workspacePackageManager;
    }
  }
  return data;
}

/**
 * Pick the status variant for a completed run.
 *
 * Ordering is deliberate: an empty table has nothing to degrade, and a stale
 * banner outranks a partial-error one because "this is old" changes how the
 * user should read every column, not just the vulnerability one.
 *
 * `loading` and `fatal-error` are not produced here, neither comes from a
 * completed run, so there is no result to map.
 */
export function toHostToWebviewMessage(
  result: ScanSnapshot,
  options: { isEmpty: boolean; isStale: boolean },
  project: SelectedProjectInfo,
  canChangeProject: boolean,
  buildInfo: BuildInfo,
  generatedAt?: string,
  changeSource?: DashboardSource
): HostToWebviewMessage {
  const data = toDashboardData(result, project, canChangeProject, buildInfo, generatedAt, changeSource);
  if (options.isEmpty) return { status: 'empty', data };
  if (options.isStale) return { status: 'stale', data };
  if (
    !updatesSettled(result.availability) ||
    // 'off' is the project's choice, not a degraded scan.
    (result.availability.advisories !== 'complete' && result.availability.advisories !== 'off') ||
    result.advisoriesError !== undefined ||
    result.auditUnavailable === true
  ) {
    return { status: 'partial-error', data };
  }
  return { status: 'ready', data };
}
