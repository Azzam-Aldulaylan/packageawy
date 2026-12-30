/**
 * NodeHttpClient: the parts testable without a network.
 *
 * The transport itself is exercised live during development. These cover the
 * input-validation boundary, where a bad value must surface as a FetchError
 * rather than an unrelated runtime exception.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter, getEventListeners } from 'node:events';
import https from 'node:https';
import { Readable } from 'node:stream';
import { gzipSync } from 'node:zlib';

import {
  NodeHttpClient,
  FetchError,
  errorForStatus,
  MAX_RESPONSE_BYTES,
} from '../out/core/registry/http.js';
import { fetchLatest, fetchPackument, MemoryEtagStore } from '../out/core/registry/versions.js';

function mockHttps(t, nextResponse) {
  const requests = [];
  t.mock.method(https, 'request', (options, receive) => {
    requests.push(options);
    const request = new EventEmitter();
    request.setTimeout = () => request;
    request.destroy = () => request;
    request.end = () => queueMicrotask(() => receive(nextResponse()));
    return request;
  });
  return requests;
}

function response(statusCode, headers, wireBody) {
  return Object.assign(Readable.from([wireBody]), { statusCode, headers });
}

test('an undefined header value does not crash the request', async () => {
  // node:https throws ERR_HTTP_INVALID_HEADER_VALUE on an undefined value.
  // Callers build headers from optional values (a cached ETag that may not
  // exist), so empties are dropped rather than escaping the FetchError
  // contract. Reaching a network error here means it got past header
  // validation, which is the point.
  const client = new NodeHttpClient();
  await assert.rejects(
    () =>
      client.get('https://invalid.invalid/x', {
        headers: { accept: 'application/json', 'if-none-match': undefined },
        timeoutMs: 2000,
      }),
    (err) => {
      assert.ok(err instanceof FetchError, `expected FetchError, got ${err?.constructor?.name}`);
      assert.notEqual(err.code, 'BAD_URL');
      return true;
    }
  );
});

test('non-https URLs are refused', async () => {
  const client = new NodeHttpClient();
  await assert.rejects(() => client.get('http://registry.npmjs.org/react/latest'), (err) => {
    assert.equal(err.code, 'BAD_URL');
    return true;
  });
});

test('a malformed URL is a BAD_URL error', async () => {
  const client = new NodeHttpClient();
  await assert.rejects(() => client.get('not-a-url'), (err) => {
    assert.equal(err.code, 'BAD_URL');
    return true;
  });
});

test('an already-aborted signal is refused before the socket opens', async () => {
  const controller = new AbortController();
  controller.abort();
  const client = new NodeHttpClient();
  await assert.rejects(
    () => client.get('https://registry.npmjs.org/react/latest', { signal: controller.signal }),
    (err) => {
      assert.equal(err.code, 'CANCELLED');
      return true;
    }
  );
});

test('a settled request releases its shared scan-signal abort listener', async () => {
  const controller = new AbortController();
  const client = new NodeHttpClient();

  await assert.rejects(() =>
    client.get('https://invalid.invalid/listener-cleanup', {
      signal: controller.signal,
      timeoutMs: 2000,
    })
  );

  assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
});

test('status codes map to typed, correctly-retryable errors', () => {
  assert.equal(errorForStatus(404, 'u').code, 'REGISTRY_404');
  assert.equal(errorForStatus(404, 'u').retryable, false);
  assert.equal(errorForStatus(429, 'u').code, 'RATE_LIMITED');
  assert.equal(errorForStatus(503, 'u').code, 'REGISTRY_5XX');
  assert.equal(errorForStatus(503, 'u').retryable, true);
  assert.equal(errorForStatus(418, 'u').code, 'NETWORK');
});

test('the response size cap is set to something sane', () => {
  assert.equal(MAX_RESPONSE_BYTES, 10 * 1024 * 1024);
});

test('a redirect is returned without a new request when redirects are disabled', async t => {
  const requests = mockHttps(t, () => response(302, { location: 'https://other.invalid' }, Buffer.alloc(0)));
  const result = await new NodeHttpClient().get('https://invalid.invalid/catalog', { followRedirects: false });
  assert.equal(result.status, 302);
  assert.equal(requests.length, 1);
});

test('compressed and decompressed bytes have independent limits', async t => {
  const data = Buffer.alloc(1024, 'x');
  const compressed = gzipSync(data);
  mockHttps(t, () => response(200, { 'content-encoding': 'gzip' }, compressed));
  const client = new NodeHttpClient();
  const url = 'https://invalid.invalid/catalog';
  const result = await client.get(url, { maxWireBytes: compressed.length, maxResponseBytes: data.length });
  assert.equal(result.wireBytes, compressed.length);
  assert.equal(result.body.length, data.length);
  await assert.rejects(client.get(url, { maxWireBytes: compressed.length - 1 }), { code: 'TOO_LARGE' });
  await assert.rejects(client.get(url, { maxResponseBytes: data.length - 1 }), { code: 'TOO_LARGE' });
});

test('only the packument accepts a compressed document above the default unpacked limit', async t => {
  const body = JSON.stringify({
    versions: { '1.0.0': { description: 'x'.repeat(MAX_RESPONSE_BYTES) }, '2.0.0': {} },
    'dist-tags': { latest: '2.0.0' },
  });
  const compressed = gzipSync(body, { level: 1 });
  mockHttps(t, () => response(200, { 'content-encoding': 'gzip' }, compressed));
  const client = new NodeHttpClient();
  const store = new MemoryEtagStore();
  const registry = 'https://registry.example';

  assert.deepEqual(await fetchPackument(client, store, registry, 'pkg'), {
    versions: ['1.0.0', '2.0.0'], distTags: { latest: '2.0.0' },
  });
  await assert.rejects(fetchLatest(client, store, registry, 'pkg'), { code: 'TOO_LARGE' });
});

test('packuments reject more than 10 MiB on the wire', async t => {
  const bytes = 10 * 1024 * 1024;
  mockHttps(t, () => response(200, {}, Buffer.alloc(bytes + 1, ' ')));
  await assert.rejects(fetchPackument(new NodeHttpClient(), new MemoryEtagStore(), 'https://registry.example', 'pkg'), {
    code: 'TOO_LARGE', message: `response exceeded ${bytes} bytes`,
  });
});

test('packuments reject more than 64 MiB unpacked', async t => {
  const bytes = 64 * 1024 * 1024;
  const compressed = gzipSync(Buffer.alloc(bytes + 1, ' '), { level: 1 });
  mockHttps(t, () => response(200, { 'content-encoding': 'gzip' }, compressed));
  await assert.rejects(fetchPackument(new NodeHttpClient(), new MemoryEtagStore(), 'https://registry.example', 'pkg'), {
    code: 'TOO_LARGE', message: `response exceeded ${bytes} bytes`,
  });
});

// -------------------------------------------------------------------- POST

test('POST: an undefined header value does not crash the request', async () => {
  const client = new NodeHttpClient();
  await assert.rejects(
    () =>
      client.post('https://invalid.invalid/x', '{}', {
        headers: { 'content-type': 'application/json', 'if-none-match': undefined },
        timeoutMs: 2000,
      }),
    (err) => {
      assert.ok(err instanceof FetchError, `expected FetchError, got ${err?.constructor?.name}`);
      assert.notEqual(err.code, 'BAD_URL');
      return true;
    }
  );
});

test('POST: non-https URLs are refused', async () => {
  const client = new NodeHttpClient();
  await assert.rejects(() => client.post('http://registry.npmjs.org/x', '{}'), (err) => {
    assert.equal(err.code, 'BAD_URL');
    return true;
  });
});

test('POST: a malformed URL is a BAD_URL error', async () => {
  const client = new NodeHttpClient();
  await assert.rejects(() => client.post('not-a-url', '{}'), (err) => {
    assert.equal(err.code, 'BAD_URL');
    return true;
  });
});

test('POST: an already-aborted signal is refused before the socket opens', async () => {
  const controller = new AbortController();
  controller.abort();
  const client = new NodeHttpClient();
  await assert.rejects(
    () =>
      client.post('https://registry.npmjs.org/-/npm/v1/security/advisories/bulk', '{}', {
        signal: controller.signal,
      }),
    (err) => {
      assert.equal(err.code, 'CANCELLED');
      return true;
    }
  );
});

// The live round-trip against the real bulk advisories endpoint lives in
// scripts/live-checks/advisories-bulk-live.mjs (`npm run test:live`), so the
// default suite stays offline and deterministic.
