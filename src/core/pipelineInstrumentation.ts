import type { PerformanceRecorder } from './performance/measurement.js';
import { GITHUB_ADVISORIES_API } from './advisories/githubIdentifiers.js';
import { getAtDispatch } from './registry/http.js';
import type { HttpClient, HttpRequestOptions, HttpResponse } from './registry/http.js';
import { ABBREVIATED_ACCEPT } from './registry/versions.js';
import type { EtagStore } from './registry/versions.js';

export function instrumentEtagStore(store: EtagStore, recorder: PerformanceRecorder): EtagStore {
  if (!recorder.enabled) return store;
  return {
    get(key, purpose) {
      const value = store.get(key, purpose);
      if (purpose !== 'ordering' && value !== undefined) recorder.increment('ETag cache hits');
      return value;
    },
    set(key, value) {
      store.set(key, value);
    },
    delete(key) {
      store.delete(key);
    },
  };
}

export function instrumentHttpClient(client: HttpClient, recorder: PerformanceRecorder): HttpClient {
  if (!recorder.enabled) return client;
  const get = async (url: string, options?: HttpRequestOptions, onDispatch?: () => void): Promise<HttpResponse> => {
    const isGitHubAdvisory =
      url.startsWith(`${GITHUB_ADVISORIES_API}/`) || url.startsWith(`${GITHUB_ADVISORIES_API}?`);
    recorder.increment(isGitHubAdvisory ? 'GitHub advisory requests' : 'registry requests');
    if (!isGitHubAdvisory) {
      const kind = url.endsWith('/latest') ? '/latest'
        : options?.headers?.accept === ABBREVIATED_ACCEPT ? 'packument'
        : url.endsWith('/dist-tags') ? 'dist-tags' : 'exact-version';
      recorder.increment(`${kind} requests`);
    }
    const response = await (onDispatch === undefined
      ? client.get(url, options)
      : getAtDispatch(client, url, options, onDispatch));
    recorder.increment(isGitHubAdvisory ? 'GitHub advisory response wire bytes' : 'registry response wire bytes', response.wireBytes);
    if (response.status === 304) recorder.increment('304 responses');
    return response;
  };
  return {
    get,
    getAtDispatch: get,
    async post(url, body, options) {
      recorder.increment('registry requests');
      recorder.increment('bulk advisory requests');
      recorder.increment('bulk advisory request bytes', Buffer.byteLength(body));
      const response = await client.post(url, body, options);
      recorder.increment('registry response wire bytes', response.wireBytes);
      if (response.status === 304) recorder.increment('304 responses');
      return response;
    },
  };
}
