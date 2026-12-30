import { waitForUser } from '../../requestContext.js';
import { randomUUID } from 'node:crypto';
import { registerRpcFileWatcher } from './rpcFileWatcher.js';
import { pathWatchListener } from './pathWatchListener.js';
import { validateWatchId } from './fileWatchValidation.js';
import { exactFileWatchMatcher } from '../exactFileWatchMatcher.js';
import type { ExactFileWatchEvent, ExactFileWatchRequest, ExactFileWatchListener } from '../fileWatchRegistration.js';
import { fileWatchMatcher, type FileWatchFilter, type FileWatcher } from '../fileWatchFilter.js';
/** HostPlatform over the sidecar's JSON-RPC connection. See ../hostPlatform.ts for the protocol. */

import { isRecoveryPath } from '../../../core/workspace/scan.js';
import { readFile, stat } from 'node:fs/promises';
import { readFileChunks } from '../fileChunks.js';
import { FileKeyValueStore } from '../fileKeyValueStore.js';

import type { KeyValueStore } from '../../../core/cache/keyValueStore.js';
import { SIDECAR_SHOW_LOG_TEXT } from '../../../core/diagnostics.js';
import { CancellationTokenSource } from '../cancellation.js';
import type {
  CancellationToken,
  Disposable,
  FilePosition,
  FileSearch,
  HostPlatform,
  ProcessRequest,
  ProgressReporter,
  QuickPickItem,
  QuickPickOptions,
  RunningProcess,
  WorkspaceFolder,
} from '../hostPlatform.js';
import { ErrorCodes, ResponseError } from './jsonRpc.js';
import type { JsonRpcConnection } from './jsonRpc.js';
import type {
  FilesFindParams,
  InitializeParams,
  OpenFileParams,
  ProcessStartParams,
  ShowMessageParams,
  ShowModalParams,
  SettingsUpdateParams,
  ShowQuickPickParams,
  StorageSnapshot,
  StorageUpdateParams,
} from './protocol.js';
import { Methods } from './protocol.js';
import {
  parseDidChangeFolders,
  parseDidChangeSettings,
  parseDidChangeTrust,
  parseFileDidChange,
  parseIdParam,
  parseProcessDidExit,
  validateProcessId,
} from './validation.js';

/** The connection surface RpcPlatform uses. JsonRpcConnection satisfies it. */
export type RpcConnection = Pick<JsonRpcConnection, 'sendRequest' | 'sendNotification' | 'onNotification'> & Partial<Pick<JsonRpcConnection, 'onClose'>>;

type Log = (message: string) => void;
const OBSERVATION_RELEASE_TIMEOUT_MS = 5_000;
const OBSERVATION_RECOVERY_DELAYS_MS = [1_000, 2_000] as const;

/** A local copy of one storage scope. Updates are written through to the client. */
class RpcStore implements KeyValueStore {
  private readonly values: Map<string, unknown>;

  constructor(
    private readonly connection: RpcConnection,
    private readonly scope: StorageUpdateParams['scope'],
    snapshot: StorageSnapshot
  ) {
    this.values = new Map(Object.entries(snapshot));
  }

  get(key: string): unknown {
    return this.values.get(key);
  }

  async update(key: string, value: unknown): Promise<void> {
    if (value === undefined) this.values.delete(key);
    else this.values.set(key, value);
    const params: StorageUpdateParams = value === undefined ? { scope: this.scope, key } : { scope: this.scope, key, value };
    await this.connection.sendRequest(Methods.storageUpdate, params);
  }
}

interface ProcessState {
  exited: boolean;
  exitCode: number | undefined;
  listeners: Set<(exitCode: number | undefined) => void>;
}

function isCancelled(error: unknown): boolean {
  return error instanceof ResponseError && error.code === ErrorCodes.RequestCancelled;
}

function callSoon(listener: () => void): Disposable {
  const handle = setTimeout(listener, 0);
  return { dispose: () => clearTimeout(handle) };
}

export class RpcPlatform implements HostPlatform {
  private readonly openPrompts = new Map<string, () => void>();
  onDidChangeObservationPending(listener: (pending: boolean, failure?: number) => void): Disposable {
    this.observationListeners.add(listener);
    listener(this.observationPending, this.observationFailure);
    return { dispose: () => this.observationListeners.delete(listener) };
  }

  async releaseObservation(generation: number): Promise<boolean> {
    if (this.disposed || this.observationFailure !== generation) return false;
    if (!this.observationPending) return true;
    if (this.observationRelease !== undefined) return this.observationRelease.result;
    const source = new CancellationTokenSource();
    let timer: NodeJS.Timeout | undefined;
    const deadline = new Promise<boolean>(resolve => {
      timer = setTimeout(() => {
        if (this.disposed || this.observationFailure !== generation || !this.observationPending) {
          resolve(false);
          return;
        }
        if (this.observationReleaseNotified) {
          resolve(this.acknowledgeObservationRelease(generation));
          this.cancelObservationRelease();
          return;
        }
        resolve(false);
        this.observationReleaseTimedOut = true;
        this.scheduleObservationRecovery(generation);
      }, OBSERVATION_RELEASE_TIMEOUT_MS);
    });
    // The caller has a deadline. Keep one reply eligible until this generation settles or ends.
    const reply = this.connection.sendRequest(Methods.filesReleaseObservation, { generation }, source.token, { settleOnCancel: true })
      .then(
        confirmed => confirmed === true ? this.acknowledgeObservationRelease(generation) : deadline,
        () => source.token.isCancellationRequested ? false : deadline,
      ).finally(() => {
        if (this.observationRelease?.source === source) this.cancelObservationRelease();
      });
    const result = Promise.race([reply, deadline, this.teardown.then(() => false)]).finally(() => clearTimeout(timer));
    this.observationRelease = { source, result };
    return result;
  }

  private acknowledgeObservationRelease(generation: number): boolean {
    if (this.disposed || this.observationFailure !== generation) return false;
    if (this.observationPending) {
      this.observationPending = false;
      this.resetObservationRecovery();
      for (const listener of this.observationListeners) listener(false, generation);
    }
    return true;
  }

  private cancelObservationRelease(): void {
    const release = this.observationRelease;
    if (release === undefined) return;
    this.observationRelease = undefined;
    release.source.cancel();
    release.source.dispose();
  }

  private scheduleObservationRecovery(generation: number): void {
    const delay = OBSERVATION_RECOVERY_DELAYS_MS[this.observationRecoveryAttempts];
    if (this.observationRecoveryTimer !== undefined || delay === undefined) return;
    this.observationRecoveryTimer = setTimeout(() => {
      this.observationRecoveryTimer = undefined;
      if (this.disposed || this.observationFailure !== generation || !this.observationPending) return;
      this.observationRecoveryAttempts++;
      this.connection.sendNotification(Methods.filesRetryObservation, {});
    }, delay);
  }

  private resetObservationRecovery(): void {
    this.observationRecoveryAttempts = 0;
    clearTimeout(this.observationRecoveryTimer);
    this.observationRecoveryTimer = undefined;
  }

  retryObservation(): void {
    if (this.disposed) return;
    this.observationRecoveryAttempts = 0;
    if (this.observationRecoveryTimer === undefined) this.connection.sendNotification(Methods.filesRetryObservation, {});
  }

  readFileChunks = readFileChunks;
  readonly hostKind = 'jetbrains';
  readonly workspaceState: KeyValueStore;
  readonly globalState: KeyValueStore;
  readonly kevStore?: KeyValueStore;

  private folders: readonly WorkspaceFolder[];
  private trusted: boolean;
  private settings: Record<string, unknown>;
  private nextId = 1;
  private disposed = false;
  private resolveTeardown: () => void = () => undefined;
  private readonly teardown = new Promise<void>((resolve) => { this.resolveTeardown = resolve; });
  private readonly fileWatches = new Map<number, (event: ExactFileWatchEvent, seen: Set<string>, isActive: () => boolean) => void>();
  private readonly fileRegistrations = new Map<number, ReturnType<typeof registerRpcFileWatcher>>();
  private observationPending = false;
  private observationGeneration = -1;
  private observationFailure: number | undefined;
  private observationRelease: { source: CancellationTokenSource; result: Promise<boolean> } | undefined;
  private observationReleaseTimedOut = false;
  private observationReleaseNotified = false;
  private observationRecoveryTimer: NodeJS.Timeout | undefined;
  private observationRecoveryAttempts = 0;
  private readonly observationListeners = new Set<(pending: boolean, failure?: number) => void>();
  private readonly headWatches = new Map<number, () => void>();
  private readonly progress = new Map<number, CancellationTokenSource>();
  private readonly processes = new Map<number, ProcessState>();
  private readonly settingListeners = new Set<{ key: string; listener: () => void }>();

  /** Troubleshooting lines go to the sidecar's stderr, which the IDE forwards to its log. */
  log(line: string): void {
    this.writeLog(line);
  }

  constructor(
    private readonly connection: RpcConnection,
    init: InitializeParams,
    private readonly writeLog: Log = () => undefined
  ) {
    connection.onNotification(Methods.promptOpened, params => {
      if (params === null || typeof params !== 'object' || !('promptId' in params) || typeof params.promptId !== 'string') return;
      const opened = this.openPrompts.get(params.promptId);
      this.openPrompts.delete(params.promptId);
      opened?.();
    });
    connection.onClose?.(() => {
      for (const watch of this.fileRegistrations.values()) watch.disconnect();
      this.dispose();
    });
    this.folders = init.workspaceFolders;
    if (init.cacheDirectory !== undefined) this.kevStore = new FileKeyValueStore(init.cacheDirectory);
    this.trusted = init.isWorkspaceTrusted;
    this.settings = { ...init.settings };
    this.workspaceState = new RpcStore(connection, 'workspace', init.workspaceState);
    this.globalState = new RpcStore(connection, 'global', init.globalState);

    connection.onNotification(Methods.didChangeFolders, (params) => {
      this.folders = parseDidChangeFolders(params).workspaceFolders;
    });
    connection.onNotification(Methods.didChangeTrust, (params) => {
      this.trusted = parseDidChangeTrust(params).isWorkspaceTrusted;
    });
    connection.onNotification(Methods.didChangeSettings, (params) => {
      const previous = this.settings;
      this.settings = { ...parseDidChangeSettings(params).settings };
      for (const entry of [...this.settingListeners]) {
        if (JSON.stringify(previous[entry.key]) !== JSON.stringify(this.settings[entry.key])) entry.listener();
      }
    });
    connection.onNotification(Methods.filesObservationPending, (params) => {
      if (this.disposed) return;
      if (params === null || typeof params !== 'object' || !('pending' in params) || typeof params.pending !== 'boolean') return;
      const { generation = 0, terminal = false } = params as { generation?: number; terminal?: boolean };
      if (!Number.isSafeInteger(generation) || generation < 0 || generation < this.observationGeneration || typeof terminal !== 'boolean' ||
          (terminal && !params.pending) ||
          Object.keys(params).some(key => !['pending', 'generation', 'terminal'].includes(key))) return;
      const sameGeneration = generation === this.observationGeneration;
      if (sameGeneration && this.observationFailure !== undefined) {
        // Prefer the ordered reply and retain the notification as fallback.
        if (!params.pending) {
          this.observationReleaseNotified = true;
          if (this.observationReleaseTimedOut) {
            this.acknowledgeObservationRelease(generation);
            this.cancelObservationRelease();
          }
        }
        return;
      }
      this.observationGeneration = generation;
      this.observationPending = params.pending;
      this.observationFailure = terminal ? generation : undefined;
      if (!sameGeneration) {
        this.observationReleaseTimedOut = false;
        this.observationReleaseNotified = false;
        clearTimeout(this.observationRecoveryTimer);
        this.observationRecoveryTimer = undefined;
        this.cancelObservationRelease();
      }
      if (!params.pending) this.resetObservationRecovery();
      for (const listener of this.observationListeners) listener(params.pending, this.observationFailure);
    });
    connection.onNotification(Methods.filesDidChange, (params) => {
      const { watchId, events } = parseFileDidChange(params);
      const seen = new Set<string>();
      for (const event of events) {
        if (!isRecoveryPath(event.path) || ('oldPath' in event && !isRecoveryPath(event.oldPath))) {
          const listener = this.fileWatches.get(watchId);
          listener?.(event, seen, () => this.fileWatches.get(watchId) === listener);
        }
      }
    });
    connection.onNotification(Methods.gitDidChangeHead, (params) => {
      this.headWatches.get(parseIdParam(params, 'watchId'))?.();
    });
    connection.onNotification(Methods.progressCancel, (params) => {
      this.progress.get(parseIdParam(params, 'progressId'))?.cancel();
    });
    connection.onNotification(Methods.processDidExit, (params) => {
      const { processId, exitCode } = parseProcessDidExit(params);
      const state = this.processes.get(processId);
      if (state === undefined) return;
      this.processes.delete(processId);
      state.exited = true;
      state.exitCode = exitCode ?? undefined;
      const listeners = [...state.listeners];
      state.listeners.clear();
      for (const listener of listeners) listener(state.exitCode);
    });
  }

  workspaceFolders(): readonly WorkspaceFolder[] {
    return this.folders;
  }

  isWorkspaceTrusted(): boolean {
    return this.trusted;
  }

  getSetting<T>(key: string, defaultValue: T): T {
    const value = this.settings[key];
    if (value === undefined || value === null) return defaultValue;
    // A value of the wrong type falls back to the default. `0` must never turn ignoreScripts off.
    if (Array.isArray(defaultValue) !== Array.isArray(value) || typeof value !== typeof defaultValue) return defaultValue;
    return value as T;
  }

  onDidChangeSetting(key: string, listener: () => void): Disposable {
    const entry = { key, listener };
    this.settingListeners.add(entry);
    return {
      dispose: () => {
        this.settingListeners.delete(entry);
      },
    };
  }

  async updateWorkspaceSetting(key: string, value: unknown): Promise<void> {
    const params: SettingsUpdateParams = { key, value };
    const result = await this.connection.sendRequest<unknown>(Methods.settingsUpdate, params);
    if (result !== null && result !== undefined) throw new Error('settings/update returned an invalid result');
    // The client follows up with settings/didChange. Keep the local copy
    // current now so a read right after this resolves sees the new value.
    this.settings = { ...this.settings, [key]: value };
  }

  async findFiles(search: FileSearch, token?: CancellationToken): Promise<string[]> {
    if (token?.isCancellationRequested) return [];
    const params: FilesFindParams = {
      folder: { id: search.folder.id, name: search.folder.name, path: search.folder.path },
      dir: search.dir,
      include: search.include,
      exclude: search.exclude,
      ...(search.maxResults === undefined ? {} : { maxResults: search.maxResults }),
    };
    try {
      const result = await this.connection.sendRequest<unknown>(Methods.filesFind, params, token);
      if (!Array.isArray(result) || !result.every((item) => typeof item === 'string')) {
        throw new Error('files/find returned an invalid result');
      }
      // Like VS Code, a cancelled search resolves with no results.
      if (token?.isCancellationRequested) return [];
      return search.maxResults === undefined ? result : result.slice(0, search.maxResults);
    } catch (error) {
      if (isCancelled(error)) return [];
      throw error;
    }
  }

  async statFile(filePath: string): Promise<{ size: number }> {
    const info = await stat(filePath);
    return { size: info.size };
  }

  async readFile(filePath: string): Promise<Uint8Array> {
    return readFile(filePath);
  }

  watchFiles(baseDir: string, glob: string, listener: (filePath: string) => void, filter?: FileWatchFilter): FileWatcher {
    const matcher = filter === undefined ? undefined : fileWatchMatcher(baseDir, filter);
    return this.registerFiles({ baseDir, glob, ...(filter === undefined ? {} : { filter }) },
      pathWatchListener(baseDir, glob, listener, (file, structural) => matcher?.matches(file, structural) ?? true),
      (paths, replace) => matcher?.updatePaths(paths, replace));
  }

  watchExactFiles(request: ExactFileWatchRequest, listener: ExactFileWatchListener): FileWatcher {
    let matches = exactFileWatchMatcher(request);
    return this.registerFiles({ baseDir: request.parent, glob: '*', exact: request, eventVersion: 1 },
      event => { if (matches(event)) listener(event); }, undefined,
      next => { matches = exactFileWatchMatcher(next); });
  }

  private registerFiles(params: Record<string, unknown>, listener: (event: ExactFileWatchEvent, seen: Set<string>, isActive: () => boolean) => void,
    update: (paths: readonly string[], replace: boolean) => void = () => undefined,
    replaceExact?: (request: ExactFileWatchRequest) => void): FileWatcher {
    if (this.disposed) return { ready: Promise.resolve({ ready: false, reason: 'disposed' }), dispose() {} };
    const watchId = validateWatchId(this.nextId++);
    this.fileWatches.set(watchId, listener);
    let removed = false;
    const watcher = registerRpcFileWatcher(this.connection, { ...params, watchId, eventVersion: 1 }, () => {
      removed = true;
      this.fileWatches.delete(watchId);
      this.fileRegistrations.delete(watchId);
    }, (paths, replace) => {
      update(paths, replace);
      this.connection.sendNotification(Methods.filesWatchPaths, { watchId, paths, replace });
    }, 15_000, replaceExact);
    if (!removed) this.fileRegistrations.set(watchId, watcher);
    watcher.ready.then(result => { if (!result.ready) this.writeLog(`files/watch ${result.reason}`); }).catch(() => undefined);
    if (this.disposed) watcher.dispose();
    return watcher;
  }

  async watchGitHead(projectPath: string, onHeadChanged: () => void): Promise<Disposable | undefined> {
    const watchId = this.nextId++;
    this.headWatches.set(watchId, onHeadChanged);
    let observed: unknown;
    try {
      observed = await this.connection.sendRequest<unknown>(Methods.gitWatchHead, { watchId, projectPath });
    } catch {
      observed = false;
    }
    if (observed !== true) {
      this.headWatches.delete(watchId);
      return undefined;
    }
    return {
      dispose: () => {
        if (!this.headWatches.delete(watchId)) return;
        this.connection.sendNotification(Methods.gitUnwatchHead, { watchId });
      },
    };
  }

  async withProgress<T>(
    title: string,
    task: (progress: ProgressReporter, token: CancellationToken) => Promise<T>
  ): Promise<T> {
    const progressId = this.nextId++;
    const source = new CancellationTokenSource();
    this.progress.set(progressId, source);
    this.connection.sendNotification(Methods.progressStart, { progressId, title, cancellable: true });
    const reporter: ProgressReporter = {
      report: (value) => {
        this.connection.sendNotification(Methods.progressReport, {
          progressId,
          ...(value.message === undefined ? {} : { message: value.message }),
          ...(value.increment === undefined ? {} : { increment: value.increment }),
        });
      },
    };
    try {
      return await task(reporter, source.token);
    } finally {
      this.progress.delete(progressId);
      source.dispose();
      this.connection.sendNotification(Methods.progressEnd, { progressId });
    }
  }

  /** The sidecar cannot open the IDE log, so the IDE says where it is. No Kotlin change is needed. */
  showLog(): void {
    this.showMessage('info', SIDECAR_SHOW_LOG_TEXT);
  }

  showInformationMessage(message: string): void {
    this.showMessage('info', message);
  }

  showWarningMessage(message: string): void {
    this.showMessage('warning', message);
  }

  showErrorMessage(message: string): void {
    this.showMessage('error', message);
  }

  async showModalWarning(message: string, detail: string, actions: readonly string[]): Promise<string | undefined> {
    const params: ShowModalParams = { message, detail, actions: [...actions] };
    // This modal API has no open confirmation, so normal display deadlines apply.
    const choice = await this.connection.sendRequest<unknown>(Methods.showModal, params);
    // Only an action we offered counts as a choice.
    return typeof choice === 'string' && actions.includes(choice) ? choice : undefined;
  }

  async showQuickPick<T>(
    items: readonly QuickPickItem<T>[],
    options: QuickPickOptions,
    token?: CancellationToken
  ): Promise<T | undefined> {
    if (token?.isCancellationRequested) return undefined;
    const params: ShowQuickPickParams = {
      items: items.map((item) => ({
        label: item.label,
        ...(item.description === undefined ? {} : { description: item.description }),
        ...(item.detail === undefined ? {} : { detail: item.detail }),
      })),
      options: {
        title: options.title,
        placeholder: options.placeholder,
        matchOnDescription: options.matchOnDescription,
        matchOnDetail: options.matchOnDetail,
      },
    };
    let index: unknown;
    const promptId = randomUUID();
    try {
      index = await waitForUser('picker', opened => {
        this.openPrompts.set(promptId, opened);
        return this.connection.sendRequest<unknown>(Methods.showQuickPick, { ...params, promptId }, token);
      });
    } catch (error) {
      if (isCancelled(error)) return undefined;
      throw error;
    } finally {
      this.openPrompts.delete(promptId);
    }
    if (token?.isCancellationRequested) return undefined;
    if (typeof index !== 'number' || !Number.isInteger(index)) return undefined;
    return items[index]?.value;
  }

  async runProcess(request: ProcessRequest): Promise<RunningProcess> {
    if (this.disposed) throw new Error('The platform is disposed.');
    const processId = validateProcessId(this.nextId++);
    const state: ProcessState = { exited: false, exitCode: undefined, listeners: new Set() };
    // Registered before the request so an early exit is not lost.
    this.processes.set(processId, state);
    const params: ProcessStartParams = {
      processId,
      executable: request.executable,
      args: [...request.args],
      cwd: request.cwd,
      title: request.title,
      scope: request.scope,
    };
    try {
      // A missing start response must not prevent teardown from reporting
      // lost observation. Keep handling late replies to stop orphaned work.
      await Promise.race([
        this.connection.sendRequest(Methods.processStart, params).then(() => {
          if (this.disposed) this.connection.sendNotification(Methods.processTerminate, { processId });
        }),
        this.teardown,
      ]);
    } catch (error) {
      this.processes.delete(processId);
      if (!this.disposed) throw error;
    }
    if (this.disposed) {
      state.exited = true;
      state.exitCode = undefined;
    }
    let closeRequested = false;
    return {
      reveal: async () => !this.disposed && !closeRequested && await this.connection.sendRequest(Methods.processReveal, { processId }) === true,
      release: () => {
        if (this.disposed || closeRequested) return;
        closeRequested = true;
        this.connection.sendNotification(Methods.processRelease, { processId });
      },
      closeAfterSuccess: () => {
        if (this.disposed || closeRequested || !state.exited || state.exitCode !== 0) return;
        closeRequested = true;
        this.connection.sendNotification(Methods.processSucceeded, { processId });
      },
      onDidExit: (listener) => {
        if (state.exited) return callSoon(() => listener(state.exitCode));
        state.listeners.add(listener);
        return { dispose: () => state.listeners.delete(listener) };
      },
    };
  }

  dispose(): void {
    this.disposed = true;
    this.resetObservationRecovery();
    this.observationListeners.clear();
    this.cancelObservationRelease();
    for (const watch of this.fileRegistrations.values()) watch.dispose();
    this.resolveTeardown();
    for (const state of this.processes.values()) {
      state.exited = true; state.exitCode = undefined;
      for (const listener of [...state.listeners]) listener(undefined);
      state.listeners.clear();
    }
    this.processes.clear();
  }

  openFile(filePath: string, position?: FilePosition): void {
    const params: OpenFileParams =
      position === undefined ? { path: filePath } : { path: filePath, position: { line: position.line, column: position.column } };
    this.connection.sendNotification(Methods.openFile, params);
  }

  openExternal(url: string): void {
    this.connection.sendNotification(Methods.openExternal, { url });
  }

  openSettings(key: string): void {
    this.connection.sendNotification(Methods.openSettings, { key });
  }

  private showMessage(severity: ShowMessageParams['severity'], message: string): void {
    const params: ShowMessageParams = { severity, message };
    this.connection.sendNotification(Methods.showMessage, params);
  }
}
