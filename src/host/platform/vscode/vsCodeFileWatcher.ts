import * as vscode from 'vscode';
import path from 'node:path';
import { isRecoveryPath } from '../../../core/workspace/scan.js';
import { exactWatchPathKey } from '../exactFileWatchIdentity.js';
import { sameExactWatchParent } from '../fileWatchRegistration.js';
import { exactFileWatchMatcher } from '../exactFileWatchMatcher.js';
import { fileWatchMatcher, type FileWatchFilter, type FileWatcher } from '../fileWatchFilter.js';
import type { ExactFileWatchEvent, ExactFileWatchRequest } from '../fileWatchRegistration.js';

/** VS Code has no refresh acknowledgement. Ready only confirms installed subscriptions. */
export function vsCodeFileWatcher(
  base: string, glob: string, listener: (event: ExactFileWatchEvent) => void,
  filter?: FileWatchFilter, exact?: ExactFileWatchRequest
): FileWatcher {
  const subscriptions: vscode.Disposable[] = [];
  const matcher = filter === undefined ? undefined : fileWatchMatcher(base, filter);
  let matchesExact = exact === undefined ? undefined : exactFileWatchMatcher(exact);
  const isBase = (file: string) => exact === undefined ? file === base :
    exactWatchPathKey(file, path, exact.caseSensitivityBySegment ?? exact.caseSensitivity)
      === exactWatchPathKey(base, path, exact.caseSensitivityBySegment ?? exact.caseSensitivity);
  let closed = false;
  const dispose = () => {
    closed = true;
    for (const subscription of subscriptions.splice(0).reverse()) subscription.dispose();
  };
  const install = (dir: string, pattern: string, baseOnly = false) => {
    const watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(vscode.Uri.file(dir), pattern));
    subscriptions.push(watcher);
    const accept = (kind: 'change' | 'create' | 'delete') => (uri: vscode.Uri) => {
      if (closed || isRecoveryPath(uri.fsPath)) return;
      if (baseOnly && (kind === 'change' || !isBase(uri.fsPath))) return;
      const event = { kind, path: uri.fsPath };
      if ((matcher?.matches(uri.fsPath, kind !== 'change') ?? true) && (matchesExact?.(event) ?? true)) listener(event);
    };
    subscriptions.push(watcher.onDidChange(accept('change')));
    subscriptions.push(watcher.onDidCreate(accept('create')));
    subscriptions.push(watcher.onDidDelete(accept('delete')));
  };
  try {
    install(base, glob);
    // The enclosing shallow subscription retains replacement of the watched base.
    // No literal filename is ever interpolated into a glob.
    if (exact !== undefined) {
      const parent = vscode.Uri.joinPath(vscode.Uri.file(base), '..').fsPath;
      if (parent !== base && path.parse(parent).root !== parent) install(parent, '*', true);
    }
    return { ready: Promise.resolve({ ready: true, stage: 'subscriptions-installed' }), dispose,
      updatePaths: (paths, replace) => matcher?.updatePaths(paths, replace),
      updateExact: async request => {
        if (closed) return { ready: false, reason: 'disposed' };
        if (exact === undefined || !sameExactWatchParent(exact, request)) return { ready: false, reason: 'rejected' };
        matchesExact = exactFileWatchMatcher(request);
        return { ready: true, stage: 'subscriptions-installed' };
      } };
  } catch {
    dispose();
    return { ready: Promise.resolve({ ready: false, reason: 'rejected' }), dispose };
  }
}
