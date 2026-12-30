import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import https from 'node:https';
import { syncBuiltinESMExports } from 'node:module';
import { test } from 'node:test';
import { isPersistedProjectCache } from '../out/core/cache/schema.js';
import { computeSourceFingerprint } from '../out/core/cache/sourceFingerprint.js';
import { buildPackageRows } from '../out/core/pipeline.js';
import { NodeHttpClient } from '../out/core/registry/http.js';
import { resolveRegistry } from '../out/core/registry/npmrc.js';
import { MemoryEtagStore } from '../out/core/registry/versions.js';
import { isScanDataAvailability } from '../out/core/validation.js';
import { toDashboardData } from '../out/host/dashboardData.js';
import { partialResultsText } from '../out/host/partialResultsCopy.js';
import { isHostToWebviewMessage } from '../out/host/webviewProtocol.js';

const project = { id: 'app', label: 'App', manifestPath: 'package.json' };
const buildInfo = { extensionVersion: '1.1.0', builtAt: '2026-12-15T00:00:00.000Z' };
const certificateText = 'Packageawy could not verify the HTTPS certificate for registry.example:8443.';
const cafileText = "Its update checks do not use npm's cafile setting.";

test('registry transport reasons survive a scan and cache replay with safe hosts', async t => {
  const failures = { 8443: 'SELF_SIGNED_CERT_IN_CHAIN', 8444: 'ECONNREFUSED', 8445: 'ENOTFOUND' };
  const originalRequest = https.request;
  https.request = ({ port }, onResponse) => {
    const request = new EventEmitter();
    request.setTimeout = () => {};
    request.end = () => queueMicrotask(() => {
      if (port in failures) {
        request.emit('error', Object.assign(new Error('private request details'), { code: failures[port] }));
      } else {
        const response = new EventEmitter();
        response.statusCode = 500;
        response.headers = {};
        onResponse(response);
        response.emit('end');
      }
    });
    return request;
  };
  syncBuiltinESMExports();
  t.after(() => { https.request = originalRequest; syncBuiltinESMExports(); });

  const dependencies = ['@cert/a', '@cert/b', '@refused/a', '@offline/a', 'server-error'];
  const manifestText = JSON.stringify({ dependencies: Object.fromEntries(dependencies.map(name => [name, '^1.0.0'])) });
  const lockfileText = JSON.stringify({ lockfileVersion: 1,
    dependencies: Object.fromEntries(dependencies.map(name => [name, { version: '1.0.0' }])) });
  const projectNpmrc = [
    'registry=https://registry.example',
    '@cert:registry=https://registry.example:8443/private',
    '@refused:registry=https://registry.example:8444/path',
    '@offline:registry=https://[::1]:8445/path',
  ].join('\n');
  const { registry } = resolveRegistry({ projectNpmrc, allowProjectNpmrc: true });
  const result = await buildPackageRows({
    root: '/app', manifestText, lockfileText, registry: registry.url, resolvedRegistry: registry,
    etagStore: new MemoryEtagStore(), publicAdvisoryCheck: false, httpClient: new NodeHttpClient(),
  });
  const cached = JSON.parse(JSON.stringify({
    ...result, generatedAt: buildInfo.builtAt, lockfilePath: '/app/package-lock.json',
    sourceFingerprint: computeSourceFingerprint({ manifestText, lockfileText, lockfilePath: '/app/package-lock.json' }),
  }));
  assert.ok(isPersistedProjectCache(cached));
  assert.deepEqual(cached.availability.registryConnectionFailures, [
    { reason: 'certificate', registryHost: 'registry.example:8443', packages: ['@cert/a', '@cert/b'] },
    { reason: 'refused', registryHost: 'registry.example:8444', packages: ['@refused/a'] },
    { reason: 'network', registryHost: '[::1]:8445', packages: ['@offline/a'] },
  ]);
  assert.equal(cached.availability.signInRequired, undefined);
  assert.doesNotMatch(JSON.stringify(cached.availability), /private|\/path|SELF_SIGNED|ECONNREFUSED|ENOTFOUND/);
  const fallback = 'The connection to registry.example:8444 was refused. Check that the registry is running on that port. Could not connect to [::1]:8445 to check for updates. 1 package update check unavailable. See the Packageawy log for the reason.';
  const map = (snapshot, resolvedRegistry) => {
    const data = toDashboardData(snapshot, project, false, buildInfo, buildInfo.builtAt, { resolvedRegistry });
    assert.ok(isHostToWebviewMessage({ status: 'stale', data }));
    return partialResultsText(data);
  };
  assert.equal(map(cached, registry), `${certificateText} ${fallback}`);
  for (const setting of ['cafile=/private/cert.pem', 'ca=custom-cert', 'ca[]=custom-cert', 'strict-ssl=false']) {
    const configured = resolveRegistry({ projectNpmrc: `${projectNpmrc}\n${setting}`, allowProjectNpmrc: true }).registry;
    assert.equal(map(cached, configured), `${certificateText} ${cafileText} ${fallback}`);
  }
  const legacy = { ...cached, availability: { ...cached.availability } };
  delete legacy.availability.registryConnectionFailures;
  assert.ok(isPersistedProjectCache(legacy));
  assert.equal(map(legacy, registry), '5 package update checks unavailable. See the Packageawy log for the reason.');
});

test('the TLS hint uses project configuration that was allowed to be read', () => {
  for (const options of [
    { allowProjectNpmrc: false, projectNpmrc: 'cafile=/private/cert.pem' },
    { allowProjectNpmrc: true, userNpmrc: 'cafile=/private/cert.pem' },
    { allowProjectNpmrc: true, projectNpmrc: '# cafile=/path\ncafile=\nstrict-ssl=invalid' },
  ]) {
    assert.equal(resolveRegistry(options).registry.projectTlsSettings, undefined);
  }
  assert.equal(resolveRegistry({ allowProjectNpmrc: true, workspaceRootNpmrc: 'cafile=/private/cert.pem' }).registry.projectTlsSettings, true);
});

test('connection groups only accept known reasons, safe HTTPS hosts, and unavailable packages', () => {
  const availability = { updates: 'partial', advisories: 'off', unavailableUpdatePackages: ['a'] };
  const valid = { reason: 'refused', registryHost: 'registry.example:80', packages: ['a'] };
  assert.ok(isScanDataAvailability({ ...availability, registryConnectionFailures: [valid] }));
  for (const override of [
    { reason: 'ECONNREFUSED' }, { registryHost: 'user:secret@registry.example:8443' },
    { registryHost: 'registry.example:443' }, { packages: ['b'] },
  ]) {
    assert.equal(isScanDataAvailability({ ...availability, registryConnectionFailures: [{ ...valid, ...override }] }), false);
  }
});
