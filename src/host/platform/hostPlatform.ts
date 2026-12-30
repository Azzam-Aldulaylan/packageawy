import type { ExactFileWatchRequest, ExactFileWatchListener } from './fileWatchRegistration.js';
/**
 * Everything src/host needs from the editor it runs in. VsCodePlatform
 * implements it on the VS Code API. Nothing here may import `vscode`.
 *
 * Files are identified by absolute file-system paths. Folder-relative paths
 * are POSIX-separated. Settings keys are relative to the `packageawy`
 * section, for example `upgrade.ignoreScripts`.
 *
 * Remote protocol. A JSON-RPC 2.0 implementation over stdio maps each member
 * as follows. "Request" expects a response. "Notification" does not.
 *
 * The synchronous members read state the client sends up front:
 * - `initialize` request from the client carries the workspace folders, the
 *   trust flag, the current settings, and both storage snapshots.
 * - `workspace/didChangeFolders`, `workspace/didChangeTrust` and
 *   `settings/didChange` notifications keep that state current.
 *   `onDidChangeSetting` fires when `settings/didChange` changes that key.
 * - `workspaceFolders`, `isWorkspaceTrusted`, `getSetting` and
 *   `workspaceState.get` / `globalState.get` answer from that copy.
 * - `workspaceState.update` / `globalState.update` update the copy and send
 *   a `storage/update` request with the scope, key and value.
 *
 * The asynchronous members map one to one:
 * - `findFiles` is a `files/find` request. It returns absolute paths.
 *   Cancelling the token sends `$/cancelRequest`.
 * - The sidecar performs `statFile`, `readFile`, and `readFileChunks` locally
 *   because it shares the client's filesystem.
 * - `watchFiles` and `watchExactFiles` use `files/watch` with a watch id and readiness.
 *   `files/didChange` carries versioned events and legacy paths. Filters run before RPC;
 *   `files/watchPaths` updates evidence paths and their membership. Disposing
 *   sends a `files/unwatch` notification.
 * - `watchGitHead` is a `git/watchHead` request with a watch id. The client
 *   answers false when the project is not in a repository it can observe,
 *   then sends `git/didChangeHead` notifications. Disposing sends
 *   `git/unwatchHead`.
 * - `withProgress` sends `progress/start`, `progress/report` and
 *   `progress/end` notifications with a progress id. The client sends
 *   `progress/cancel` when the user cancels.
 * - `showInformationMessage`, `showWarningMessage` and `showErrorMessage`
 *   are a `window/showMessage` notification with a severity.
 * - `showModalWarning` is a `window/showModal` request. It returns the chosen
 *   action or null.
 * - `showQuickPick` is a `window/showQuickPick` request with the items'
 *   labels. It returns the chosen index or null. The values stay in the
 *   sidecar. Cancelling the token sends `$/cancelRequest`.
 * - `runProcess` is a `process/start` request with a process id. The client
 *   runs the process in its own console so the user sees live output. The
 *   request fails if the process cannot start. The client then sends a
 *   `process/didExit` notification with the exit code, or null when none
 *   was observed. A late start after teardown is stopped with a
 *   `process/terminate` notification carrying that process id. Settlement sends
 *   `process/succeeded` to close a successful console, or `process/release` to
 *   release its handle while keeping the console open. `process/reveal` is a
 *   request that reveals the exact retained console and returns false if it closed.
 * - `openFile`, `openExternal` and `openSettings` are `window/openFile`,
 *   `window/openExternal` and `window/openSettings` notifications.
 * - `updateWorkspaceSetting` is a `settings/update` request with the key and
 *   value. The client stores the value for the current project only and
 *   answers null. The client then sends `settings/didChange` as for any
 *   other change. The only key the host writes is
 *   `upgrade.verificationScripts`.
 *
 * The webview channel is separate from the platform:
 * - `postMessage` is a `webview/postMessage` notification to the client.
 * - The client forwards each message from the webview as a
 *   `webview/didReceiveMessage` notification and sends `webview/didDispose`
 *   when the view closes. `reveal` is a `webview/reveal` notification.
 * - `dashboard/openManifest` from the client asks the dashboard to select
 *   the project whose package.json is at `path` ("Open in Packageawy").
 *
 * Parameter shapes are in rpc/protocol.ts. The sidecar entry point is
 * src/sidecar/main.ts.
 */

import type { FileWatchFilter, FileWatcher } from './fileWatchFilter.js';
import type { KeyValueStore } from '../../core/cache/keyValueStore.js';

export interface Disposable {
  dispose(): void;
}

export interface CancellationToken {
  readonly isCancellationRequested: boolean;
  onCancellationRequested(listener: () => void): Disposable;
}

export interface WorkspaceFolder {
  /** Stable identity. Persisted in cache keys, so it must not change between sessions. */
  readonly id: string;
  readonly name: string;
  /** Absolute path of the folder root. */
  readonly path: string;
}

export interface FileSearch {
  folder: WorkspaceFolder;
  /** Folder-relative directory to search under. Empty for the folder root. */
  dir: string;
  /** Glob relative to `dir`. */
  include: string;
  exclude: string;
  maxResults?: number;
}

export interface ProgressReporter {
  report(value: { message?: string; increment?: number }): void;
}

export interface QuickPickItem<T> {
  label: string;
  description?: string;
  detail?: string;
  value: T;
}

export interface QuickPickOptions {
  title: string;
  placeholder: string;
  matchOnDescription: boolean;
  matchOnDetail: boolean;
}

export interface ProcessRequest {
  executable: string;
  args: readonly string[];
  cwd: string;
  /** Shown as the name of the console the process runs in. */
  title: string;
  /** Groups related runs, such as one package's upgrade. */
  scope: string;
}

export interface RunningProcess {
  /** Reveals only this launch's console. False when closed or ownership was lost. */
  reveal?(): Promise<boolean>;
  /** Fires once with the exit code, or undefined when the process ended without one. */
  onDidExit(listener: (exitCode: number | undefined) => void): Disposable;
  /** Best effort. Call only after a zero exit has settled successfully, without cancellation. */
  closeAfterSuccess?(): void;
  /** Release console ownership after settlement without closing or stopping the process. */
  release?(): void;
}

/** One-based line and column. */
export interface FilePosition {
  line: number;
  column: number;
}

export interface HostPlatform {
  readonly hostKind?: 'vscode' | 'jetbrains';
  /**
   * Writes one troubleshooting line to the host's log (the Packageawy output
   * channel in VS Code, the IDE log in JetBrains). Lines must come from
   * src/core/diagnostics.ts's formatter: never raw errors, URLs or paths.
   */
  log?(line: string): void;
  /**
   * Shows the user where that log is: VS Code opens the output channel, the
   * sidecar tells the IDE to say where its log lives.
   */
  showLog?(): void;
  workspaceFolders(): readonly WorkspaceFolder[];
  isWorkspaceTrusted(): boolean;
  /**
   * `resourcePath` reads a resource-scoped setting for the folder holding
   * that path, so a multi-root workspace can set it per folder. The sidecar
   * client sends values for its one project and ignores it.
   */
  getSetting<T>(key: string, defaultValue: T, resourcePath?: string): T;
  /** Calls `listener` after the value of `key` may have changed, at any scope. */
  onDidChangeSetting(key: string, listener: () => void): Disposable;
  /** Stores `value` as the current workspace's (project's) value of `key`. Rejects when the editor refuses it. */
  updateWorkspaceSetting(key: string, value: unknown): Promise<void>;
  readonly workspaceState: KeyValueStore;
  readonly globalState: KeyValueStore;
  /**
   * Where bulky shared caches (registry responses) are kept. Hosts without
   * a separate store leave it out and `globalState` is used.
   */
  readonly cacheStore?: KeyValueStore;
  readonly kevStore?: KeyValueStore;

  findFiles(search: FileSearch, token?: CancellationToken): Promise<string[]>;
  statFile(filePath: string): Promise<{ size: number }>;
  readFile(filePath: string): Promise<Uint8Array>;
  /** Incremental local reads; the iterator closes its file when the caller stops early. */
  readFileChunks(filePath: string): AsyncIterable<Uint8Array>;
  /** Host catch-up shares the dashboard observation admission state. */
  onDidChangeObservationPending?(listener: (pending: boolean, failure?: number) => void): Disposable;
  retryObservation?(): void;
  /** Release only a terminal hold validated by a current project read. Kotlin acknowledges its generation. */
  releaseObservation?(generation: number): Promise<boolean>;
  watchExactFiles(request: ExactFileWatchRequest, listener: ExactFileWatchListener): FileWatcher;
  /** Calls `listener` when a file matching `glob` under `baseDir` is created, changed or deleted. */
  watchFiles(baseDir: string, glob: string, listener: (filePath: string) => void, filter?: FileWatchFilter): FileWatcher;
  /** Undefined when HEAD cannot be observed for `projectPath`. */
  /** False identifies an observation change without a branch or commit change. */
  watchGitHead(projectPath: string, onHeadChanged: (headMoved?: boolean) => void): Promise<Disposable | undefined>;

  /** Shows cancellable progress while `task` runs. */
  withProgress<T>(title: string, task: (progress: ProgressReporter, token: CancellationToken) => Promise<T>): Promise<T>;
  showInformationMessage(message: string): void;
  showWarningMessage(message: string): void;
  showErrorMessage(message: string): void;
  /** Resolves to the chosen action, or undefined when dismissed. */
  showModalWarning(message: string, detail: string, actions: readonly string[]): Promise<string | undefined>;
  /** Resolves to the chosen item's value, or undefined when dismissed. */
  showQuickPick<T>(
    items: readonly QuickPickItem<T>[],
    options: QuickPickOptions,
    token?: CancellationToken
  ): Promise<T | undefined>;

  /** Starts the process where the user can watch its output. Rejects when it cannot start. */
  runProcess(request: ProcessRequest): Promise<RunningProcess>;
  /** Opens the file, placing the cursor at `position` when given. */
  openFile(filePath: string, position?: FilePosition): void;
  openExternal(url: string): void;
  /**
   * Opens the Settings editor at `key`. With `resourcePath`, a host may open
   * the scope whose value applies to that path.
   */
  openSettings(key: string, resourcePath?: string): void;
}

/** The dashboard's message channel to the webview. */
export interface WebviewChannel {
  /** True means posted to the transport. It is not a render acknowledgement. */
  postMessage(message: unknown): boolean | PromiseLike<boolean>;
  onDidReceiveMessage(listener: (message: unknown) => void): Disposable;
  onDidDispose(listener: () => void): Disposable;
  reveal(): void;
}
