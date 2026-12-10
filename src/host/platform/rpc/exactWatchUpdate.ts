import type { ExactFileWatchRequest, FileWatchReadiness } from '../fileWatchRegistration.js';
import { sameExactWatchParent } from '../fileWatchRegistration.js';
import { CancellationTokenSource } from '../cancellation.js';
import type { CancellationToken, Disposable } from '../hostPlatform.js';
import { ErrorCodes, ResponseError } from './jsonRpc.js';
import { Methods } from './protocol.js';
import type { RpcConnection } from './rpcPlatform.js';

/** Updating identities reuses the installed parent. Each acknowledgement is bounded and cancellable. */
export function exactWatchUpdates(connection: RpcConnection, watchId: unknown, initial: ExactFileWatchRequest,
  replace: (request: ExactFileWatchRequest) => void, timeoutMs: number) {
  const pending = new Set<(reason: 'disposed' | 'disconnected') => void>();
  let closed: 'disposed' | 'disconnected' | undefined;
  return {
    close(reason: 'disposed' | 'disconnected') {
      closed = reason;
      for (const cancel of [...pending]) cancel(reason);
    },
    update(request: ExactFileWatchRequest, token?: CancellationToken): Promise<FileWatchReadiness> {
      if (closed !== undefined) return Promise.resolve({ ready: false, reason: closed });
      if (token?.isCancellationRequested) return Promise.resolve({ ready: false, reason: 'rejected' });
      if (!sameExactWatchParent(initial, request)) return Promise.resolve({ ready: false, reason: 'rejected' });
      // Local filtering expands before transport. Preparation still awaits the remote acknowledgement.
      replace(request);
      return new Promise(resolve => {
        const source = new CancellationTokenSource();
        let subscription: Disposable | undefined;
        let settled = false;
        const finish = (result: FileWatchReadiness) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          pending.delete(cancel);
          subscription?.dispose();
          try { source.cancel(); } catch { /* A closed transport cannot receive cancellation. */ }
          finally { source.dispose(); resolve(result); }
        };
        const cancel = (reason: 'disposed' | 'disconnected') => finish({ ready: false, reason });
        const timer = setTimeout(() => finish({ ready: false, reason: 'timeout' }), timeoutMs);
        timer.unref?.();
        pending.add(cancel);
        subscription = token?.onCancellationRequested(() => finish({ ready: false, reason: 'rejected' }));
        try {
          connection.sendRequest<unknown>(Methods.filesWatchExact, { watchId, exact: request }, source.token,
            { settleOnCancel: true }).then(result => finish(isWatchReadyReply(result)
              ? { ready: true, stage: 'parents-loaded' } : { ready: false, reason: 'malformed-reply' }),
          error => finish({ ready: false, reason: error instanceof ResponseError
            && error.code === ErrorCodes.WatchRegistrationTimeout ? 'timeout' : 'rejected' }));
        } catch { finish({ ready: false, reason: 'rejected' }); }
      });
    },
  };
}

export function isWatchReadyReply(result: unknown): boolean {
  return typeof result === 'object' && result !== null && !Array.isArray(result)
    && Object.keys(result).sort().join(',') === 'ready,version'
    && (result as Record<string, unknown>)['version'] === 1
    && (result as Record<string, unknown>)['ready'] === true;
}
