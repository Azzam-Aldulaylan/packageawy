import { ErrorCodes, ResponseError } from './jsonRpc.js';
import { CancellationTokenSource } from '../cancellation.js';
import type { FileWatcher } from '../fileWatchFilter.js';
import type { FileWatchReadiness } from '../fileWatchRegistration.js';
import type { RpcConnection } from './rpcPlatform.js';

/** A bounded registration owns its transport request and its remote slot. */
export function registerRpcFileWatcher(
  connection: RpcConnection, params: Record<string, unknown>, remove: () => void,
  updatePaths: (paths: readonly string[], replace: boolean) => void,
  timeoutMs = 15_000
): FileWatcher & { disconnect(): void } {
  const source = new CancellationTokenSource();
  let closed = false;
  let settled = false;
  let resolve!: (result: FileWatchReadiness) => void;
  const ready = new Promise<FileWatchReadiness>(done => { resolve = done; });
  const finish = (result: FileWatchReadiness) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    source.dispose();
    resolve(result);
  };
  const unwatch = () => {
    try { connection.sendNotification('files/unwatch', { watchId: params['watchId'] }); } catch { /* Transport already closed. */ }
  };
  const close = (reason: 'disposed' | 'disconnected' | 'timeout' | 'rejected' | 'malformed-reply') => {
    if (closed) return;
    closed = true;
    remove();
    try {
      source.cancel();
      unwatch();
    } catch { /* A closed transport cannot receive cleanup. */ } finally { finish({ ready: false, reason }); }
  };
  const timer = setTimeout(() => close('timeout'), timeoutMs);
  timer.unref?.();
  // Send now so unwatch can never precede the request on the wire.
  try {
    connection.sendRequest<unknown>('files/watch', params, source.token, { settleOnCancel: true }).then(result => {
      if (closed) {
        // Defensive cleanup for transports that ignore cancellation.
        unwatch();
        return;
      }
      if (typeof result !== 'object' || result === null || Array.isArray(result)
        || Object.keys(result).sort().join(',') !== 'ready,version'
        || (result as Record<string, unknown>)['version'] !== 1
        || (result as Record<string, unknown>)['ready'] !== true) {
        close('malformed-reply');
      } else finish({ ready: true, stage: 'parents-loaded' });
    }, error => close(error instanceof ResponseError && error.code === ErrorCodes.WatchRegistrationTimeout ? 'timeout' : 'rejected'));
  } catch { close('rejected'); }
  return { ready, dispose: () => close('disposed'), disconnect: () => close('disconnected'),
    updatePaths: (paths, replace) => { if (!closed) updatePaths(paths, replace); } };
}
