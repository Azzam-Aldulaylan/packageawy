/**
 * HTTP transport for registry requests.
 *
 * WHY node:https AND not global fetch: this is not a style preference.
 *
 * Node's global `fetch` is undici, and undici does not use `http.globalAgent`.
 * VS Code's proxy support (`http.proxySupport`, default "override") works by
 * patching the global http/https agents via @vscode/proxy-agent. So a global
 * `fetch` call silently ignores the user's `http.proxy` setting.
 *
 * That breaks exactly the users the .npmrc registry resolution exists to serve:
 * corporate proxy and Artifactory users, who would get a table full of network
 * errors on first run. The failure is invisible outside a corporate network, so
 * it would not show up in normal testing or in a reproducible bug report.
 *
 * node:https costs no dependency, inherits VS Code's agent patching for free,
 * and still supports AbortSignal.
 *
 * Refs: nodejs/node#42814, nodejs/undici#3509.
 */

import { request } from 'node:https';
import { createGunzip, createBrotliDecompress } from 'node:zlib';
import type { Readable } from 'node:stream';
import { registryHost } from '../diagnostics.js';
import type { RegistryConnectionFailure } from '../types.js';

/** Registry responses are small. Anything larger is refused rather than buffered. */
export const MAX_RESPONSE_BYTES = 10 * 1024 * 1024;
export const DEFAULT_TIMEOUT_MS = 10_000;
const MAX_REDIRECTS = 3;
const CERTIFICATE_ERRORS: ReadonlySet<string> = new Set([
  'CERT_HAS_EXPIRED',
  'CERT_NOT_YET_VALID',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'ERR_TLS_CERT_ALTNAME_INVALID',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'UNABLE_TO_GET_ISSUER_CERT',
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
]);

export type FetchErrorCode =
  | 'NETWORK'
  | 'TIMEOUT'
  | 'TOO_LARGE'
  | 'TOO_MANY_REDIRECTS'
  | 'BAD_URL'
  | 'REGISTRY_404'
  | 'REGISTRY_AUTH_REQUIRED'
  | 'REGISTRY_5XX'
  | 'RATE_LIMITED'
  | 'PARSE_ERROR'
  | 'CANCELLED';

export class FetchError extends Error {
  readonly code: FetchErrorCode;
  readonly status?: number;
  /** Registry host for sign-in responses and connection failures. */
  readonly registryHost?: string;

  constructor(
    code: FetchErrorCode,
    message: string,
    status?: number,
    registryHost?: string,
    readonly connectionFailure?: RegistryConnectionFailure
  ) {
    super(message);
    this.name = 'FetchError';
    this.code = code;
    if (status !== undefined) this.status = status;
    if (registryHost !== undefined) this.registryHost = registryHost;
  }

  /** Whether retrying the same request could plausibly succeed. */
  get retryable(): boolean {
    return this.code === 'NETWORK' || this.code === 'TIMEOUT' || this.code === 'REGISTRY_5XX';
  }
}

export interface HttpResponse {
  status: number;
  headers: Record<string, string | undefined>;
  /** Decompressed body. Empty string on 304. */
  body: string;
  /** Bytes counted on the raw socket, before decompression. 0 on a bodyless 304. */
  wireBytes: number;
}

export interface HttpRequestOptions {
  headers?: Record<string, string>;
  signal?: AbortSignal;
  timeoutMs?: number;
  followRedirects?: boolean;
  maxWireBytes?: number;
  maxResponseBytes?: number;
}

export interface HttpClient {
  get(url: string, options?: HttpRequestOptions): Promise<HttpResponse>;
  /** Queuing clients invoke the callback after dequeue, immediately before transport. */
  getAtDispatch?(url: string, options: HttpRequestOptions | undefined, onDispatch: () => void): Promise<HttpResponse>;
  post(url: string, body: string, options?: HttpRequestOptions): Promise<HttpResponse>;
}

/** Plain transports dispatch immediately. Queueing wrappers preserve this hook. */
export function getAtDispatch(
  client: HttpClient, url: string, options: HttpRequestOptions | undefined, onDispatch: () => void
): Promise<HttpResponse> {
  if (client.getAtDispatch !== undefined) return client.getAtDispatch(url, options, onDispatch);
  onDispatch();
  return client.get(url, options);
}

function decompress(stream: Readable, encoding: string | undefined): Readable {
  if (encoding === 'gzip' || encoding === 'deflate') return stream.pipe(createGunzip());
  if (encoding === 'br') return stream.pipe(createBrotliDecompress());
  return stream;
}

function signalIsAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

/**
 * HttpClient backed by node:https.
 *
 * Redirects are followed manually so each hop's scheme can be re-validated,
 * an automatic follower would happily downgrade to http: or land on an
 * attacker-supplied host.
 */
export class NodeHttpClient implements HttpClient {
  async get(url: string, options: HttpRequestOptions = {}): Promise<HttpResponse> {
    return this.requestWithRedirects('GET', url, undefined, options);
  }

  async post(url: string, body: string, options: HttpRequestOptions = {}): Promise<HttpResponse> {
    return this.requestWithRedirects('POST', url, body, options);
  }

  private async requestWithRedirects(
    method: 'GET' | 'POST',
    url: string,
    body: string | undefined,
    options: HttpRequestOptions
  ): Promise<HttpResponse> {
    let current = url;

    for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
      const response = await this.once(method, current, body, options);

      const isRedirect =
        response.status === 301 ||
        response.status === 302 ||
        response.status === 307 ||
        response.status === 308;

      if (!isRedirect || options.followRedirects === false) return response;

      const location = response.headers['location'];
      if (location === undefined) {
        throw new FetchError('NETWORK', `redirect with no location from ${current}`);
      }
      const next = new URL(location, current);
      if (next.protocol !== 'https:') {
        throw new FetchError('BAD_URL', `refusing non-https redirect to ${next.protocol}//`);
      }
      current = next.toString();
    }

    throw new FetchError('TOO_MANY_REDIRECTS', `more than ${MAX_REDIRECTS} redirects from ${url}`);
  }

  private once(
    method: 'GET' | 'POST',
    url: string,
    body: string | undefined,
    options: HttpRequestOptions
  ): Promise<HttpResponse> {
    return new Promise<HttpResponse>((resolve, reject) => {
      let parsed: URL;
      try {
        parsed = new URL(url);
      } catch {
        reject(new FetchError('BAD_URL', `not a valid URL: ${url}`));
        return;
      }
      if (parsed.protocol !== 'https:') {
        reject(new FetchError('BAD_URL', `only https is supported, got ${parsed.protocol}`));
        return;
      }

      const signal = options.signal;
      if (signalIsAborted(signal)) {
        reject(new FetchError('CANCELLED', 'aborted before request started'));
        return;
      }

      // node:https throws a raw TypeError on an undefined header value. Callers
      // routinely build headers from optional values (a cached ETag that may
      // not exist), so drop empties here rather than crashing outside the
      // FetchError contract.
      const headers: Record<string, string> = { 'accept-encoding': 'gzip' };
      for (const [key, value] of Object.entries(options.headers ?? {})) {
        if (typeof value === 'string' && value !== '') headers[key] = value;
      }

      // Computed rather than trusted from the caller, so it always matches
      // what is actually written below.
      const bodyBuffer = body === undefined ? undefined : Buffer.from(body, 'utf8');
      if (bodyBuffer !== undefined) headers['content-length'] = String(bodyBuffer.length);

      let settled = false;
      let onAbort: (() => void) | undefined;
      const cleanupAbort = (): void => {
        if (onAbort !== undefined) signal?.removeEventListener('abort', onAbort);
      };
      const succeed = (response: HttpResponse): void => {
        if (settled) return;
        settled = true;
        cleanupAbort();
        resolve(response);
      };
      const fail = (error: FetchError): void => {
        if (settled) return;
        settled = true;
        cleanupAbort();
        reject(error);
      };

      const req = request(
        {
          protocol: parsed.protocol,
          host: parsed.hostname.replace(/^\[|\]$/g, ''),
          port: parsed.port === '' ? undefined : parsed.port,
          path: `${parsed.pathname}${parsed.search}`,
          method,
          headers,
        },
        (res) => {
          let wireBytes = 0;
          const maxWireBytes = options.maxWireBytes ?? Infinity;
          const maxResponseBytes = options.maxResponseBytes ?? MAX_RESPONSE_BYTES;
          const tooLarge = (limit: number): void => {
            fail(new FetchError('TOO_LARGE', `response exceeded ${limit} bytes`));
            req.destroy();
          };
          res.on('data', (chunk: Buffer) => {
            wireBytes += chunk.length;
            if (!settled && wireBytes > maxWireBytes) tooLarge(maxWireBytes);
          });

          const status = res.statusCode ?? 0;
          const headers: Record<string, string | undefined> = {};
          for (const [k, v] of Object.entries(res.headers)) {
            headers[k] = Array.isArray(v) ? v.join(', ') : v;
          }

          // 304 carries no body by definition. Don't wait on a decompressor
          // that will never receive bytes.
          if (status === 304) {
            res.on('error', (err: Error) => fail(new FetchError('NETWORK', err.message)));
            res.resume();
            res.on('end', () => succeed({ status, headers, body: '', wireBytes }));
            return;
          }

          const body = decompress(res, res.headers['content-encoding']);
          const chunks: Buffer[] = [];
          let total = 0;

          body.on('data', (chunk: Buffer) => {
            if (settled) return;
            total += chunk.length;
            if (total > maxResponseBytes) {
              tooLarge(maxResponseBytes);
              return;
            }
            chunks.push(chunk);
          });
          body.on('end', () => {
            if (settled) return;
            succeed({
              status,
              headers,
              body: Buffer.concat(chunks).toString('utf8'),
              wireBytes,
            });
          });
          body.on('error', (err: Error) => fail(new FetchError('NETWORK', err.message)));
          if (body !== res) res.on('error', (err: Error) => body.destroy(err));
        }
      );

      req.setTimeout(options.timeoutMs ?? DEFAULT_TIMEOUT_MS, () => {
        req.destroy();
        fail(new FetchError('TIMEOUT', `timed out after ${options.timeoutMs ?? DEFAULT_TIMEOUT_MS}ms`, undefined, registryHost(url), 'network'));
      });

      req.on('error', (err: NodeJS.ErrnoException) => {
        const reason = CERTIFICATE_ERRORS.has(err.code ?? '') ? 'certificate' : err.code === 'ECONNREFUSED' ? 'refused' : 'network';
        fail(
          signal?.aborted === true
            ? new FetchError('CANCELLED', 'aborted')
            : new FetchError('NETWORK', err.message, undefined, registryHost(url), reason)
        );
      });

      onAbort = (): void => {
        req.destroy();
        fail(new FetchError('CANCELLED', 'aborted'));
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      // One scan signal is shared by every registry call. Remove each
      // completed request's listener immediately. Otherwise a 100+ dependency
      // scan retains one listener per settled request until the whole scan is
      // collected and can trigger EventTarget listener-pressure warnings.
      req.once('close', cleanupAbort);
      // Close the small race between the pre-request check above and listener
      // registration. AbortSignal does not replay an already-fired event.
      if (signalIsAborted(signal)) {
        onAbort();
        return;
      }

      if (bodyBuffer !== undefined) req.write(bodyBuffer);
      req.end();
    });
  }
}

/** Map an unexpected HTTP status onto a typed error. */
export function errorForStatus(status: number, url: string): FetchError {
  if (status === 404) return new FetchError('REGISTRY_404', `not found: ${url}`, 404);
  if (status === 429) return new FetchError('RATE_LIMITED', `rate limited: ${url}`, 429);
  if (status >= 500) return new FetchError('REGISTRY_5XX', `server error ${status}: ${url}`, status);
  return new FetchError('NETWORK', `unexpected status ${status}: ${url}`, status);
}

/**
 * Registry metadata status mapping. Packageawy never sends registry
 * credentials, so a registry that requires sign-in answers 401 or 403. That
 * is a known, stable state rather than a transient network failure, and it
 * names only the host: the URL can carry userinfo from an .npmrc registry.
 */
export function registryErrorForStatus(status: number, url: string): FetchError {
  if (status !== 401 && status !== 403) return errorForStatus(status, url);
  const host = registryHost(url) ?? 'registry';
  return new FetchError('REGISTRY_AUTH_REQUIRED', `registry sign-in required (${status}): ${host}`, status, host);
}
