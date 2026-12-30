import { FetchError, getAtDispatch, type HttpClient } from './http.js';
import type { EtagStore } from './versions.js';

/** One scan's boundary around shared state and potentially uncooperative HTTP.
 * Always use the owning scan's signal, even if a consumer omits its request signal.
 * No endpoint-specific cache policy may bypass this fence. */
export function scanResources(httpClient: HttpClient, etagStore: EtagStore, signal?: AbortSignal): {
  httpClient: HttpClient;
  etagStore: EtagStore;
} {
  if (signal === undefined) return { httpClient, etagStore };
  const check = (): void => {
    if (signal.aborted) throw new FetchError('CANCELLED', 'Registry scan was cancelled.');
  };
  const complete = async <T>(request: () => Promise<T>): Promise<T> => {
    check();
    try { return await request(); }
    // Reject both fulfilled and rejected late transports before consumers can
    // inspect their response, recover a corrupt entry, or start more requests.
    finally { check(); }
  };
  return {
    httpClient: {
      get: (url, options) => complete(() => httpClient.get(url, options)),
      getAtDispatch: (url, options, onDispatch) => complete(() => getAtDispatch(httpClient, url, options, onDispatch)),
      post: (url, body, options) => complete(() => httpClient.post(url, body, options)),
    },
    etagStore: {
      get(key, purpose) { check(); return etagStore.get(key, purpose); },
      set(key, value) { check(); etagStore.set(key, value); },
      delete(key) { check(); etagStore.delete(key); },
    },
  };
}
