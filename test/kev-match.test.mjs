import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

import {
  GITHUB_ADVISORIES_API, enrichAdvisoriesWithGitHubIdentifiers, readGitHubAdvisoryEvidence,
} from '../out/core/advisories/githubIdentifiers.js';
import { attributeAdvisories } from '../out/core/advisories/attribution.js';
import { vulnerabilityIdentifiers } from '../out/core/advisories/identifiers.js';
import { parseKevIndex } from '../out/core/advisories/kevIndex.js';
import { matchKevAdvisories } from '../out/core/advisories/kevMatch.js';
import { buildDependencyGraph } from '../out/core/lockfile/build.js';
import { parseManifest } from '../out/core/manifest/parse.js';
import { MemoryEtagStore } from '../out/core/registry/versions.js';

const catalog = JSON.parse(await readFile(new URL('./fixtures/kev/catalog.json', import.meta.url), 'utf8'));
const [react, faker] = JSON.parse(await readFile(new URL('./fixtures/kev/github.json', import.meta.url), 'utf8'));
const index = parseKevIndex(JSON.stringify(catalog));
const reactCve = 'CVE-2025-55182';
const reactGhsa = react.ghsa_id.toUpperCase();
const jqueryGhsa = 'GHSA-JPCQ-CGW6-V4J6';
const advisory = (ghsa, fields = {}) => ({
  id: 1, severity: 'high', title: 'Advisory', url: `https://github.com/advisories/${ghsa}`,
  vulnerableVersions: '<20.0.0', ...fields,
});
const own = (...cves) => ({ identifiers: cves.map(value => ({ type: 'CVE', value })), upstreamCves: [] });

function match(advisory, evidence = new Map(), list = index) {
  return matchKevAdvisories([advisory], evidence, list).get(advisory);
}

async function enrich(records, advisories, store = new MemoryEtagStore()) {
  const client = { get: async () => ({ status: 200, headers: {}, wireBytes: 0, body: JSON.stringify(records) }) };
  const result = await enrichAdvisoriesWithGitHubIdentifiers(client, store, new Map([['test', advisories]]));
  return { advisories: result.get('test'), store };
}

test('matches a saved own CVE and prefers a listed own CVE over CISA notes', () => {
  const saved = advisory(jqueryGhsa, own('CVE-2000-1234', reactCve));
  assert.deepEqual(match(saved), { cve: reactCve, dateAdded: '2025-12-05', relation: 'own' });
  const confirmed = new Map([[reactGhsa, own('CVE-2000-1234', 'CVE-2025-29927')]]);
  assert.equal(match(advisory(reactGhsa), confirmed).cve, 'CVE-2025-29927');
});

test('CISA notes supply a match after GitHub confirms no CVE', () => {
  const confirmed = new Map([[jqueryGhsa, own()]]);
  assert.deepEqual(match(advisory(jqueryGhsa), confirmed),
    { cve: 'CVE-2020-11023', dateAdded: '2025-01-23', relation: 'own' });
  assert.equal(match(advisory(jqueryGhsa), confirmed, { ...index, aliases: {} }), undefined);
});

test('the GitHub response for React2Shell supplies an upstream match from a markdown link', async () => {
  const { advisories: [finding], store } = await enrich([react], [advisory(reactGhsa)]);
  const evidence = new Map([[reactGhsa, readGitHubAdvisoryEvidence(store, reactGhsa)]]);
  assert.deepEqual(match(finding, evidence), { cve: reactCve, dateAdded: '2025-12-05', relation: 'upstream' });
  assert.deepEqual(vulnerabilityIdentifiers(finding), [reactGhsa]);
  assert.deepEqual(match(JSON.parse(JSON.stringify(finding)), evidence), match(finding, evidence));
});

test('only the direct upstream phrase qualifies and an own CVE takes precedence', async () => {
  const target = advisory(reactGhsa);
  const { store } = await enrich([{ ...react, description: `The issue is tracked upstream as ${reactCve}.` }], [target]);
  const evidence = new Map([[reactGhsa, readGitHubAdvisoryEvidence(store, reactGhsa)]]);
  assert.equal(match(target, evidence).relation, 'upstream');
  const withOwn = { ...target, ...own('CVE-2025-29927') };
  assert.deepEqual(match(withOwn, evidence), { cve: 'CVE-2025-29927', dateAdded: '2026-12-16', relation: 'own' });
  assert.equal(match({ ...target, ...own('CVE-2000-1234') }, evidence), undefined);

  for (const description of [
    `tracked upstream as issue ${reactCve}`,
    `related to ${reactCve}`,
    `tracked upstream as ${reactCve}-extra`,
  ]) {
    const { store } = await enrich([{ ...react, description }], [target]);
    const confirmed = new Map([[reactGhsa, readGitHubAdvisoryEvidence(store, reactGhsa)]]);
    assert.equal(match(target, confirmed), undefined);
  }
});

test('the faker reference does not qualify even if its CVE is in the catalog', async () => {
  const ghsa = faker.ghsa_id.toUpperCase();
  const target = advisory(ghsa);
  const { store } = await enrich([faker], [target]);
  const evidence = readGitHubAdvisoryEvidence(store, ghsa);
  assert.deepEqual(evidence.upstreamCves, []);
  const list = { ...index, dates: { ...index.dates, 'CVE-2021-23567': '2025-01-23' } };
  assert.equal(match(target, new Map([[ghsa, evidence]]), list), undefined);
});

test('shipped pairs apply when GitHub is down and the current catalog still lists the CVE', async () => {
  const store = new MemoryEtagStore();
  const finding = advisory(reactGhsa);
  const result = await enrichAdvisoriesWithGitHubIdentifiers({ get() { throw new Error('offline'); } },
    store, new Map([['next', [finding]]]));
  assert.equal(readGitHubAdvisoryEvidence(store, reactGhsa), undefined);
  assert.deepEqual(match(result.get('next')[0]), { cve: reactCve, dateAdded: '2025-12-05', relation: 'upstream' });
  assert.equal(match(finding, new Map([[reactGhsa, own()]])), undefined);
  assert.equal(match(finding, new Map(), { ...index, dates: {} }), undefined);
  const directReact = advisory('GHSA-FV66-9V8Q-G76R');
  assert.equal(match(directReact).relation, 'own');
});

test('a confirmed answer without a CVE stays fresh and survives a failed refresh', async t => {
  let now = Date.parse('2026-12-26');
  t.mock.method(Date, 'now', () => now);
  const target = advisory(reactGhsa);
  const { store } = await enrich([react], [target]);
  const key = `${GITHUB_ADVISORIES_API}/${reactGhsa}`;
  const first = store.get(key);
  const get = t.mock.fn(() => { throw new Error('offline'); });
  const input = new Map([['next', [target]]]);

  await enrichAdvisoriesWithGitHubIdentifiers({ get }, store, input);
  assert.equal(get.mock.callCount(), 0);
  now += 24 * 60 * 60 * 1_000;
  const result = await enrichAdvisoriesWithGitHubIdentifiers({ get }, store, input);
  assert.equal(get.mock.callCount(), 1);
  assert.equal(store.get(key), first);
  assert.deepEqual(readGitHubAdvisoryEvidence(store, reactGhsa).upstreamCves, [reactCve]);
  assert.deepEqual(vulnerabilityIdentifiers(result.get('next')[0]), [reactGhsa]);
});

test('an entry saved without upstream CVEs is asked again', async t => {
  const target = advisory(reactGhsa);
  const { store } = await enrich([react], [target]);
  const key = `${GITHUB_ADVISORIES_API}/${reactGhsa}`;
  const { upstream_cves: _, ...older } = JSON.parse(store.get(key).body);
  store.set(key, { etag: '', body: JSON.stringify(older) });
  assert.equal(readGitHubAdvisoryEvidence(store, reactGhsa), undefined);
  assert.equal(match(target, new Map()).cve, reactCve);

  const get = t.mock.fn(() => { throw new Error('offline'); });
  await enrichAdvisoriesWithGitHubIdentifiers({ get }, store, new Map([['next', [target]]]));
  assert.equal(get.mock.callCount(), 1);

  store.set(key, { etag: '', body: JSON.stringify({ ...older, cve_id: reactCve }) });
  assert.equal(readGitHubAdvisoryEvidence(store, reactGhsa).identifiers[0].value, reactCve);
});

test('the last confirmed own CVE remains available after a failed refresh', async t => {
  let now = Date.parse('2026-12-26');
  t.mock.method(Date, 'now', () => now);
  const target = advisory(reactGhsa);
  const { store } = await enrich([{ ...react, cve_id: reactCve }], [target]);
  now += 24 * 60 * 60 * 1_000;
  const result = await enrichAdvisoriesWithGitHubIdentifiers({ get() { throw new Error('offline'); } },
    store, new Map([['next', [target]]]));
  assert.deepEqual(vulnerabilityIdentifiers(result.get('next')[0]), [reactCve, reactGhsa]);
  const evidence = readGitHubAdvisoryEvidence(store, reactGhsa);
  assert.deepEqual(evidence.upstreamCves, []);
  assert.equal(match(target, new Map([[reactGhsa, evidence]])).cve, reactCve);
});

test('a nested advisory on shared pnpm paths matches after saved results are replayed', async () => {
  const manifestText = JSON.stringify({ dependencies: { compat: 'npm:lodash@4.17.20', lodash: '4.17.20' } });
  const lockfileText = await readFile(new URL('./fixtures/security-alias-pnpm.yaml', import.meta.url), 'utf8');
  const graph = buildDependencyGraph({ root: '/fixture', packageManager: 'pnpm', manifest: parseManifest(manifestText), lockfileText });
  const flagged = attributeAdvisories(graph, new Map([['helper', [advisory(jqueryGhsa)]]]));
  const saved = JSON.parse(JSON.stringify([...flagged.values()].flat()));
  assert.deepEqual(saved.map(({ path }) => path.join('/')).sort(), ['compat/helper', 'lodash/helper']);
  const findings = saved.map(({ advisory }) => advisory);
  const matches = matchKevAdvisories(findings, new Map(), index);
  assert.deepEqual(findings.map(finding => matches.get(finding)?.cve), ['CVE-2020-11023', 'CVE-2020-11023']);
});
