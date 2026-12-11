import { FetchError, getAtDispatch } from './http.js';
import type { HttpClient, HttpRequestOptions, HttpResponse } from './http.js';
import { DEFAULT_CONCURRENCY } from './pool.js';
import { runtimeFailureLine } from '../diagnostics.js';
import { fireAndForget } from '../fireAndForget.js';

/** One scan's metadata GET budget. Slots cover transport only, never callers. */
export function limitMetadataRequests(client: HttpClient, limit = DEFAULT_CONCURRENCY): HttpClient {
  const capacity = Math.max(1, limit);
  const queue = new Set<() => void>();
  const cancellations = new Map<AbortSignal, { callbacks: Set<() => void>; abort: () => void }>();
  let active = 0;

  // Share a listener when many queued requests use the same scan signal.
  const onAbort = (signal: AbortSignal | undefined, callback: () => void): (() => void) => {
    if (signal === undefined) return () => {};
    let group = cancellations.get(signal);
    if (group === undefined) {
      const callbacks = new Set<() => void>();
      group = { callbacks, abort: () => { for (const cancel of [...callbacks]) cancel(); } };
      cancellations.set(signal, group);
      signal.addEventListener('abort', group.abort, { once: true });
    }
    group.callbacks.add(callback);
    return () => {
      group.callbacks.delete(callback);
      if (group.callbacks.size === 0) {
        signal.removeEventListener('abort', group.abort);
        cancellations.delete(signal);
      }
    };
  };

  const get = (url: string, options?: HttpRequestOptions, onDispatch?: () => void): Promise<HttpResponse> => {
    return new Promise((resolve, reject) => {
      const signal = options?.signal;
      const cancelled = (): void => {
        queue.delete(start);
        unsubscribe();
        reject(new FetchError('CANCELLED', 'aborted before metadata request started'));
      };
      let unsubscribe = (): void => {};
      const start = (): void => {
        queue.delete(start);
        unsubscribe();
        if (signal?.aborted === true) {
          cancelled();
          return;
        }
        active += 1;
        // The request settles through resolve or reject. Only starting the
        // next queued request in `finally` can still throw. This module has
        // no host log, so that lands on the console with a safe line.
        fireAndForget((async () => {
          try {
            resolve(await (onDispatch === undefined
              ? client.get(url, options)
              : getAtDispatch(client, url, options, onDispatch)));
          } catch (cause) {
            reject(cause);
          } finally {
            active -= 1;
            const next = queue.values().next().value;
            next?.();
          }
        })(), (error) => {
          console.error(`Packageawy ${runtimeFailureLine('request-limiter', error)}`);
        });
      };
      if (signal?.aborted === true) {
        cancelled();
      } else if (active < capacity) {
        start();
      } else {
        queue.add(start);
        unsubscribe = onAbort(signal, cancelled);
      }
    });
  };
  return {
    get,
    getAtDispatch: get,
    post: (url, body, options) => client.post(url, body, options),
  };
}
