import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

import { PersistentProjectCacheStore } from '../out/core/cache/projectCacheStore.js';
import { KEV_STORAGE_KEY, KEV_URL } from '../out/core/advisories/kevCatalog.js';
import { MemoryEtagStore } from '../out/core/registry/versions.js';
import { DashboardController } from '../out/host/dashboardController.js';
import { DashboardKev } from '../out/host/dashboardKev.js';
import { parseKevIndex } from '../out/core/advisories/kevIndex.js';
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

function setup(t, getCatalog) {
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
      return response({ jquery: [jquery] });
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
      refreshKev: (rows, allowed) => kev.refresh(rows, allowed),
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
  const first = controller('app', () => true, { refreshKev: undefined });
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
