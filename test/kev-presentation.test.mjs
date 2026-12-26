import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

import { KEV_STORAGE_KEY, KEV_URL } from '../out/core/advisories/kevCatalog.js';
import { parseKevIndex } from '../out/core/advisories/kevIndex.js';
import { PersistentProjectCacheStore } from '../out/core/cache/projectCacheStore.js';
import { MemoryEtagStore } from '../out/core/registry/versions.js';
import { DashboardController } from '../out/host/dashboardController.js';
import { DashboardKev } from '../out/host/dashboardKev.js';
import { kevFindingKey, kevStatusText } from '../out/host/kevPresentation.js';
import { attentionCardSubtitle, summaryFilterPredicate, summaryMetrics } from '../out/host/summaryMetrics.js';
import { sortRows } from '../out/host/tableSort.js';
import { buildManageVulnerabilityContexts, filterDashboardAdvisoryContexts } from '../out/host/vulnerabilityUiState.js';
import { isHostToWebviewMessage, isWebviewToHostMessage } from '../out/host/webviewProtocol.js';

const catalog = await readFile(new URL('./fixtures/kev/catalog.json', import.meta.url), 'utf8');
const index = parseKevIndex(catalog);
const response = value => ({ status: 200, body: JSON.stringify(value), headers: {}, wireBytes: 0 });
const match = { cve: 'CVE-2020-11023', dateAdded: '2025-01-23', relation: 'own' };

function finding(id, severity, path, ghsa = 'GHSA-jpcq-cgw6-v4j6') {
  return {
    advisory: { id, severity, title: 'An advisory', url: `https://github.com/advisories/${ghsa}`, vulnerableVersions: '<3.5.0' },
    flaggedPackage: path.at(-1), path, flaggedVersion: '3.4.1', patchedVersion: { status: 'known', version: '3.5.0' },
  };
}

function memoryStore(entries = []) {
  const items = new Map(entries);
  return { get: key => items.get(key), update: async (key, value) => { items.set(key, value); } };
}

test('installed findings and their direct roots use the same known exploited order', () => {
  const nested = finding(1, 'low', ['root', 'jquery']);
  const critical = finding(2, 'critical', ['root']);
  const moderate = finding(3, 'moderate', ['z-moderate']);
  const otherLow = finding(4, 'low', ['a-low']);
  const rows = [
    { name: 'root', worstSeverity: 'critical', advisories: [critical, nested] },
    { name: 'z-moderate', worstSeverity: 'moderate', advisories: [moderate] },
    { name: 'a-low', worstSeverity: 'low', advisories: [otherLow] },
    { name: 'other', worstSeverity: 'critical', advisories: [finding(5, 'critical', ['other'])] },
  ];
  const matches = Object.fromEntries([nested, moderate, otherLow].map(entry => [kevFindingKey(entry), match]));
  const names = sorted => sorted.map(row => row.name);
  for (const filter of ['all', 'vulnerabilities', 'attention']) {
    assert.deepEqual(names(sortRows(rows, null, filter, matches)), ['z-moderate', 'root', 'a-low', 'other']);
  }
  assert.deepEqual(names(sortRows(rows, { column: 'vulnerabilities', direction: 'desc' }, 'all', matches)),
    ['z-moderate', 'root', 'a-low', 'other']);
  assert.deepEqual(names(sortRows(rows, { column: 'vulnerabilities', direction: 'asc' }, 'all', matches)),
    ['other', 'a-low', 'root', 'z-moderate']);
  assert.deepEqual(names(sortRows(rows, { column: 'package', direction: 'asc' }, 'all', matches)),
    ['a-low', 'other', 'root', 'z-moderate']);
  assert.equal(rows[0].worstSeverity, 'critical');
  assert.deepEqual(names(rows.filter(summaryFilterPredicate('attention', matches))), names(rows));
  const metrics = summaryMetrics(rows, matches);
  assert.equal(metrics.needsAttention, 4);
  assert.equal(attentionCardSubtitle(metrics), '4 urgent');
  assert.deepEqual(filterDashboardAdvisoryContexts(rows[0], '', matches).map(entry => entry.advisory.id), [1, 2]);
  assert.deepEqual(buildManageVulnerabilityContexts(rows, 'root', matches).map(entry => entry.advisory.id), [1, 2]);
});

test('comparison notes are local to a package and prefer list availability and age', () => {
  const entry = finding(1, 'low', ['root', 'jquery']);
  const row = { name: 'root', advisories: [entry] };
  const checkedAt = Date.UTC(2026, 11, 16);
  const available = { checkedAt, checking: false, matches: {}, unanswered: [kevFindingKey(entry)] };
  const week = 7 * 24 * 60 * 60 * 1_000;
  assert.equal(kevStatusText(row, null), undefined);
  assert.equal(kevStatusText(row, { ...available, checkedAt: null, checking: true }), undefined);
  assert.equal(kevStatusText(row, { ...available, checkedAt: null }), "CISA's list could not be loaded.");
  assert.equal(kevStatusText(row, available, checkedAt + week + 1), "CISA's list last checked on Dec 16, 2026.");
  assert.match(kevStatusText(row, available, checkedAt + week), /could not be compared/);
  assert.equal(kevStatusText(row, { ...available, unanswered: [] }, checkedAt), undefined);
  assert.equal(kevStatusText({ advisories: [] }, { ...available, checkedAt: null }), undefined);
});

test('a current match authorizes the CISA URL for the exact installed advisory and path', async () => {
  const clock = Date.now();
  const refresh = { catalog: { index, etag: 'catalog', checkedAt: clock }, retryAt: clock + 60_000 };
  const store = memoryStore([[KEV_STORAGE_KEY, refresh]]);
  const kev = new DashboardKev({ get() { assert.fail('The saved catalog is fresh'); } }, store, new MemoryEtagStore());
  const nested = finding(1, 'moderate', ['next', 'jquery']);
  const unrelated = finding(2, 'high', ['next'], 'GHSA-abcd-1234-efgh');
  const rows = [{ name: 'next', advisories: [nested, unrelated] }];
  await kev.loaded;
  assert.equal(kev.current(rows, true).matches.size, 1, 'the saved list is used before any refresh');
  const changed = new Promise(resolve => kev.onDidChange(resolve));
  kev.refresh(rows, () => true);
  await changed;

  const request = { type: 'open-kev-entry', package: 'next', advisoryId: 1, path: nested.path };
  assert.equal(isWebviewToHostMessage(request), true);
  assert.equal(isWebviewToHostMessage({ ...request, url: 'https://example.invalid' }), false);
  assert.equal(isWebviewToHostMessage({ ...request, reference: 'CVE-2025-29927' }), false);
  assert.equal(kev.entryUrl(rows, true, request),
    'https://www.cisa.gov/known-exploited-vulnerabilities-catalog?search_api_fulltext=CVE-2020-11023&field_date_added_wrapper=all');
  assert.equal(kev.entryUrl(rows, false, request), null);
  assert.equal(kev.entryUrl(rows, true, { ...request, path: ['next'] }), null);
  assert.equal(kev.entryUrl(rows, true, { ...request, advisoryId: 2, path: unrelated.path }), null);

  const updated = { ...index, releasedAt: '2026-12-26T00:00:00Z', dates: {}, aliases: {} };
  await store.update(KEV_STORAGE_KEY, { ...refresh, catalog: { ...refresh.catalog, index: updated } });
  await new Promise(resolve => setImmediate(resolve));
  const removed = new Promise(resolve => kev.onDidChange(resolve));
  kev.refresh(rows, () => true);
  await removed;
  assert.equal(kev.entryUrl(rows, true, request), null);
});

test('saved rows are paired with the current catalog and late changes use a scoped message', async t => {
  const registry = 'https://registry.npmjs.org';
  const dependencies = { jquery: '3.4.1' };
  const manifestText = JSON.stringify({ dependencies });
  const lockfileText = JSON.stringify({ lockfileVersion: 3,
    packages: { '': { dependencies }, 'node_modules/jquery': { version: '3.4.1' } } });
  const projectCacheStore = new PersistentProjectCacheStore(memoryStore());
  t.after(() => projectCacheStore.dispose());
  const etagStore = new MemoryEtagStore();
  const entry = finding(1, 'moderate', ['jquery']);
  const client = {
    async get(url) {
      if (url === KEV_URL) return response(JSON.parse(catalog));
      if (url.startsWith('https://api.github.com/')) return response([]);
      return response({ version: '3.4.1', 'dist-tags': { latest: '3.4.1' }, versions: { '3.4.1': {} } });
    },
    post: t.mock.fn(async () => response({ jquery: [{ ...entry.advisory, vulnerable_versions: '<3.5.0' }] })),
  };
  const kev = new DashboardKev(client, memoryStore(), etagStore);
  t.after(() => kev.dispose());
  const options = {
    root: '/fixture', lockfilePath: null, manifestText, lockfileText, registry, httpClient: client, etagStore,
    projectInfo: { id: 'app', label: 'app', manifestPath: 'package.json' }, canChangeProject: false,
    buildInfo: { extensionVersion: '0.0.1', builtAt: '' }, projectCacheStore, cacheKey: 'app', ttlMinutesProvider: () => 30,
    auditRunner: { async run() {
      return { exitCode: 0, stdout: JSON.stringify({ auditReportVersion: 2, vulnerabilities: {} }) };
    } },
    presentKev: (rows, enabled) => kev.presentation(rows, enabled),
  };
  const messages = [];
  const sink = { postMessage: message => messages.push(message) };
  const first = new DashboardController(options);
  await first.handleReady(sink);
  const saved = projectCacheStore.get('app');
  assert.ok(saved);
  assert.equal(saved.kev, undefined);
  assert.equal(saved.rows[0].advisories[0].kev, undefined);
  const initial = messages.find(message => message.status === 'ready');
  assert.deepEqual(initial.data.kev.matches, {});
  const listener = kev.onDidChange(() => first.postKevUpdate(sink));
  const completed = new Promise(resolve => kev.onDidChange(resolve));
  kev.refresh(first.lastResultRows(), () => true);
  await completed;
  const late = messages.find(message => message.status === 'kev-update');
  assert.equal(late.projectId, initial.data.project.id);
  assert.equal(late.generatedAt, initial.data.generatedAt);
  assert.deepEqual(Object.values(late.kev.matches), [match]);
  listener.dispose();
  first.dispose();
  await new Promise(resolve => setImmediate(resolve));

  const calls = client.post.mock.callCount();
  let enabled = true;
  const replay = new DashboardController({ ...options, publicAdvisoryCheckEnabled: () => enabled });
  t.after(() => replay.dispose());
  messages.length = 0;
  await replay.handleReady(sink);
  const snapshot = messages.find(message => message.status === 'ready');
  assert.equal(client.post.mock.callCount(), calls);
  assert.equal(isHostToWebviewMessage(snapshot), true);
  assert.deepEqual(Object.values(snapshot.data.kev.matches), [match]);

  enabled = false;
  replay.handleAdvisorySettingChanged(sink);
  const update = messages.find(message => message.status === 'kev-update');
  assert.deepEqual(update, { status: 'kev-update', projectId: 'app', generatedAt: snapshot.data.generatedAt, kev: null });
  assert.equal(isHostToWebviewMessage(update), true);
  assert.equal(isHostToWebviewMessage({ ...update, kev: { ...snapshot.data.kev, matches: { invalid: { ...match, cve: 'invalid' } } } }), false);
});
