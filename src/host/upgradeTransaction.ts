import type { ProjectCheckResult } from './webviewProtocol.js';
import { isExpectedFsError } from './expectedFsError.js';
import { precheckRestore } from './restorePrecheck.js';

/**
 * Transactional orchestration for a dependency upgrade.
 *
 * This module intentionally has no `vscode` import. The real host supplies
 * filesystem, install, verification, and user-decision adapters, while this
 * state machine owns the safety-sensitive ordering:
 *
 *   snapshot -> optional manifest stage -> install -> verify -> keep or
 *   compare-and-swap rollback
 *
 * Paths are an allowlist resolved by the trusted host. Nothing in this module
 * accepts a path, command, script, package, or argument from the webview.
 */

export type FileState =
  | { exists: false }
  | { exists: true; contents: Uint8Array };

export type CompareAndSwapResult = 'restored' | 'conflict';

/** Only an ordinary project-file move failure may settle a journal rollback as incomplete. */
export class RestoreFileError extends Error {
  readonly code: string | undefined;
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
    this.code = typeof cause === 'object' && cause !== null && 'code' in cause && typeof cause.code === 'string' ? cause.code : undefined;
  }
}

export interface UpgradeTransactionFileAdapter {
  /** Read exact bytes, or report that the allowlisted file does not exist. */
  read(path: string): Promise<FileState>;
  /**
   * Compare current bytes with `expected` before installing `replacement`.
   * The journal retains displaced files during rollback. The transaction assumes
   * `restored` means the replacement is committed before this promise settles.
   * A mismatch must return `conflict` without modifying the file. This is the
   * safety boundary used both for pre-install manifest staging and rollback;
   * adapters must never report `restored` for an observed mismatch.
   */
  compareAndSwap(
    path: string,
    expected: FileState,
    replacement: FileState,
    /** Synchronous fence, called immediately before each filesystem mutation. */
    beforeMutation?: () => void
  ): Promise<CompareAndSwapResult>;
}

export type InstallExecutionResult = (
  | { status: 'succeeded'; exitCode?: number }
  | {
      status: 'failed';
      code: string;
      message: string;
      exitCode?: number | null;
    }
  | { status: 'cancelled'; message: string; exitCode?: number | null }
  | { status: 'unknown'; message: string }) & { commands?: readonly ProjectCheckResult[] };

/**
 * Writes an install step makes to a host-staged file go through this, so the
 * transaction always knows the last bytes it wrote. Every rollback compares
 * a staged manifest against those owned bytes, not whatever is on disk after
 * install, so an edit someone else made in the meantime becomes a rollback
 * conflict and is kept.
 */
export interface InstallExecutionContext {
  compareAndSwap(path: string, expected: FileState, replacement: FileState): Promise<CompareAndSwapResult>;
  inputsChanged(): Promise<boolean>;
}

export interface UpgradeInstallExecutor {
  /**
   * Runs a host-constructed install invocation. It deliberately receives no
   * AbortSignal: killing a package manager while it writes the manifest or
   * lockfile is less safe than waiting for it to reach a stable boundary.
   */
  execute(context: InstallExecutionContext): Promise<InstallExecutionResult>;
}

export interface VerificationCheckResult {
  id: string;
  status: 'passed' | 'failed' | 'cancelled' | 'not-run' | 'unknown';
  scriptName?: string;
  commandId?: string;
  exitCode?: number;
  reason?: string;
  terminalAvailable?: boolean;
  message?: string;
}

export type VerificationExecutionResult =
  | { status: 'unknown'; checks: readonly VerificationCheckResult[]; message: string }
  | { status: 'passed'; checks: readonly VerificationCheckResult[] }
  | { status: 'failed'; checks: readonly VerificationCheckResult[]; message?: string }
  | { status: 'cancelled'; checks: readonly VerificationCheckResult[]; message?: string };

export interface UpgradeVerifier {
  /**
   * Runs only host-approved checks. Like install, verification is allowed to
   * finish before cancellation is acted on so rollback never races a process
   * that could still be touching project files.
   */
  verify(): Promise<VerificationExecutionResult>;
}

export type VerificationFailureDecision = 'keep' | 'rollback';

export interface VerificationFailureDecider {
  /**
   * The adapter may show a host-owned prompt. The signal is safe here because
   * this phase performs no project mutation. Aborting the wait selects rollback.
   */
  decide(
    result: Extract<VerificationResult, { status: 'failed' }>,
    signal: AbortSignal | undefined
  ): Promise<VerificationFailureDecision>;
}

export type SnapshotResult =
  | { status: 'not-run' }
  | { status: 'succeeded'; paths: readonly string[] }
  | { status: 'failed'; path: string; message: string };

export type ManifestStageFailureCode =
  | 'PATH_NOT_ALLOWLISTED'
  | 'MANIFEST_NOT_FOUND'
  | 'CONFLICT'
  | 'WRITE_FAILED';

export type ManifestStageResult =
  | { status: 'not-run' }
  | { status: 'succeeded'; path: string }
  | {
      status: 'failed';
      path: string;
      code: ManifestStageFailureCode;
      message: string;
    };

export type ExactFileStageFailureCode =
  | 'PATH_NOT_ALLOWLISTED'
  | 'FILE_NOT_FOUND'
  | 'CONFLICT'
  | 'WRITE_FAILED';

export type ExactFileStageResult =
  | { status: 'succeeded'; path: string }
  | {
      status: 'failed';
      path: string;
      code: ExactFileStageFailureCode;
      message: string;
    };

export type InstallResult =
  | { status: 'not-run'; commands?: readonly ProjectCheckResult[] }
  | InstallExecutionResult;

export type VerificationResult =
  | {
      status: 'not-run';
      reason: 'not-configured' | 'manifest-stage-failed' | 'file-stage-failed' | 'install-failed' | 'install-inputs-changed' | 'cancelled' | 'unknown';
    }
  | VerificationExecutionResult;

export interface RollbackFileResult {
  path: string;
  status: 'restored' | 'conflict' | 'failed';
  message?: string;
}

export type RollbackResult =
  | { status: 'not-needed' }
  | {
      status: 'succeeded' | 'conflict' | 'failed';
      files: readonly RollbackFileResult[];
    };

export type TransactionCompletion = 'kept' | 'rolled-back' | 'not-started' | 'incomplete' | 'unknown';

export type TransactionReason =
  | 'unknown'
  | 'verified'
  | 'verification-not-configured'
  | 'verification-failed'
  | 'install-failed'
  | 'install-inputs-changed'
  | 'cancelled'
  | 'snapshot-failed'
  | 'pre-mutation-refused'
  | 'manifest-stage-failed'
  | 'file-stage-failed';

export interface InstallInputChange {
  peerPolicy?: true;
  git?: 'branch' | 'head' | 'checkout';
  paths: readonly string[];
}

export interface UpgradeTransactionResult {
  completion: TransactionCompletion;
  reason: TransactionReason;
  refusal?: { code: string; message: string };
  installInputChange?: InstallInputChange;
  stagedManifestPath?: string;
  installStopped?: true;
  snapshot: SnapshotResult;
  manifestStage: ManifestStageResult;
  /** Results for exact non-manifest files staged by the host, in input order. */
  fileStages?: readonly ExactFileStageResult[];
  install: InstallResult;
  verification: VerificationResult;
  rollback: RollbackResult;
  /** Whether a failed-verification decision was needed and how it resolved. */
  retentionDecision: 'not-needed' | 'keep' | 'rollback' | 'cancelled' | 'failed';
  /**
   * Present only when the changes were kept: the exact pre-transaction bytes
   * of every allowlisted file, so the host can offer a later guarded restore.
   */
  keptSnapshot?: readonly TransactionFileSnapshot[];
  /** Checks again if the host rereads project state before showing a kept result. */
  recheckInstallInputs?: () => Promise<UpgradeTransactionResult | undefined>;
}

export interface TransactionFileSnapshot {
  path: string;
  before: FileState;
}

export interface UpgradeTransactionOptions {
  /** Canonical, host-resolved files this transaction is allowed to restore. */
  allowlistedPaths: readonly string[];
  /** Allowlisted paths this operation promises not to stage or change. */
  unchangedPaths?: readonly string[];
  files: UpgradeTransactionFileAdapter;
  journal?: { record(step: string, phase: 'intent' | 'finished'): Promise<void>; assertWritable?(): void };
  /**
   * Exact host-generated package.json bytes to stage before reconciliation.
   * The path must be an existing member of `allowlistedPaths`. The state
   * machine first requires the snapshot to match `expectedContents`, then
   * performs the write through compare-and-swap. This binds staged bytes to
   * the exact manifest source from which the host generated them. Callers
   * never receive a general-purpose mutation callback.
   */
  manifestStage?: { path: string; expectedContents: Uint8Array; contents: Uint8Array };
  /**
   * Exact host-generated bytes (normally a reviewed lockfile) to stage before
   * reconciliation. Every path must be a member of allowlistedPaths and must
   * still match expectedContents. package.json is intentionally not inferred
   * or rewritten by this API.
   */
  fileStages?: readonly {
    path: string;
    expectedContents: Uint8Array;
    contents: Uint8Array;
    /** The install must leave these staged bytes intact. */
    preserveDuringInstall?: true;
  }[];
  install: UpgradeInstallExecutor;
  /** Captures workspace inputs and HEAD before writing dependency files. */
  captureInstallInputs?: (signal?: AbortSignal) => Promise<() => Promise<InstallInputChange | undefined>>;
  verifier?: UpgradeVerifier;
  /** Defaults to rollback when omitted. */
  verificationFailureDecider?: VerificationFailureDecider;
  /**
   * Called right before any automatic restore. A message refuses the
   * restore: the files are left as they are and every one is reported as a
   * failed restore with that message. The host resolves its mutation target
   * again here, so a topology or settings change during the install never
   * lets a restore write a file the package manager no longer owns.
   */
  beforeRestore?: () => Promise<string | null>;
  /** Awaited after snapshotting and before staging or install dispatch. */
  beforeMutation?: () => Promise<{ code: string; message: string } | null>;
  signal?: AbortSignal;
}

interface SnapshotEntry {
  path: string;
  before: FileState;
}

interface SuccessfulManifestStage {
  ok: true;
  result: Extract<ManifestStageResult, { status: 'succeeded' }>;
  expected: ExpectedEntry[];
}

interface FailedManifestStage {
  ok: false;
  result: Extract<ManifestStageResult, { status: 'failed' }>;
}

interface SuccessfulExactFileStage {
  ok: true;
  result: Extract<ExactFileStageResult, { status: 'succeeded' }>;
  expected: Extract<ExpectedEntry, { expected: FileState }>;
}

interface FailedExactFileStage {
  ok: false;
  result: Extract<ExactFileStageResult, { status: 'failed' }>;
}

type ExpectedEntry =
  | { snapshot: SnapshotEntry; expected: FileState }
  | { snapshot: SnapshotEntry; captureError: string };

function cloneState(state: FileState): FileState {
  if (!state.exists) return { exists: false };
  return { exists: true, contents: Uint8Array.from(state.contents) };
}

function keptSnapshotOf(entries: readonly SnapshotEntry[]): TransactionFileSnapshot[] {
  return entries.map((entry) => ({ path: entry.path, before: cloneState(entry.before) }));
}

function statesEqual(left: FileState, right: FileState): boolean {
  if (left.exists !== right.exists) return false;
  if (!left.exists || !right.exists) return true;
  if (left.contents.byteLength !== right.contents.byteLength) return false;
  for (let index = 0; index < left.contents.byteLength; index += 1) {
    if (left.contents[index] !== right.contents[index]) return false;
  }
  return true;
}

function errorMessage(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

function cancelled(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

function stableAllowlist(paths: readonly string[]): string[] {
  const unique: string[] = [];
  const seen = new Set<string>();
  for (const path of paths) {
    if (path.length === 0 || seen.has(path)) continue;
    seen.add(path);
    unique.push(path);
  }
  return unique;
}

async function takeSnapshot(
  paths: readonly string[],
  files: UpgradeTransactionFileAdapter,
  uncertainErrors = false
): Promise<{ ok: true; entries: SnapshotEntry[] } | { ok: false; result: SnapshotResult }> {
  const entries: SnapshotEntry[] = [];
  for (const path of paths) {
    try {
      entries.push({ path, before: cloneState(await files.read(path)) });
    } catch (cause) {
      if (uncertainErrors || !isExpectedFsError(cause, 'read')) throw cause;
      return {
        ok: false,
        result: { status: 'failed', path, message: errorMessage(cause) },
      };
    }
  }
  return { ok: true, entries };
}

async function stageManifest(
  stage: NonNullable<UpgradeTransactionOptions['manifestStage']>,
  entries: readonly SnapshotEntry[],
  files: UpgradeTransactionFileAdapter,
  uncertainErrors = false
): Promise<SuccessfulManifestStage | FailedManifestStage> {
  const manifest = entries.find((entry) => entry.path === stage.path);
  if (manifest === undefined) {
    return {
      ok: false,
      result: {
        status: 'failed',
        path: stage.path,
        code: 'PATH_NOT_ALLOWLISTED',
        message: 'The staged manifest is not owned by this upgrade transaction.',
      },
    };
  }
  if (!manifest.before.exists) {
    return {
      ok: false,
      result: {
        status: 'failed',
        path: stage.path,
        code: 'MANIFEST_NOT_FOUND',
        message: 'The staged package manifest no longer exists.',
      },
    };
  }

  const expectedSource: FileState = {
    exists: true,
    contents: Uint8Array.from(stage.expectedContents),
  };
  if (!statesEqual(manifest.before, expectedSource)) {
    return {
      ok: false,
      result: {
        status: 'failed',
        path: stage.path,
        code: 'CONFLICT',
        message: 'The package manifest changed after the staged upgrade was prepared.',
      },
    };
  }

  const staged: FileState = {
    exists: true,
    contents: Uint8Array.from(stage.contents),
  };
  try {
    const result = await files.compareAndSwap(
      manifest.path,
      cloneState(expectedSource),
      cloneState(staged)
    );
    if (result === 'conflict') {
      return {
        ok: false,
        result: {
          status: 'failed',
          path: stage.path,
          code: 'CONFLICT',
          message: 'The package manifest changed after the upgrade snapshot was captured.',
        },
      };
    }
  } catch (cause) {
    if (uncertainErrors || !isExpectedFsError(cause, 'restoreRename')) throw cause;
    return {
      ok: false,
      result: {
        status: 'failed',
        path: stage.path,
        code: 'WRITE_FAILED',
        message: errorMessage(cause),
      },
    };
  }

  return {
    ok: true,
    result: { status: 'succeeded', path: stage.path },
    // Before install, the staged manifest is the only file this transaction
    // owns a mutation to. Do not touch or report conflicts for unrelated
    // allowlisted files that a developer may edit during this boundary.
    expected: [{ snapshot: manifest, expected: cloneState(staged) }],
  };
}

async function stageExactFile(
  stage: NonNullable<UpgradeTransactionOptions['fileStages']>[number],
  entries: readonly SnapshotEntry[],
  files: UpgradeTransactionFileAdapter,
  uncertainErrors = false
): Promise<SuccessfulExactFileStage | FailedExactFileStage> {
  const snapshot = entries.find((entry) => entry.path === stage.path);
  if (snapshot === undefined) {
    return {
      ok: false,
      result: {
        status: 'failed',
        path: stage.path,
        code: 'PATH_NOT_ALLOWLISTED',
        message: 'The staged file is not owned by this upgrade transaction.',
      },
    };
  }
  if (!snapshot.before.exists) {
    return {
      ok: false,
      result: {
        status: 'failed',
        path: stage.path,
        code: 'FILE_NOT_FOUND',
        message: 'The file selected for exact staging no longer exists.',
      },
    };
  }

  const expectedSource: FileState = {
    exists: true,
    contents: Uint8Array.from(stage.expectedContents),
  };
  if (!statesEqual(snapshot.before, expectedSource)) {
    return {
      ok: false,
      result: {
        status: 'failed',
        path: stage.path,
        code: 'CONFLICT',
        message: 'The file changed after the exact staged contents were prepared.',
      },
    };
  }

  const staged: FileState = {
    exists: true,
    contents: Uint8Array.from(stage.contents),
  };
  try {
    const result = await files.compareAndSwap(
      snapshot.path,
      cloneState(expectedSource),
      cloneState(staged)
    );
    if (result === 'conflict') {
      return {
        ok: false,
        result: {
          status: 'failed',
          path: stage.path,
          code: 'CONFLICT',
          message: 'The file changed after the transaction snapshot was captured.',
        },
      };
    }
  } catch (cause) {
    if (uncertainErrors || !isExpectedFsError(cause, 'restoreRename')) throw cause;
    return {
      ok: false,
      result: {
        status: 'failed',
        path: stage.path,
        code: 'WRITE_FAILED',
        message: errorMessage(cause),
      },
    };
  }

  return {
    ok: true,
    result: { status: 'succeeded', path: stage.path },
    expected: { snapshot, expected: cloneState(staged) },
  };
}

async function captureExpectedStates(
  entries: readonly SnapshotEntry[],
  files: UpgradeTransactionFileAdapter,
  uncertainErrors = false
): Promise<ExpectedEntry[]> {
  const expected: ExpectedEntry[] = [];
  for (const snapshot of entries) {
    try {
      expected.push({ snapshot, expected: cloneState(await files.read(snapshot.path)) });
    } catch (cause) {
      if (uncertainErrors || !isExpectedFsError(cause, 'read')) throw cause;
      expected.push({ snapshot, captureError: errorMessage(cause) });
    }
  }
  return expected;
}

/**
 * Host-staged files that the install must preserve keep the last bytes the
 * transaction wrote. Unchanged paths keep their snapshot bytes. Files written
 * by the package manager keep the post-install read.
 */
function withOwnedStates(
  entries: readonly ExpectedEntry[],
  owned: ReadonlyMap<string, FileState>,
  unchangedPaths: readonly string[] = []
): ExpectedEntry[] {
  return entries.map((entry) => {
    const claim = unchangedPaths.includes(entry.snapshot.path) ? entry.snapshot.before : owned.get(entry.snapshot.path);
    return claim === undefined ? entry : { snapshot: entry.snapshot, expected: cloneState(claim) };
  });
}

async function rollback(
  entries: readonly ExpectedEntry[],
  files: UpgradeTransactionFileAdapter,
  beforeRestore?: () => Promise<string | null>,
  journal?: UpgradeTransactionOptions['journal'],
  outsideInputsChanged?: () => Promise<boolean>
): Promise<RollbackResult | undefined> {
  await journal?.record('rollback', 'intent');
  const results: RollbackFileResult[] = [];
  const precheck = () => precheckRestore(entries.map(entry => ({
    path: entry.snapshot.path,
    check: async () => {
      if ('captureError' in entry) throw new Error(entry.captureError);
      return statesEqual(await files.read(entry.snapshot.path), entry.expected);
    },
  })));
  let issues = await precheck();
  if (issues.length > 0) return { status: issues.some(issue => issue.status === 'failed') ? 'failed' : 'conflict', files: issues };

  const refusal = entries.length > 0 ? await beforeRestore?.() : null;
  issues = refusal == null ? await precheck() :
    entries.map(entry => ({ path: entry.snapshot.path, status: 'failed', message: refusal }));
  if (await outsideInputsChanged?.().catch((cause: unknown) => {
    if (!isExpectedFsError(cause, 'installInputRead')) throw cause;
    return true;
  })) return undefined;
  if (issues.length > 0) return { status: issues.some(issue => issue.status === 'failed') ? 'failed' : 'conflict', files: issues };

  for (const entry of entries) {
    if ('captureError' in entry) continue;
    try {
      const result = await files.compareAndSwap(entry.snapshot.path, cloneState(entry.expected), cloneState(entry.snapshot.before));
      results.push({ path: entry.snapshot.path, status: result });
      if (result !== 'restored') break;
    } catch (cause) {
      if (!(cause instanceof RestoreFileError)) throw cause;
      results.push({ path: entry.snapshot.path, status: 'failed', message: errorMessage(cause) });
      break;
    }
  }

  // A partial restore retains its last expectations for manual recovery.
  if (results.every(result => result.status === 'restored')) await journal?.record('rollback', 'finished');
  if (results.some((result) => result.status === 'failed')) {
    return { status: 'failed', files: results };
  }
  if (results.some((result) => result.status === 'conflict')) {
    return { status: 'conflict', files: results };
  }
  return { status: 'succeeded', files: results };
}

function completionAfterRollback(result: RollbackResult): TransactionCompletion {
  return result.status === 'succeeded' ? 'rolled-back' : 'incomplete';
}

async function executeInstall(
  executor: UpgradeInstallExecutor,
  context: InstallExecutionContext
): Promise<InstallExecutionResult> {
  try {
    return await executor.execute(context);
  } catch (cause) {
    return { status: 'unknown', message: errorMessage(cause) };
  }
}

async function executeVerification(verifier: UpgradeVerifier): Promise<VerificationExecutionResult> {
  try {
    return await verifier.verify();
  } catch (cause) {
    return {
      status: 'unknown',
      checks: [],
      message: `Verification could not run: ${errorMessage(cause)}`,
    };
  }
}

async function decideAfterFailure(
  decider: VerificationFailureDecider | undefined,
  verification: Extract<VerificationResult, { status: 'failed' }>,
  signal: AbortSignal | undefined
): Promise<{ decision: VerificationFailureDecision; status: UpgradeTransactionResult['retentionDecision'] }> {
  if (decider === undefined) return { decision: 'rollback', status: 'rollback' };
  if (cancelled(signal)) return { decision: 'rollback', status: 'cancelled' };

  try {
    if (signal === undefined) {
      const decision = await decider.decide(verification, undefined);
      return { decision, status: decision };
    }

    const decision = await new Promise<VerificationFailureDecision>((resolve, reject) => {
      let settled = false;
      const finish = (value: VerificationFailureDecision): void => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      };
      const fail = (cause: unknown): void => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', onAbort);
        reject(cause);
      };
      const onAbort = (): void => finish('rollback');
      signal.addEventListener('abort', onAbort, { once: true });
      // Abort may have landed between the pre-check above and listener
      // registration; AbortSignal does not replay an already-fired event.
      if (signal.aborted) onAbort();
      decider.decide(verification, signal).then(finish, fail);
    });
    return {
      decision,
      status: cancelled(signal) ? 'cancelled' : decision,
    };
  } catch (cause) {
    throw cause;
  }
}

/** Run one complete upgrade transaction without throwing operational failures. */
async function executeTransaction(
  options: UpgradeTransactionOptions
): Promise<UpgradeTransactionResult> {
  const paths = stableAllowlist(options.allowlistedPaths);
  const notRun: Pick<UpgradeTransactionResult, 'manifestStage' | 'fileStages' | 'install' | 'verification' | 'rollback' | 'retentionDecision'> = {
    manifestStage: { status: 'not-run' },
    fileStages: [],
    install: { status: 'not-run' },
    verification: { status: 'not-run', reason: 'cancelled' },
    rollback: { status: 'not-needed' },
    retentionDecision: 'not-needed',
  };

  if (cancelled(options.signal)) {
    return {
      completion: 'not-started',
      reason: 'cancelled',
      snapshot: { status: 'not-run' },
      ...notRun,
    };
  }

  for (const path of options.unchangedPaths ?? []) {
    const message = !paths.includes(path)
      ? 'An unchanged path is not allowlisted by this upgrade transaction.'
      : options.manifestStage?.path === path || options.fileStages?.some(stage => stage.path === path)
        ? 'An unchanged path must not be staged by this upgrade transaction.'
        : null;
    if (message !== null) {
      return { completion: 'not-started', reason: 'snapshot-failed', snapshot: { status: 'failed', path, message }, ...notRun };
    }
  }

  const snapshot = await takeSnapshot(paths, options.files, options.journal !== undefined);
  if (!snapshot.ok) {
    return {
      completion: 'not-started',
      reason: 'snapshot-failed',
      snapshot: snapshot.result,
      ...notRun,
    };
  }
  const snapshotResult: SnapshotResult = { status: 'succeeded', paths };
  const refusal = await options.beforeMutation?.();
  if (refusal != null) {
    return { completion: 'not-started', reason: 'pre-mutation-refused', refusal, snapshot: snapshotResult, ...notRun };
  }

  let readInputChange: (() => Promise<InstallInputChange | undefined>) | undefined;
  try {
    readInputChange = await options.captureInstallInputs?.(options.signal);
  } catch (cause) {
    if (cause instanceof Error && cause.name === 'AbortError' && cancelled(options.signal)) {
      return { completion: 'not-started', reason: 'cancelled', snapshot: snapshotResult, ...notRun };
    }
    if (!isExpectedFsError(cause, 'installInputRead')) throw cause;
    return {
      completion: 'not-started', reason: 'pre-mutation-refused', snapshot: snapshotResult, ...notRun,
      refusal: { code: 'INSTALL_INPUTS_UNREADABLE', message: 'Packageawy could not read the project files needed to update dependencies. The update did not start.' },
    };
  }
  // Cancellation before the mutating command is a clean stop: nothing needs
  // restoration because this transaction has not changed a file yet.
  if (cancelled(options.signal)) {
    return {
      completion: 'not-started',
      reason: 'cancelled',
      snapshot: snapshotResult,
      ...notRun,
    };
  }

  let manifestStage: ManifestStageResult = { status: 'not-run' };
  // Last bytes this transaction wrote to files the install must preserve.
  const owned = new Map<string, FileState>();
  const fileStages: ExactFileStageResult[] = [];
  const expectedAfterStage: ExpectedEntry[] = [];
  const checkInstallInputs = readInputChange !== undefined || options.fileStages?.some(stage => stage.preserveDuringInstall) === true;
  let inputChange: InstallInputChange | undefined;
  let swapConflictPath: string | undefined;
  let stagedManifestPath: string | undefined;
  const inputsChanged = async (): Promise<boolean> => {
    if (!checkInstallInputs) return false;
    stagedManifestPath = undefined;
    const outsideChange = inputChange ?? await readInputChange?.();
    const paths = new Set(outsideChange?.paths);
    if (swapConflictPath !== undefined) paths.add(swapConflictPath);
    for (const entry of snapshot.entries) {
      const staged = owned.get(entry.path);
      if (staged === undefined && !options.unchangedPaths?.includes(entry.path)) continue;
      if (!statesEqual(await options.files.read(entry.path), staged ?? entry.before)) paths.add(entry.path);
      else if (entry.path === options.manifestStage?.path && staged?.exists && !statesEqual(staged, entry.before)) {
        stagedManifestPath = entry.path;
      }
    }
    if (outsideChange !== undefined || paths.size > 0) {
      inputChange = { ...outsideChange, paths: [...paths].sort() };
    }
    return inputChange !== undefined;
  };
  const retainForInputConflict = (install: InstallResult, verification: VerificationResult): UpgradeTransactionResult => ({
    completion: 'incomplete', reason: 'install-inputs-changed', snapshot: snapshotResult, manifestStage, fileStages,
    install, verification, rollback: { status: 'conflict', files: [] }, retentionDecision: 'not-needed',
    ...(inputChange === undefined ? {} : { installInputChange: inputChange }),
    ...(stagedManifestPath === undefined ? {} : { stagedManifestPath }),
    ...(install.status !== 'not-run' && install.status !== 'succeeded' && (cancelled(options.signal) || install.status === 'cancelled' ||
      (install.status === 'failed' && install.exitCode === 130)) ? { installStopped: true } : {}),
  });
  const restore = async (
    entries: readonly ExpectedEntry[],
    result: Pick<UpgradeTransactionResult, 'reason' | 'install' | 'verification' | 'retentionDecision'>
  ): Promise<UpgradeTransactionResult> => {
    const restored = await rollback(entries, options.files, options.beforeRestore, options.journal,
      checkInstallInputs ? inputsChanged : undefined);
    if (restored === undefined) return retainForInputConflict(result.install, result.verification);
    return {
      completion: completionAfterRollback(restored), snapshot: snapshotResult, manifestStage, fileStages,
      ...result, rollback: restored,
    };
  };
  if (options.manifestStage !== undefined) {
    const staged = await stageManifest(options.manifestStage, snapshot.entries, options.files, options.journal !== undefined);
    manifestStage = staged.result;
    if (!staged.ok) {
      return {
        completion: 'not-started',
        reason: 'manifest-stage-failed',
        snapshot: snapshotResult,
        manifestStage,
        fileStages,
        install: { status: 'not-run' },
        verification: { status: 'not-run', reason: 'manifest-stage-failed' },
        rollback: { status: 'not-needed' },
        retentionDecision: 'not-needed',
      };
    }
    expectedAfterStage.push(...staged.expected);
    for (const entry of staged.expected) {
      if ('expected' in entry) owned.set(entry.snapshot.path, cloneState(entry.expected));
    }
  }

  for (const fileStage of options.fileStages ?? []) {
    if (cancelled(options.signal)) break;
    const staged = await stageExactFile(fileStage, snapshot.entries, options.files, options.journal !== undefined);
    fileStages.push(staged.result);
    if (!staged.ok) {
      const result = {
        reason: 'file-stage-failed',
        install: { status: 'not-run' },
        verification: { status: 'not-run', reason: 'file-stage-failed' },
      } as const;
      if (expectedAfterStage.length > 0) return restore(expectedAfterStage, { ...result, retentionDecision: 'rollback' });
      return {
        completion: 'not-started', snapshot: snapshotResult, manifestStage, fileStages, ...result,
        rollback: { status: 'not-needed' }, retentionDecision: 'not-needed',
      };
    }
    expectedAfterStage.push(staged.expected);
    if (fileStage.preserveDuringInstall) owned.set(fileStage.path, staged.expected.expected);

    // Do not continue staging more host-generated files after cancellation.
    // Every already-staged file is still restored only through exact CAS.
    if (cancelled(options.signal)) break;
  }

  if (!cancelled(options.signal)) await options.journal?.record('install', 'intent');

  // Staging is itself a mutation boundary. If cancellation lands after a
  // successful stage, restore only through CAS against the exact staged bytes;
  // a concurrent user edit is therefore preserved as a rollback conflict.
  if (cancelled(options.signal)) {
    if (expectedAfterStage.length === 0) {
      return {
        completion: 'not-started',
        reason: 'cancelled',
        snapshot: snapshotResult,
        manifestStage,
        fileStages,
        install: { status: 'not-run' },
        verification: { status: 'not-run', reason: 'cancelled' },
        rollback: { status: 'not-needed' },
        retentionDecision: 'not-needed',
      };
    }
    return restore(expectedAfterStage, {
      reason: 'cancelled',
      install: { status: 'not-run' },
      verification: { status: 'not-run', reason: 'cancelled' },
      retentionDecision: 'rollback',
    });
  }

  // Once install starts it is always awaited. Cancellation is observed only
  // after it reaches this stable boundary, then handled by rollback.
  options.journal?.assertWritable?.();
  const install = await executeInstall(options.install, {
    inputsChanged,
    compareAndSwap: async (path, expectedState, replacement) => {
      if (path !== options.manifestStage?.path || !owned.has(path)) {
        throw new Error('The install may only restyle the manifest this transaction staged.');
      }
      const result = await options.files.compareAndSwap(path, cloneState(expectedState), cloneState(replacement));
      if (result === 'restored') owned.set(path, cloneState(replacement));
      else swapConflictPath = path;
      return result;
    },
  });
  const installed = { snapshot: snapshotResult, manifestStage, fileStages, install };
  if (install.status === 'unknown') return {
    completion: 'unknown', reason: 'unknown', ...installed,
    verification: { status: 'not-run', reason: 'unknown' }, rollback: { status: 'not-needed' }, retentionDecision: 'not-needed',
  };
  await options.journal?.record('install', 'finished');
  const keep = (
    reason: TransactionReason, verification: VerificationResult, retentionDecision: UpgradeTransactionResult['retentionDecision']
  ): UpgradeTransactionResult => ({
    completion: 'kept', reason, ...installed,
    verification, rollback: { status: 'not-needed' }, retentionDecision, keptSnapshot: keptSnapshotOf(snapshot.entries),
    ...(!checkInstallInputs ? {} : {
      recheckInstallInputs: async () => {
        const changedAfterRefresh = await inputsChanged().catch((cause: unknown) => {
          if (!isExpectedFsError(cause, 'installInputRead')) throw cause;
          return true;
        });
        return changedAfterRefresh ? retainForInputConflict(install, verification) : undefined;
      },
    }),
  });
  const captured = await captureExpectedStates(snapshot.entries, options.files, options.journal !== undefined);
  const expected = withOwnedStates(captured, owned, options.unchangedPaths);
  if (await inputsChanged()) return retainForInputConflict(install, { status: 'not-run', reason: 'install-inputs-changed' });

  if (install.status !== 'succeeded') {
    const reason = install.status === 'cancelled' || cancelled(options.signal) ? 'cancelled' : 'install-failed';
    return restore(expected, {
      reason, install, verification: { status: 'not-run', reason },
      retentionDecision: 'rollback',
    });
  }

  if (cancelled(options.signal)) {
    return restore(expected, {
      reason: 'cancelled', install, verification: { status: 'not-run', reason: 'cancelled' },
      retentionDecision: 'rollback',
    });
  }

  if (options.verifier === undefined) {
    return keep('verification-not-configured', { status: 'not-run', reason: 'not-configured' }, 'not-needed');
  }

  // Verification also reaches a stable boundary before cancellation can
  // initiate rollback, so rollback cannot race an in-flight verification.
  await options.journal?.record('verification', 'intent');
  options.journal?.assertWritable?.();
  const verification = await executeVerification(options.verifier);
  if (verification.status === 'unknown') return {
    completion: 'unknown', reason: 'unknown', ...installed,
    verification, rollback: { status: 'not-needed' }, retentionDecision: 'not-needed',
  };
  await options.journal?.record('verification', 'finished');
  if (await inputsChanged()) return retainForInputConflict(install, verification);

  if (cancelled(options.signal) || verification.status === 'cancelled') {
    return restore(expected, { reason: 'cancelled', install, verification, retentionDecision: 'rollback' });
  }

  if (verification.status === 'passed') {
    return keep('verified', verification, 'not-needed');
  }

  await options.journal?.record('decision', 'intent');
  const retention = await decideAfterFailure(
    options.verificationFailureDecider,
    verification,
    options.signal
  );
  await options.journal?.record('decision', 'finished');
  if (await inputsChanged()) return retainForInputConflict(install, verification);
  if (retention.decision === 'keep' && !cancelled(options.signal)) {
    return keep('verification-failed', verification, 'keep');
  }

  return restore(expected, {
    reason: cancelled(options.signal) ? 'cancelled' : 'verification-failed',
    install, verification,
    retentionDecision: retention.status,
  });
}

export async function runUpgradeTransaction(options: UpgradeTransactionOptions): Promise<UpgradeTransactionResult> {
  let dispatched = false;
  try {
    return await executeTransaction({ ...options, install: { execute: (context) => { dispatched = true; return options.install.execute(context); } } });
  } catch (error) {
    // Once journaled work or install dispatch begins, an exception cannot prove files are unchanged,
    // so settlement is unknown.
    if (!dispatched && options.journal === undefined) throw error;
    return { completion: 'unknown', reason: 'unknown', snapshot: { status: 'not-run' }, manifestStage: { status: 'not-run' },
      install: { status: 'unknown', message: errorMessage(error) }, verification: { status: 'not-run', reason: 'unknown' },
      rollback: { status: 'not-needed' }, retentionDecision: 'not-needed' };
  }
}
