import assert from 'node:assert/strict';
import { test } from 'node:test';

import { deriveProjectCacheKey } from '../out/core/cache/keys.js';
import { PersistentProjectCacheStore } from '../out/core/cache/projectCacheStore.js';
import { RegistryPackageMetadataProvider } from '../out/core/compatibility/registryMetadataProvider.js';
import { buildPackageRows } from '../out/core/pipeline.js';
import { DEFAULT_REGISTRY, registryForPackage, resolveRegistry, resolvePeerResolutionPolicy } from '../out/core/registry/npmrc.js';
import { MemoryEtagStore } from '../out/core/registry/versions.js';
import { DashboardController } from '../out/host/dashboardController.js';
import { partialResultsText } from '../out/host/partialResultsCopy.js';
import { TargetPackageInspector } from '../out/host/projectCompatibility/targetPackageInspector.js';
import { NodeResolverProcessRunner } from '../out/host/resolverVerifier.js';
import { ToolchainOperation } from '../out/host/toolchainOperation.js';
import { UpgradeAssistantCoordinator } from '../out/host/upgradeAssistantCoordinator.js';
import { isHostToWebviewMessage } from '../out/host/webviewProtocol.js';
import { resolvedTarget } from './helpers/mutation-target.mjs';

const first = 'https://first.registry.example';
const second = 'https://second.registry.example';
const placeholder = 'https://hidden.example/${PRIVATE_TOKEN}';
const dependencies = { plain: '^1.0.0', '@team/pkg': '^1.0.0', alias: 'npm:@team/real@^1.0.0' };
const manifestText = JSON.stringify({ dependencies });
const lockfileText = JSON.stringify({
  lockfileVersion: 1,
  dependencies: { plain: { version: '1.0.0' }, '@team/pkg': { version: '1.0.0' }, alias: { version: 'npm:@team/real@1.0.0' } },
});

function registries() {
  const requests = new Map([[first, []], [second, []], [DEFAULT_REGISTRY, []]]);
  const client = {
    async get(address) {
      const url = new URL(address);
      const parts = url.pathname.split('/');
      const name = decodeURIComponent(parts[1] === '-' ? parts[3] : parts[1]);
      assert.ok(requests.has(url.origin), 'Unexpected registry');
      requests.get(url.origin).push(name);
      const version = url.origin === second ? '3.0.0' : '2.0.0';
      return { status: 200, headers: {}, body: JSON.stringify({
        name, version, latest: version, versions: { '1.0.0': {}, [version]: {} },
        'dist-tags': { latest: version },
      }), wireBytes: 1 };
    },
  };
  return { client, requests };
}

function fixture(projectNpmrc, settings = {}) {
  const config = { projectNpmrc, allowProjectNpmrc: true, ...settings };
  const { registry } = resolveRegistry(config);
  return {
    root: '/fixture', manifestText, lockfileText, registry: registry.url, resolvedRegistry: registry,
    peerPolicy: resolvePeerResolutionPolicy(config), packageManager: 'npm', importerId: '.',
    lockfileName: 'package-lock.json', lockfilePath: '/fixture/package-lock.json',
    mutationTarget: resolvedTarget('/fixture'),
  };
}

function scan(project, fake) {
  return buildPackageRows({
    ...project, httpClient: fake.client, etagStore: new MemoryEtagStore(), publicAdvisoryCheck: false,
  });
}

const team = ['@team/pkg', '@team/real'];
const all = [...team, 'plain'];
const cases = [
  ['a placeholder default leaves a valid scope usable',
    `registry=${placeholder}\n@team:registry=${second}`, {}, ['plain'], [], team],
  ['a placeholder scope blocks its packages and their aliases',
    `registry=${first}\n@team:registry=${placeholder}`, {}, ['@team/pkg', 'alias'], ['plain'], []],
  ['an unusable URL blocks the default',
    `registry=https://\n@team:registry=${second}`, {}, ['plain'], [], team],
  ['a higher valid setting replaces an invalid setting',
    `registry=${first}`, { workspaceRootNpmrc: `registry=${placeholder}` }, [], all, []],
  ['a later valid setting in the same file replaces a placeholder',
    `registry=${placeholder}\nregistry=${first}`, {}, [], all, []],
  ['a later placeholder replaces a valid setting in the same file',
    `registry=${first}\nregistry=${placeholder}`, {}, ['@team/pkg', 'alias', 'plain'], [], []],
  ['a comment after the address is ignored',
    `registry=${first} # main\n@team:registry=${second} ; private`, {}, [], ['plain'], team],
  ['a disabled project setting cannot block the user registry',
    `registry=${placeholder}`, { allowProjectNpmrc: false, userNpmrc: `registry=${first}` }, [], all, []],
];

for (const [name, npmrc, settings, blocked, firstNames, secondNames] of cases) {
  test(name, async () => {
    const fake = registries();
    const result = await scan(fixture(npmrc, settings), fake);
    const namesAt = registry => [...new Set(fake.requests.get(registry))].sort();
    assert.deepEqual(namesAt(DEFAULT_REGISTRY), []);
    assert.deepEqual(namesAt(first), firstNames);
    assert.deepEqual(namesAt(second), secondNames);
    assert.deepEqual(result.availability.unavailableUpdatePackages.slice().sort(), blocked);
    for (const row of result.rows) {
      assert.equal(row.current, '1.0.0');
      if (blocked.includes(row.name)) assert.deepEqual([row.wanted, row.latest, row.upgradeTo], [null, null, null]);
    }
  });
}

test('an unusual scope name keeps its own registry', () => {
  const { registry } = resolveRegistry({ projectNpmrc: `@team!:registry=${second}`, allowProjectNpmrc: true });
  assert.equal(registryForPackage(registry, '@team!/pkg'), second);
});

test('dashboard cache and notice follow registry changes in both directions', async t => {
  const fake = registries();
  const storage = new Map();
  const cache = new PersistentProjectCacheStore({
    get: key => storage.get(key), update: async (key, value) => storage.set(key, value),
  });
  const store = new MemoryEtagStore();
  const open = async npmrc => {
    const project = fixture(npmrc);
    const { scoped, blocked } = project.resolvedRegistry;
    const cacheKey = deriveProjectCacheKey('fixture', project.registry, 'npm', scoped, blocked);
    const controller = new DashboardController({
      ...project, cacheKey, projectCacheStore: cache, etagStore: store, httpClient: fake.client,
      ttlMinutesProvider: () => 120, publicAdvisoryCheckEnabled: () => false,
      projectInfo: { id: 'fixture', label: 'fixture', manifestPath: 'package.json' }, canChangeProject: false,
      buildInfo: { extensionVersion: '1.2.0', builtAt: '2026-12-25T00:00:00Z' },
    });
    t.after(() => controller.dispose());
    const messages = [];
    await controller.handleReady({ postMessage: message => messages.push(message) });
    const snapshots = messages.filter(message => message.data);
    assert.ok(snapshots.length > 0);
    assert.ok(snapshots.every(isHostToWebviewMessage));
    return { snapshots, cacheKey };
  };
  const scope = `@team:registry=${second}`;
  const invalid = `registry=${placeholder}\n${scope}\n_authToken=auth-value`;
  const valid = `registry=${DEFAULT_REGISTRY}\n${scope}`;
  const blocked = await open(invalid);
  const fixed = await open(valid);
  assert.notEqual(fixed.cacheKey, blocked.cacheKey);
  assert.equal(fixed.snapshots.at(-1).data.rows.find(row => row.name === 'plain').latest, '2.0.0');
  const requestsBefore = fake.requests.get(DEFAULT_REGISTRY).length;
  assert.ok(requestsBefore > 0);
  const broken = await open(invalid);
  assert.equal(broken.cacheKey, blocked.cacheKey);
  for (const { data } of [...blocked.snapshots, ...broken.snapshots]) {
    const plain = data.rows.find(row => row.name === 'plain');
    assert.deepEqual([plain.current, plain.wanted, plain.latest, plain.upgradeTo], ['1.0.0', null, null, null]);
    assert.equal(data.rows.find(row => row.name === '@team/pkg').latest, '3.0.0');
    const notice = partialResultsText(data);
    assert.match(notice, /registry from \.npmrc.*full HTTPS address/);
    assert.equal(notice.match(/\.npmrc/g).length, 1);
    assert.doesNotMatch(JSON.stringify(data) + notice + broken.cacheKey, /hidden\.example|PRIVATE_TOKEN|auth-value/);
  }
  assert.equal(fake.requests.get(DEFAULT_REGISTRY).length, requestsBefore);
});

test('blocked exact metadata is refused before a cache read or request', async () => {
  const project = fixture(`registry=${first}\n@team:registry=${placeholder}`);
  const fake = registries();
  let reads = 0;
  const store = { get: () => { reads += 1; }, set() {} };
  const provider = new RegistryPackageMetadataProvider(fake.client, store, project.resolvedRegistry);
  await assert.rejects(provider.getPackageVersionMetadata('@team/pkg', '2.0.0'), /@team:registry from \.npmrc/);
  assert.equal(reads, 0);
  assert.deepEqual([...fake.requests.values()], [[], [], []]);
});

test('blocked target lists send no request and reviews do not start the resolver', async t => {
  const project = fixture(`registry=${first}\n@team:registry=${placeholder}`);
  const initial = await scan(fixture(`registry=${first}\n@team:registry=${second}`), registries());
  const messages = [];
  const resolver = t.mock.method(NodeResolverProcessRunner.prototype, 'run', async () => ({ exitCode: 1 }));
  const inspector = t.mock.method(TargetPackageInspector.prototype, 'inspect', async () => { throw new Error('Unexpected pack'); });
  t.mock.method(ToolchainOperation.prototype, 'npm', async () => ({
    ok: true, invocation: { node: '/fixture/node', npmCliJs: '/fixture/npm', version: '11.0.0' },
  }));
  t.mock.method(ToolchainOperation.prototype, 'resolve', async () => ({
    executable: '/fixture/node', prefixArgs: ['/fixture/npm'], version: '11.0.0',
  }));
  const fake = registries();
  const coordinator = new UpgradeAssistantCoordinator({
    platform: { getSetting: (_key, fallback) => fallback, findFiles: async () => [] },
    sink: { postMessage: message => messages.push(message) },
    httpClient: fake.client, etagStore: new MemoryEtagStore(),
    ensureController: async () => ({
      root: project.root, upgradeSource: project, lastResultRows: () => initial.rows,
      validateUpgradeRequest: () => ({ ok: true }), enrichUpdateVersions: async () => {},
      validateBulkUpgradeRequest: () => ({
        ok: true, upgrades: [{ packageName: 'plain', target: '2.0.0', currentVersion: '1.0.0', classification: 'prod' }],
      }),
    }),
    getSelectedProject: () => ({ id: 'fixture', dir: '', folder: { path: project.root } }),
    loadProject: async () => project, isDisposed: () => false,
    withCompatibilityProgress: async (_, run) => run(new AbortController().signal),
    reloadFinalState: async () => {}, flushDeferredChanges: async () => {},
  });
  await coordinator.handleLoadUpgradeTargets({ package: '@team/pkg', requestId: 'list' });
  assert.deepEqual([...fake.requests.values()], [[], [], []]);
  const listError = messages.find(message => message.status === 'upgrade-targets-error');
  assert.match(listError?.error.message, /@team:registry from \.npmrc/);

  await coordinator.handleAnalyzeUpgrade({ package: 'plain', target: '2.0.0', requestId: 'single' });
  assert.equal(resolver.mock.callCount(), 0);
  assert.equal(inspector.mock.callCount(), 0);
  assert.deepEqual([...fake.requests.values()].slice(1), [[], []]);
  const review = messages.at(-1);
  assert.equal(review.status, 'upgrade-analysis');
  assert.equal(review.analysis.compatibility.status, 'unknown');
  assert.match(review.analysis.compatibility.resolverVerification.explanation, /was skipped.*@team:registry from \.npmrc/);

  // A blocked scope the project does not use must not stop the resolver.
  project.resolvedRegistry = fixture(`registry=${first}\n@unused:registry=${placeholder}`).resolvedRegistry;
  await coordinator.handleAnalyzeUpgrade({ package: 'plain', target: '2.0.0', requestId: 'unrelated' });
  assert.ok(resolver.mock.callCount() > 0);
});
