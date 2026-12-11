import type { HttpClient } from './http.js';
import { FetchError, getAtDispatch, registryErrorForStatus } from './http.js';
import type { EtagStore } from './versions.js';
import { prepareCacheRequest } from './cacheOrdering.js';

/**
 * Core-internal JSON GET with conditional-request support.
 *
 * On 304 the registry sends no body, so the cached copy is returned and
 * `wireBytes` stays at whatever the headers cost: the point of the ETag.
 * `recovered` identifies a corrupt cached body replaced by a fresh response.
 */
export async function getConditional(
  client: HttpClient,
  store: EtagStore,
  url: string,
  accept: string,
  signal?: AbortSignal
): Promise<{ json: Record<string, unknown>; wireBytes: number; notModified: boolean; recovered: boolean }> {
  let request = prepareCacheRequest(store, url);
  const { cached } = request;
  const headers: Record<string, string> = { accept };
  if (cached !== undefined) headers['if-none-match'] = cached.etag;

  let response = await getAtDispatch(client, url, signal === undefined ? { headers } : { headers, signal }, request.dispatch);
  let wireBytes = response.wireBytes;
  let recovered = false;

  if (response.status === 304) {
    if (cached === undefined) {
      throw new FetchError('NETWORK', `304 for ${url} with nothing cached`);
    }
    try {
      const json = parseJson(cached.body, url);
      request.refresh();
      return { json, wireBytes, notModified: true, recovered: false };
    } catch (cause) {
      if (!(cause instanceof FetchError) || cause.code !== 'PARSE_ERROR') throw cause;
    }
    // Old persisted entries may predate validation. Drop the broken body even
    // if the one unconditional recovery request fails, so it cannot poison retries.
    request.delete();
    const recoveryHeaders = { accept };
    // Recovery is unconditional, so there is no cached representation to consume.
    request = prepareCacheRequest(store);
    response = await getAtDispatch(client, url, signal === undefined
      ? { headers: recoveryHeaders }
      : { headers: recoveryHeaders, signal }, request.dispatch);
    wireBytes += response.wireBytes;
    recovered = true;
  }

  if (response.status !== 200) throw registryErrorForStatus(response.status, url);

  const json = parseJson(response.body, url);
  const etag = response.headers['etag'];
  if (etag !== undefined) request.set({ etag, body: response.body }, url);

  return { json, wireBytes, notModified: false, recovered };
}

function parseJson(body: string, url: string): Record<string, unknown> {
  let value: unknown;
  try {
    value = JSON.parse(body);
  } catch {
    throw new FetchError('PARSE_ERROR', `invalid JSON from ${url}`);
  }
  if (typeof value !== 'object' || value === null) {
    throw new FetchError('PARSE_ERROR', `unexpected JSON shape from ${url}`);
  }
  return value as Record<string, unknown>;
}
