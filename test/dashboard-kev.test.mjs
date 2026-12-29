import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';

import { PersistentProjectCacheStore } from '../out/core/cache/projectCacheStore.js';
import { KEV_MANUAL_RETRY_MS, KEV_RETRY_MS, KEV_STORAGE_KEY, KEV_URL } from '../out/core/advisories/kevCatalog.js';
import { MemoryEtagStore } from '../out/core/registry/versions.js';
import { DashboardController } from '../out/host/dashboardController.js';
import { DashboardKev } from '../out/host/dashboardKev.js';
import { parseKevIndex } from '../out/core/advisories/kevIndex.js';
import { isHostToWebviewMessage } from '../out/host/webviewProtocol.js';
import { panel, row } from './helpers/dashboard-startup.mjs';

const catalog = JSON.parse(await readFile(new URL('./fixtures/kev/catalog.json', import.meta.url), 'utf8'));
const registry = 'https://registry.npmjs.org';
const dependencies = { jquery: '3.4.1' };
const manifestText = JSON.stringify({ dependencies });
const lockfileText = JSON.stringify({
  lockfileVersion: 3, packages: { '': { dependencies }, 'node_modules/jquery': { version: '3.4.1' } },
});
const response = body => ({ status: 200, body: JSON.stringify(body), headers: {}, wireBytes: 0 });
const jquery = {
  id: 1, title: 'Cross-site scripting in jQuery', severity: 'moderate',
  url: 'https://github.com/advisories/GHSA-jpcq-cgw6-v4j6', vulnerable_versions: '<3.5.0',
};

function memoryStore() {
  const data = new Map();
  return { get: key => data.get(key), update: async (key, value) => data.set(key, value) };
}

function setup(t, getCatalog, advisory = jquery) {
  const store = memoryStore();
  const etagStore = new MemoryEtagStore();
  const projectCacheStore = new PersistentProjectCacheStore(memoryStore());
  const calls = [];
  const posts = [];
  const client = {
    async get(url) {
      calls.push(url);
      if (url === KEV_URL) return getCatalog();
      if (url.startsWith('https://api.github.com/')) return response([]);
      if (url.endsWith('/latest')) return response({ version: '3.5.0' });
      return response({ 'dist-tags': { latest: '3.5.0' }, versions: { '3.4.1': {}, '3.5.0': {} } });
    },
    async post(url, body) {
      calls.push(url);
      posts.push(JSON.parse(body));
      return response({ jquery: [advisory] });
    },
  };
  const kev = new DashboardKev(client, store, etagStore);
  const controller = (key, enabled = () => true, extra = {}) => {
    const value = new DashboardController({
      root: '/fixture', lockfilePath: null, manifestText, lockfileText, registry, httpClient: client, etagStore,
      projectInfo: { id: key, label: 'app', manifestPath: 'package.json' },
      canChangeProject: false, buildInfo: { extensionVersion: '0.0.1', builtAt: '' },
      projectCacheStore, cacheKey: key, ttlMinutesProvider: () => 30,
      auditRunner: { async run() {
        return { exitCode: 0, stdout: JSON.stringify({ auditReportVersion: 2, vulnerabilities: {} }) };
      } },
      publicAdvisoryCheckEnabled: enabled,
      kev,
      ...extra,
    });
    t.after(() => value.dispose());
    return value;
  };
  t.after(() => { projectCacheStore.dispose(); kev.dispose(); });
  return { kev, store, calls, posts, controller };
}

function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

function shown(kev, controller) {
  return kev.current(controller.lastResultRows(), controller.publicAdvisoryCheckEnabled());
}

test('a GHSA-only scan finishes while the catalog is still downloading', async t => {
  const pending = deferred();
  const changed = deferred();
  const { controller, kev, calls } = setup(t, () => pending.promise);
  const app = controller('app');
  const messages = [];
  const listener = kev.onDidChange(() => changed.resolve());
  t.after(() => listener.dispose());

  await app.handleReady({ postMessage: message => messages.push(message) });
  assert.equal(calls.filter(url => url === KEV_URL).length, 1);
  assert.ok(messages.some(message => message.status === 'ready'));
  assert.equal(shown(kev, app).checkedAt, null);
  assert.equal(shown(kev, app).checking, true);
  await new Promise(resolve => setImmediate(resolve));
  const messageCount = messages.length;

  pending.resolve(response(catalog));
  await changed.promise;
  assert.equal(messages.length, messageCount);
  assert.equal(shown(kev, app).matches.size, 1);
  assert.equal(shown(kev, app).checking, false);
});

test('opening saved results starts a catalog check without rescanning installed advisories', async t => {
  const { controller, kev, calls, posts } = setup(t, async () => response(catalog));
  const first = controller('app', () => true, { kev: undefined });
  const sink = { postMessage() {} };
  await first.handleReady(sink);
  first.dispose();

  const calledBefore = calls.length;
  const postedBefore = posts.length;
  const replay = controller('app');
  const changed = deferred();
  const listener = kev.onDidChange(() => changed.resolve());
  t.after(() => listener.dispose());
  await replay.handleReady(sink);
  await changed.promise;

  assert.ok(calls.slice(calledBefore).includes(KEV_URL));
  assert.equal(posts.slice(postedBefore).some(body => body.jquery?.includes('3.4.1')), false);
  assert.equal(shown(kev, replay).matches.size, 1);
});

test('turning off the check while downloading drops the result and switching projects does not expose it', async t => {
  let enabled = true;
  const pending = deferred();
  const { controller, kev, store, calls } = setup(t, () => pending.promise);
  const app = controller('app', () => enabled);
  const sink = { postMessage() {} };
  await app.handleReady(sink);
  assert.ok(calls.includes(KEV_URL));
  enabled = false;
  app.handleAdvisorySettingChanged(sink);
  assert.equal(shown(kev, app), undefined);
  app.dispose();

  const selected = controller('other', () => false);
  await selected.handleReady(sink);
  pending.resolve(response(catalog));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(store.get(KEV_STORAGE_KEY), undefined);
  assert.equal(shown(kev, selected), undefined);
  assert.equal(calls.filter(url => url === KEV_URL).length, 1);
});

test('switching to a checked project uses its own scan results when the catalog arrives', async t => {
  const pending = deferred();
  const { controller, kev, calls } = setup(t, () => pending.promise);
  const first = controller('first');
  const sink = { postMessage() {} };
  await first.handleReady(sink);
  const previous = first.lastResultRows()[0].advisories[0].advisory;
  first.dispose();

  const selected = controller('selected');
  const changed = deferred();
  const listener = kev.onDidChange(() => changed.resolve());
  t.after(() => listener.dispose());
  await selected.handleReady(sink);
  pending.resolve(response(catalog));
  await changed.promise;

  const state = shown(kev, selected);
  const current = selected.lastResultRows()[0].advisories[0].advisory;
  assert.equal(calls.filter(url => url === KEV_URL).length, 1);
  assert.equal(state.matches.has(current), true);
  assert.equal(state.matches.has(previous), false);
});

test('the setting is checked again after reading shared storage and before requesting', async t => {
  let enabled = true;
  const reading = deferred();
  const request = t.mock.fn(() => response(catalog));
  const store = { ...memoryStore(), readLatest: () => reading.promise };
  const kev = new DashboardKev({ get: request }, store, new MemoryEtagStore());
  const rows = [{ advisories: [{ advisory: { ...jquery, vulnerableVersions: jquery.vulnerable_versions } }] }];
  kev.refresh(rows, () => enabled);
  await Promise.resolve();
  enabled = false;
  reading.resolve(undefined);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(request.mock.callCount(), 0);
});

for (const source of ['webview', 'command']) test(`only the ${source} refresh retries the missing list`, async t => {
  const store = memoryStore();
  await store.update(KEV_STORAGE_KEY, { retryAt: Date.now() + KEV_RETRY_MS - KEV_MANUAL_RETRY_MS });
  const s = await panel(t, { early: false, configurePlatform: platform => { platform.kevStore = store; } });
  const download = t.mock.fn(() => response(catalog));
  s.current.httpClient.get = (url, options) => url === KEV_URL ? download() : s.client.get(url, options);
  s.current.httpClient.post = async () => response({ 'clean-pkg': [jquery] });
  s.gate.resolve();
  await s.ready();
  assert.equal(download.mock.callCount(), 0);

  s.current.advisorySettingRefreshPending = true;
  await s.current.flushAdvisorySettingRefresh();
  assert.equal(download.mock.callCount(), 0);

  s.current.clearCurrentProject();
  await s.current.openManifest(path.join(s.root, 'a', 'package.json'));
  assert.equal(download.mock.callCount(), 0);
  assert.ok(s.current.controller.lastResultRows().some(candidate => candidate.advisories.length > 0));

  if (source === 'webview') {
    const request = t.mock.method(s.current, 'handleRequest');
    s.receive({ type: 'refresh' });
    await request.mock.calls[0].result;
  } else {
    s.current.clearCurrentProject();
    await s.refresh();
  }
  assert.equal(download.mock.callCount(), 1);
  assert.ok(store.get(KEV_STORAGE_KEY).catalog);
});

test('a clean installed tree publishes and updates the exact offered version warning', async t => {
  const pending = deferred();
  const { controller, kev, store, calls, posts } = setup(t, () => pending.promise,
    { ...jquery, vulnerable_versions: '3.5.0' });
  const app = controller('app');
  const messages = [];
  const sink = { postMessage: message => messages.push(message) };
  kev.onDidChange(() => app.postKevUpdate(sink));
  const offered = () => messages.findLast(message => message.status === 'update-advisories');
  await app.handleReady(sink);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(app.lastResultRows()[0].advisories, []);
  assert.equal(calls.filter(url => url === KEV_URL).length, 1);
  assert.equal(offered().results[0].count, 1);
  assert.equal(offered().results[0].knownExploited, undefined);

  const changed = deferred();
  const listener = kev.onDidChange(changed.resolve);
  pending.resolve(response(catalog));
  await changed.promise;
  listener.dispose();
  assert.equal(offered().results[0].knownExploited, true);
  assert.equal(isHostToWebviewMessage(offered()), true);

  await app.enrichUpdateVersions([{ name: 'jquery', version: '3.5.1' }], sink);
  assert.deepEqual(offered().results.map(result => [result.version, result.count, result.knownExploited]),
    [['3.5.0', 1, true], ['3.5.1', 0, undefined]]);

  const saved = store.get(KEV_STORAGE_KEY);
  const emptyIndex = { releasedAt: '2026-12-25T00:00:00Z', dates: {}, aliases: {} };
  await store.update(KEV_STORAGE_KEY, { ...saved, catalog: { ...saved.catalog, index: emptyIndex } });
  const requestCount = posts.length;
  const updated = deferred();
  kev.onDidChange(updated.resolve);
  kev.refreshCatalog(() => true);
  await updated.promise;
  assert.equal(offered().results[0].count, 1);
  assert.equal(offered().results[0].knownExploited, undefined);
  assert.equal(posts.length, requestCount);
  assert.equal(calls.filter(url => url === KEV_URL).length, 1);
});

test('the advisory setting suppresses offered checks even with a saved catalog', async t => {
  const { controller, store, calls, posts } = setup(t, () => response(catalog),
    { ...jquery, vulnerable_versions: '3.5.0' });
  const checkedAt = Date.now();
  await store.update(KEV_STORAGE_KEY, { catalog: { index: parseKevIndex(JSON.stringify(catalog)), etag: '', checkedAt },
    retryAt: checkedAt + 60_000 });
  const app = controller('app', () => false);
  const messages = [];
  const sink = { postMessage: message => messages.push(message) };
  await app.handleReady(sink);
  await app.enrichUpdateVersions([{ name: 'jquery', version: '3.5.0' }], sink);
  assert.equal(calls.includes(KEV_URL), false);
  assert.deepEqual(posts, []);
  assert.equal(messages.some(message => message.status === 'update-advisories'), false);
  assert.equal(messages.find(message => 'data' in message).data.kev, null);
});

for (const early of [true, false]) test(`the first rows after a restart already carry the saved list, ${early ? 'with' : 'without'} an early start`, async t => {
  const checkedAt = Date.now();
  const saved = { catalog: { index: parseKevIndex(JSON.stringify(catalog)), etag: '', checkedAt }, retryAt: checkedAt + 60_000 };
  const read = deferred();
  const advisory = { id: 1, title: jquery.title, severity: 'moderate', url: jquery.url, vulnerableVersions: '<3.5.0' };
  const tagged = { ...row, worstSeverity: 'moderate',
    advisories: [{ advisory, flaggedPackage: 'clean-pkg', path: ['clean-pkg'], flaggedVersion: '1.0.0', patchedVersion: { status: 'unknown' } }] };
  const s = await panel(t, { early, saved: { rows: [tagged] }, configurePlatform: platform => {
    platform.kevStore = { get() {}, async update() {}, readLatest: () => read.promise };
  } });
  s.gate.resolve();
  const ready = s.ready();
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(s.snapshots().length, 0);
  read.resolve(saved);
  await ready;
  assert.equal(Object.values(s.snapshots()[0].data.kev.matches)[0]?.cve, 'CVE-2020-11023');
});
