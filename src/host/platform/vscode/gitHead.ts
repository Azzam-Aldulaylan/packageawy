import * as vscode from 'vscode';

import { deepestContainingRepository, stableGitHeadIdentity } from '../../gitHeadState.js';

interface GitBranch {
  commit?: string;
  name?: string;
  upstream?: { remote?: string; name?: string };
}

interface GitRepository {
  rootUri: vscode.Uri;
  state: {
    HEAD: GitBranch | undefined;
    onDidChange(listener: () => void): vscode.Disposable;
  };
}

interface GitApi {
  repositories: readonly GitRepository[];
  onDidOpenRepository(listener: () => void): vscode.Disposable;
  onDidCloseRepository(listener: () => void): vscode.Disposable;
}

interface GitExtensionExports {
  getAPI(version: 1): GitApi;
}

/**
 * Optional adapter over VS Code's built-in Git extension. Activation,
 * disabled Git, non-repositories, and incompatible exports are all quiet
 * fallbacks. Ordinary file watchers remain independently active.
 */
export async function watchGitHead(
  projectPath: string,
  onHeadChanged: (headMoved?: boolean) => void
): Promise<vscode.Disposable | undefined> {
  try {
    const extension = vscode.extensions.getExtension<GitExtensionExports>('vscode.git');
    if (extension === undefined) return undefined;
    const exports = extension.isActive ? extension.exports : await extension.activate();
    const api = exports?.getAPI?.(1);
    if (api === undefined) return undefined;
    let repository: GitRepository | undefined;
    let subscription: vscode.Disposable | undefined;
    let disposed = false;
    const bindRepository = (notify: boolean): void => {
      if (disposed) return;
      const nextRepository = deepestContainingRepository(
        api.repositories.map((candidate) => ({ rootPath: candidate.rootUri.fsPath, value: candidate })),
        projectPath
      );
      if (nextRepository?.rootUri.fsPath === repository?.rootUri.fsPath) return;
      subscription?.dispose();
      subscription = undefined;
      repository = nextRepository;
      if (repository !== undefined) {
        const observed = repository;
        let commit = observed.state.HEAD?.commit;
        let branch = observed.state.HEAD?.name;
        let identity = stableGitHeadIdentity(observed.state.HEAD);
        let hasHead = identity !== null;
        subscription = observed.state.onDidChange(() => {
          if (disposed || repository !== observed) return;
          const nextHead = observed.state.HEAD;
          const next = stableGitHeadIdentity(nextHead);
          if (next === identity) return;
          const headMoved = hasHead && nextHead !== undefined &&
            (commit !== nextHead.commit || branch !== nextHead.name);
          if (nextHead !== undefined) {
            hasHead = true;
            commit = nextHead.commit;
            branch = nextHead.name;
          }
          identity = next;
          onHeadChanged(headMoved);
        });
      }
      // Repository discovery is asynchronous even after activate() resolves.
      // Its arrival may follow a checkout we could not observe yet.
      if (notify) onHeadChanged(false);
    };
    const opened = api.onDidOpenRepository(() => bindRepository(true));
    const closed = api.onDidCloseRepository(() => bindRepository(true));
    bindRepository(false);
    return { dispose() {
      disposed = true;
      subscription?.dispose();
      opened.dispose();
      closed.dispose();
    } };
  } catch {
    return undefined;
  }
}
