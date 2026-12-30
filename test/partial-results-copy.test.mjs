/**
 * The "Showing partial results" banner: one sentence per symptom, naming the
 * actual cause, and never the same cause twice.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { buildPackageRows } from '../out/core/pipeline.js';
import { NodeHttpClient } from '../out/core/registry/http.js';
import { MemoryEtagStore } from '../out/core/registry/versions.js';
import { isScanDataAvailability } from '../out/core/validation.js';
import { partialResultsText } from '../out/host/partialResultsCopy.js';

const COMPLETE = { updates: 'complete', advisories: 'complete', unavailableUpdatePackages: [] };
const data = (overrides = {}) => ({ availability: COMPLETE, ...overrides });
const advisoriesPartial = { ...COMPLETE, advisories: 'partial' };

function assertNoDuplicateSentences(text) {
  const sentences = text.split(/(?<=\.)\s+/);
  assert.equal(new Set(sentences).size, sentences.length, `duplicate sentence in: ${text}`);
}

test('nothing missing means no banner', () => {
  assert.equal(partialResultsText(data()), null);
  assert.equal(partialResultsText(data({ availability: { ...COMPLETE, advisories: 'off' } })), null);
});

test('update checks keep their count, and sign-in registries are left to their own banner', () => {
  const availability = {
    updates: 'partial',
    advisories: 'complete',
    unavailableUpdatePackages: ['a', 'b', 'c'],
    signInRequired: [{ registryHost: 'npm.example.com', packages: ['c'] }],
  };
  assert.equal(partialResultsText(data({ availability })), '2 package update checks unavailable. See the Packageawy log for the reason.');
  assert.equal(
    partialResultsText(data({ availability: { ...availability, unavailableUpdatePackages: ['a', 'c'] } })),
    '1 package update check unavailable. See the Packageawy log for the reason.'
  );
  assert.equal(
    partialResultsText(data({ availability: { ...availability, unavailableUpdatePackages: ['c'] } })),
    null,
    'only sign-in packages: nothing for this banner'
  );
});

const httpGroup = (registryHost, ...packages) => ({ registryHost, packages });
const httpAvailability = (...insecureRegistries) => ({
  ...COMPLETE,
  updates: 'partial',
  unavailableUpdatePackages: insecureRegistries.flatMap((group) => group.packages),
  insecureRegistries,
});

test('one HTTP registry failure names the affected package and host', () => {
  const availability = httpAvailability(httpGroup('127.0.0.1', '@scope/name'));
  assert.equal(partialResultsText(data({ availability })),
    'Updates for @scope/name are unavailable. Its registry, 127.0.0.1, uses HTTP. Packageawy only connects to registries over HTTPS.');
});

test('several packages on one HTTP registry are counted together', () => {
  const availability = httpAvailability(httpGroup('npm.example.com', 'a', 'b', 'c'));
  assert.equal(partialResultsText(data({ availability })),
    'Updates for 3 packages are unavailable because their registry, npm.example.com, uses HTTP. Packageawy only connects to registries over HTTPS.');
});

test('several HTTP registries share one explanation', () => {
  const availability = httpAvailability(httpGroup('npm.example.com', 'a', 'b'), httpGroup('[::1]', 'c'));
  assert.equal(partialResultsText(data({ availability })),
    'Updates for 3 packages are unavailable because their registries use HTTP (npm.example.com, [::1]). Packageawy only connects to registries over HTTPS.');
});

test('mixed failures point to the log only for unexplained checks', () => {
  const availability = {
    ...httpAvailability(httpGroup('npm.example.com', 'a', 'b')),
    unavailableUpdatePackages: ['a', 'b', 'private', 'missing'],
    signInRequired: [{ registryHost: 'private.example.com', packages: ['private'] }],
  };
  assert.equal(partialResultsText(data({ availability })),
    'Updates for 2 packages are unavailable because their registry, npm.example.com, uses HTTP. Packageawy only connects to registries over HTTPS. 1 package update check unavailable. See the Packageawy log for the reason.');
});

test('the scan groups refused HTTP lookups by sanitized host and follows alias routing', async () => {
  const result = await buildPackageRows({
    root: '/app',
    manifestText: JSON.stringify({ dependencies: { '@scope/name': '^1.0.0', compat: 'npm:@scope/real@^1.0.0', '@other/name': '^1.0.0', other: '^1.0.0' } }),
    lockfileText: JSON.stringify({ lockfileVersion: 1, dependencies: {
      '@scope/name': { version: '1.0.0' }, compat: { version: 'npm:@scope/real@1.2.3' }, '@other/name': { version: '1.0.0' }, other: { version: '1.0.0' },
    } }),
    registry: 'http://user:secret@[2001:0db8::1]:8080/private?auth=token',
    resolvedRegistry: {
      url: 'http://user:secret@[2001:0db8::1]:8080/private?auth=token', source: 'project-npmrc',
      scoped: {
        '@scope': 'http://operator:password@NPM.example.com:8443/repository?key=credential#fragment',
        '@other': 'http://npm.example.com:443/repository',
      },
    },
    etagStore: new MemoryEtagStore(),
    publicAdvisoryCheck: false,
    httpClient: new NodeHttpClient(),
  });
  assert.equal(isScanDataAvailability(result.availability), true);
  assert.deepEqual(result.availability.insecureRegistries, [
    httpGroup('npm.example.com:8443', '@scope/name', 'compat'),
    httpGroup('npm.example.com:443', '@other/name'),
    httpGroup('[2001:db8::1]:8080', 'other'),
  ]);
  assert.equal(partialResultsText(data({ availability: result.availability })),
    'Updates for 4 packages are unavailable because their registries use HTTP (npm.example.com:8443, npm.example.com:443, [2001:db8::1]:8080). Packageawy only connects to registries over HTTPS.');
});

test('cached and webview HTTP groups accept only sanitized hosts', () => {
  for (const host of ['http://npm.example.com', 'user:secret@npm.example.com', 'npm.example.com:80',
    'npm.example.com/private', 'npm.example.com?key=token', 'npm.example.com#fragment', '[:::]', 'npm.example.com:65536']) {
    assert.equal(isScanDataAvailability(httpAvailability(httpGroup(host, 'a'))), false, host);
  }
});

test('a failed advisory fetch names its code', () => {
  assert.equal(
    partialResultsText(data({ availability: { ...COMPLETE, advisories: 'unavailable' }, advisoriesError: { code: 'NETWORK', message: 'x' } })),
    'Vulnerability data is unavailable (NETWORK).'
  );
});

test('each audit reason has its own sentence; a missing reason is a generic failure', () => {
  const audit = (reason) => partialResultsText(data({ auditUnavailable: true, auditUnavailableReason: reason, packageManager: 'npm' }));
  assert.equal(audit('npm-not-found'), 'npm was not found, so vulnerability fixes are estimated.');
  assert.equal(audit('timeout'), 'npm audit timed out, so vulnerability fixes are estimated.');
  assert.equal(audit('failed'), 'npm audit could not run, so vulnerability fixes are estimated.');
  assert.equal(audit(undefined), 'npm audit could not run, so vulnerability fixes are estimated.');
});

test('a missing npm lockfile replaces both the unknown-versions and the audit sentence', () => {
  const text = partialResultsText(
    data({
      availability: advisoriesPartial,
      auditUnavailable: true,
      auditUnavailableReason: 'no-lockfile',
      packageManager: 'npm',
      lockfileMissing: true,
    })
  );
  assert.equal(text, 'No package-lock.json found. Run npm install, then refresh.');
});

test('a missing lockfile also absorbs an audit failure recorded under another reason', () => {
  // A snapshot from before the reason existed, or npm failing first: the lockfile is still the cause.
  assert.equal(
    partialResultsText(data({ auditUnavailable: true, auditUnavailableReason: 'failed', packageManager: 'npm', lockfileMissing: true })),
    'No package-lock.json found. Run npm install, then refresh.'
  );
});

test('a no-lockfile reason alone is enough, even without the lockfile flag', () => {
  assert.equal(
    partialResultsText(data({ auditUnavailable: true, auditUnavailableReason: 'no-lockfile', packageManager: 'npm' })),
    'No package-lock.json found. Run npm install, then refresh.'
  );
});

test('pnpm without a lockfile names pnpm-lock.yaml, with no npm audit sentence', () => {
  assert.equal(
    partialResultsText(data({ availability: advisoriesPartial, packageManager: 'pnpm', lockfileMissing: true })),
    'No pnpm-lock.yaml found. Run pnpm install, then refresh.'
  );
});

test('an unknown package manager gets generic lockfile wording', () => {
  assert.equal(
    partialResultsText(data({ availability: advisoriesPartial, lockfileMissing: true })),
    'No lockfile found. Install dependencies, then refresh.'
  );
  assert.equal(
    partialResultsText(data({ availability: advisoriesPartial })),
    'Some packages are missing from the lockfile. Install dependencies, then refresh.'
  );
});

test('with a lockfile present, unknown versions point at the lockfile entries', () => {
  assert.equal(
    partialResultsText(data({ availability: advisoriesPartial, packageManager: 'npm' })),
    'Some packages are missing from package-lock.json. Run npm install, then refresh.'
  );
  assert.equal(
    partialResultsText(data({ availability: advisoriesPartial, packageManager: 'pnpm' })),
    'Some packages are missing from pnpm-lock.yaml. Run pnpm install, then refresh.'
  );
});

test('lockfile evidence alone, with nothing degraded, adds no banner', () => {
  assert.equal(partialResultsText(data({ packageManager: 'npm', lockfileMissing: true })), null);
});

test('the reported combination reads as distinct sentences in a fixed order', () => {
  const text = partialResultsText(
    data({
      availability: { updates: 'partial', advisories: 'partial', unavailableUpdatePackages: ['a', 'b'] },
      auditUnavailable: true,
      auditUnavailableReason: 'npm-not-found',
      packageManager: 'npm',
    })
  );
  assert.equal(
    text,
    '2 package update checks unavailable. See the Packageawy log for the reason. ' +
      'Some packages are missing from package-lock.json. Run npm install, then refresh. ' +
      'npm was not found, so vulnerability fixes are estimated.'
  );
});

test('no combination repeats a sentence', () => {
  const availabilities = [
    COMPLETE,
    advisoriesPartial,
    { updates: 'partial', advisories: 'partial', unavailableUpdatePackages: ['a'] },
    { updates: 'complete', advisories: 'unavailable', unavailableUpdatePackages: [] },
  ];
  for (const availability of availabilities) {
    for (const packageManager of [undefined, 'npm', 'pnpm']) {
      for (const lockfileMissing of [undefined, true]) {
        for (const reason of [undefined, 'no-lockfile', 'npm-not-found', 'timeout', 'failed']) {
          for (const auditUnavailable of [undefined, true]) {
            const text = partialResultsText(
              data({
                availability,
                packageManager,
                lockfileMissing,
                auditUnavailable,
                auditUnavailableReason: reason,
                ...(availability.advisories === 'unavailable' ? { advisoriesError: { code: 'TIMEOUT', message: 'x' } } : {}),
              })
            );
            if (text === null) continue;
            assertNoDuplicateSentences(text);
            assert.ok(text.endsWith('.'), text);
            assert.ok(!text.includes('..'), text);
          }
        }
      }
    }
  }
});
