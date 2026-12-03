import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import yaml from 'js-yaml';

import {
  PROBE_LIMITS, probeJetBrainsVisibility, runJetBrainsVisibilityProbe,
} from '../scripts/release/probe-jetbrains-visibility.mjs';
import { hasJetBrainsVersion } from '../scripts/release/check-jetbrains-version.mjs';

const VERSION = '1.0.4';
const TOKEN = 'private-fixture-token';
const UPDATE = { pluginId: 35704, version: VERSION, channel: '', id: 123456 };
const json = (body, options) => new Response(JSON.stringify(body), options);
const options = (fetchImpl, extra = {}) => ({ token: TOKEN, fetchImpl, pollIntervalMs: 0, ...extra });

async function probe(fetchImpl, extra) {
  return probeJetBrainsVisibility(VERSION, options(fetchImpl, extra));
}

test('the probe compares the existing exact-version GET with a bearer GET and never follows redirects', async () => {
  const calls = [];
  const report = await probe(async (url, init) => {
    calls.push({ url: String(url), init });
    return json(init.headers.Authorization ? [UPDATE] : []);
  });
  assert.equal(calls.length, PROBE_LIMITS.attempts * 2);
  const expectedUrl = 'https://plugins.jetbrains.com/api/plugins/io.github.azzamaldulaylan.packageawy/updates?version=1.0.4&family=intellij';
  for (const { url, init } of calls) {
    assert.equal(url, expectedUrl);
    assert.equal(init.method, 'GET');
    assert.equal(init.body, undefined);
    assert.equal(init.redirect, 'manual');
    assert.equal(init.credentials, 'omit');
    assert.equal(init.cache, 'no-store');
    assert.deepEqual(init.headers, init.headers.Authorization
      ? { Accept: 'application/json', Authorization: `Bearer ${TOKEN}` }
      : { Accept: 'application/json' });
    assert.ok(init.signal.aborted, 'each request is closed after observation');
  }
  for (const observation of report.observations) {
    assert.equal(observation.publicLookup.visibility, 'not-observed');
    assert.deepEqual(observation.authenticatedLookup.updateIds, [UPDATE.id]);
    assert.equal(observation.authenticatedLookup.visibility, 'visible');
  }
  assert.equal(report.outcome, 'inconclusive');
  assert.equal(report.pendingStatus, 'unavailable');
});

test('exact plugin, version and stable channel identities are retained with IDs when available', async () => {
  const report = await probe(async () => json([
    { ...UPDATE, version: '1.0.40', id: 99 },
    { ...UPDATE, channel: 'beta', id: 100 },
    { ...UPDATE, id: 200 },
    { ...UPDATE, id: 101 },
    { ...UPDATE, id: 101 },
    { ...UPDATE, id: undefined },
  ]));
  assert.equal(report.pluginId, 35704);
  assert.equal(report.pluginXmlId, 'io.github.azzamaldulaylan.packageawy');
  assert.equal(report.version, VERSION);
  assert.equal(report.channel, 'stable');
  assert.deepEqual(report.observations[0].publicLookup.updateIds, [101, 200]);
  const otherChannel = await probe(async () => json([{ ...UPDATE, channel: 'beta' }]));
  assert.equal(otherChannel.observations[0].authenticatedLookup.visibility, 'not-observed');
  assert.equal(otherChannel.outcome, 'inconclusive');
});

test('approval before observation and undocumented approval flags never establish pending review', async () => {
  for (const fields of [{}, { approve: true }, { approve: false }, { status: 'pending' }, { hidden: true, listed: false }]) {
    const report = await probe(async () => json([{ ...UPDATE, ...fields }]));
    assert.equal(report.outcome, 'inconclusive');
    assert.equal(report.pendingStatus, 'unavailable');
    assert.equal(report.reason, 'polling-exhausted');
  }
});

test('propagation delay and exhausted empty polling are inconclusive, never confirmed absence', async () => {
  for (const becomesVisible of [true, false]) {
    let calls = 0;
    const report = await probe(async () => json(++calls > 2 && becomesVisible ? [UPDATE] : []));
    assert.equal(calls, 8);
    assert.equal(report.observations[0].authenticatedLookup.visibility, 'not-observed');
    assert.equal(report.observations.at(-1).authenticatedLookup.visibility, becomesVisible ? 'visible' : 'not-observed');
    assert.equal(report.outcome, 'inconclusive');
    assert.equal(report.reason, 'polling-exhausted');
  }
});

test('HTTP failures and redirects are inconclusive without reading or forwarding their bodies', async () => {
  for (const status of [301, 302, 307, 308, 401, 403, 404, 429, 500, 503]) {
    const report = await probe(async () => ({
      status,
      get body() { assert.fail('Error bodies must not be read'); },
      get headers() { assert.fail('Response headers must not be read'); },
    }));
    const lookup = report.observations[0].authenticatedLookup;
    assert.equal(lookup.status, status < 400 ? 'redirect' : [401, 403].includes(status) ? 'authentication-failure' : 'http-failure');
    assert.equal(lookup.httpStatus, status);
    assert.equal(lookup.visibility, 'unknown');
    assert.equal(report.outcome, 'inconclusive');
  }
});

test('malformed responses and uncertain channel identities are inconclusive', async () => {
  for (const body of [null, {}, { updates: [] }, [null], [{}], [{ ...UPDATE, pluginId: 1 }],
    [{ ...UPDATE, version: null }], [{ ...UPDATE, channel: undefined }], [{ ...UPDATE, id: TOKEN }],
    [{ ...UPDATE, id: -1 }], [{ ...UPDATE, id: Number.MAX_SAFE_INTEGER + 1 }]]) {
    const report = await probe(async () => json(body));
    assert.equal(report.observations[0].authenticatedLookup.status, 'malformed-response');
    assert.equal(report.outcome, 'inconclusive');
  }
  const invalidJson = await probe(async () => new Response(`<html>${TOKEN}</html>`));
  assert.equal(invalidJson.observations[0].publicLookup.status, 'malformed-response');
  const missingChannel = await probe(async () => json([{ ...UPDATE, channel: null }]));
  assert.equal(missingChannel.observations[0].publicLookup.status, 'channel-unavailable');
  const missingId = await probe(async () => json([{ ...UPDATE, id: undefined }]));
  assert.equal(missingId.observations[0].publicLookup.visibility, 'visible');
  assert.deepEqual(missingId.observations[0].publicLookup.updateIds, []);
});

test('response byte and identity limits make oversized data inconclusive', async () => {
  const oversized = await probe(async () => new Response(' '.repeat(PROBE_LIMITS.responseBytes + 1)));
  assert.equal(oversized.observations[0].authenticatedLookup.status, 'response-too-large');
  const manyIds = await probe(async () => json(Array.from({ length: PROBE_LIMITS.updateIds + 1 }, (_, index) => ({ ...UPDATE, id: index + 1 }))));
  assert.equal(manyIds.observations[0].authenticatedLookup.status, 'too-many-matches');
  assert.equal(manyIds.outcome, 'inconclusive');
});

test('transport failures and raw throwing accessors never escape as diagnostics', async () => {
  for (const fetchImpl of [
    async () => { throw new Error(`${TOKEN} raw transport body`); },
    async () => ({ get status() { throw new Error(TOKEN); } }),
    async () => new Response(new ReadableStream({ start(controller) { controller.error(new Error(TOKEN)); } })),
  ]) {
    const report = await probe(fetchImpl);
    assert.equal(report.observations[0].authenticatedLookup.status, 'transport-failure');
    assert.equal(report.outcome, 'inconclusive');
    assert.ok(!JSON.stringify(report).includes(TOKEN));
  }
});

test('both a stalled request and stalled body have a deadline even if they ignore abort', async () => {
  for (const fetchImpl of [
    () => new Promise(() => {}),
    async () => new Response(new ReadableStream({ start() {}, cancel() { return new Promise(() => {}); } })),
  ]) {
    const started = performance.now();
    const report = await probe(fetchImpl, { requestTimeoutMs: 5 });
    assert.ok(performance.now() - started < 2_000);
    assert.equal(report.observations.length, 4);
    assert.equal(report.observations[0].authenticatedLookup.status, 'timeout');
    assert.equal(report.outcome, 'inconclusive');
  }
});

test('the overall deadline stops polling and shrinks the final request allowance', async () => {
  let time = 0;
  let calls = 0;
  const sleeps = [];
  const report = await probe(async () => { calls++; return json([]); }, {
    now: () => time, deadlineMs: 12,
    pollIntervalMs: 10,
    sleep: async (ms) => { sleeps.push(ms); time += ms; },
  });
  assert.deepEqual(sleeps, [10, 2]);
  assert.equal(report.observations.length, 2);
  assert.equal(calls, 4);
  assert.equal(report.reason, 'deadline');
  assert.equal(report.elapsedMs, 12);
  let stalledTime = 0;
  const started = performance.now();
  const stalled = await probe(() => {
    stalledTime = 5;
    return new Promise(() => {});
  }, { deadlineMs: 5, now: () => stalledTime });
  assert.ok(performance.now() - started < 2_000);
  assert.equal(stalled.reason, 'deadline');
  assert.equal(stalled.observations.length, 1);
});

test('production polling is capped at four pairs and three fixed pauses', async () => {
  const sleeps = [];
  const report = await probe(async () => json([]), {
    pollIntervalMs: 1e9,
    sleep: async (ms) => { sleeps.push(ms); },
  });
  assert.deepEqual(sleeps, [5_000, 5_000, 5_000]);
  assert.equal(report.observations.length, 4);
  assert.equal(PROBE_LIMITS.deadlineMs, 60_000);
});

test('invalid versions and a missing token make no requests', async () => {
  for (const version of [undefined, '', '1.0.4\n', 'latest', '1.0.4-beta', `1.0.4|${TOKEN}`]) {
    const report = await probeJetBrainsVisibility(version, options(() => assert.fail('Unexpected GET')));
    assert.equal(report.reason, 'invalid-version');
    assert.equal(report.version, 'invalid');
  }
  const report = await probe(async () => assert.fail('Unexpected GET'), { token: '' });
  assert.equal(report.reason, 'missing-token');
});

test('the summary contains only allowlisted identities, times, visibility and closed status values', async () => {
  const writes = [];
  await runJetBrainsVisibilityProbe({
    version: VERSION, summaryPath: 'summary', ...options(async () => json([{
      ...UPDATE, approve: false, notes: `${TOKEN} RAW BODY`,
      authorization: TOKEN, status: TOKEN, url: `https://example.com/${TOKEN}`,
    }], { headers: { Authorization: TOKEN, 'X-Raw-Header': 'RAW HEADER' } })),
    appendSummary: async (...args) => { writes.push(args); },
  });
  assert.equal(writes.length, 1);
  const [destination, summary] = writes[0];
  assert.equal(destination, 'summary');
  for (const forbidden of [TOKEN, 'RAW BODY', 'RAW HEADER', 'authorization', 'headers', 'notes', 'approve', 'example.com']) {
    assert.ok(!summary.includes(forbidden), forbidden);
  }
  const report = JSON.parse(summary.split('```json\n')[1].split('\n```')[0]);
  assert.deepEqual(Object.keys(report).sort(), ['channel', 'elapsedMs', 'observations', 'outcome', 'pendingStatus', 'pluginId', 'pluginXmlId', 'reason', 'startedAt', 'version']);
  assert.equal(new Date(report.startedAt).toISOString(), report.startedAt);
  for (const observation of report.observations) {
    assert.deepEqual(Object.keys(observation).sort(), ['attempt', 'authenticatedLookup', 'completedAtMs', 'observedAtMs', 'publicLookup']);
    for (const lookup of [observation.publicLookup, observation.authenticatedLookup]) {
      assert.deepEqual(Object.keys(lookup).sort(), ['httpStatus', 'status', 'updateIds', 'visibility']);
    }
  }
});

test('summary write failures, internal failures and reflected credentials do not escape', async () => {
  await assert.doesNotReject(runJetBrainsVisibilityProbe({
    version: VERSION, summaryPath: 'summary', ...options(async () => json([])),
    appendSummary: async () => { throw new Error(TOKEN); },
  }));
  await assert.doesNotReject(runJetBrainsVisibilityProbe({
    version: VERSION, ...options(async () => json([])), now: () => { throw new Error(TOKEN); },
  }));
  let summary;
  await runJetBrainsVisibilityProbe({
    version: VERSION, token: '123456', summaryPath: 'summary', pollIntervalMs: 0,
    fetchImpl: async () => json([UPDATE]),
    appendSummary: async (_, value) => { summary = value; },
  });
  assert.ok(!summary.includes('123456'));
});

test('the workflow command exits successfully and leaves publication outputs and files alone', async () => {
  const workflow = yaml.load(await readFile('.github/workflows/release.yml', 'utf8'));
  const step = workflow.jobs['publish-jetbrains'].steps.find((item) => item.name === 'Observe JetBrains post-upload visibility');
  const dir = await mkdtemp(path.join(os.tmpdir(), 'jetbrains-probe-'));
  try {
    const output = path.join(dir, 'output');
    const envFile = path.join(dir, 'env');
    const archive = path.join(dir, 'plugin.zip');
    const summary = path.join(dir, 'summary');
    for (const file of [output, envFile, archive]) await writeFile(file, 'untouched');
    for (const summaryPath of [summary, dir]) {
      const result = spawnSync('bash', ['-e', '-c', step.run], {
        encoding: 'utf8', timeout: 10_000,
        env: { ...process.env, VERSION: `invalid-${TOKEN}`, JETBRAINS_PUBLISH_TOKEN: TOKEN,
          GITHUB_STEP_SUMMARY: summaryPath, GITHUB_OUTPUT: output, GITHUB_ENV: envFile, VERIFIED_ARCHIVE: archive },
      });
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stdout, '');
      assert.equal(result.stderr, '');
    }
    const preload = path.join(dir, 'transport.cjs');
    await writeFile(preload, `
      const timers = require('node:timers/promises');
      timers.setTimeout = async () => {};
      require('node:module').syncBuiltinESMExports();
      if (process.env.PROBE_FIXTURE_KIND === 'stalled') {
        const originalSetTimeout = globalThis.setTimeout;
        globalThis.setTimeout = (fn, ms) => originalSetTimeout(fn, ms === 60000 ? 30 : ms);
        setInterval(() => {}, 1000);
      }
      globalThis.fetch = async () => {
        if (process.env.PROBE_FIXTURE_KIND === 'stalled') return new Promise(() => {});
        if (process.env.PROBE_FIXTURE_KIND === 'error') throw new Error(process.env.JETBRAINS_PUBLISH_TOKEN);
        return new Response(JSON.stringify([{
          pluginId: 35704, version: '1.0.4', channel: '', id: 123456,
          notes: process.env.JETBRAINS_PUBLISH_TOKEN,
        }]), { headers: { Authorization: process.env.JETBRAINS_PUBLISH_TOKEN } });
      };
    `);
    for (const kind of ['success', 'error', 'stalled']) {
      const result = spawnSync('bash', ['-e', '-c', step.run], {
        encoding: 'utf8', timeout: 10_000,
        env: { ...process.env, VERSION, JETBRAINS_PUBLISH_TOKEN: TOKEN,
          GITHUB_STEP_SUMMARY: summary, GITHUB_OUTPUT: output, GITHUB_ENV: envFile,
          // NODE_OPTIONS treats a backslash inside quotes as an escape, so use forward slashes for Windows paths.
          NODE_OPTIONS: `--require="${preload.replaceAll('\\', '/')}"`, PROBE_FIXTURE_KIND: kind },
      });
      assert.equal(result.status, 0, `${kind}: ${result.stderr}`);
      assert.equal(result.stdout, '');
      assert.equal(result.stderr, '');
    }
    for (const file of [output, envFile, archive]) assert.equal(await readFile(file, 'utf8'), 'untouched');
    const summaryText = await readFile(summary, 'utf8');
    assert.ok(!summaryText.includes(TOKEN));
    assert.ok(summaryText.includes('"visibility": "visible"'));
    assert.ok(summaryText.includes('"status": "transport-failure"'));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

function condition(expression, steps, jobSucceeded) {
  const code = expression.replace(/^\$\{\{\s*|\s*\}\}$/g, '')
    .replaceAll(/steps\.([\w-]+)/g, (_, name) => `steps[${JSON.stringify(name)}]`);
  return new Function('steps', 'success', `return Boolean(${code});`)(steps, () => jobSucceeded);
}

test('the probe immediately follows actual successful publication in the release environment', async () => {
  const workflow = yaml.load(await readFile('.github/workflows/release.yml', 'utf8'));
  const job = workflow.jobs['publish-jetbrains'];
  const index = job.steps.findIndex((step) => step.name === 'Publish the JetBrains plugin');
  const publishing = job.steps[index];
  const observation = job.steps[index + 1];
  assert.equal(job.environment, 'release');
  assert.ok(publishing.id);
  assert.equal(observation.name, 'Observe JetBrains post-upload visibility');
  assert.equal(observation['continue-on-error'], true);
  assert.equal(observation['timeout-minutes'], 2);
  assert.deepEqual(observation.env, {
    VERSION: '${{ needs.verify.outputs.version }}',
    JETBRAINS_PUBLISH_TOKEN: '${{ secrets.JETBRAINS_PUBLISH_TOKEN }}',
  });
  for (const state of ['success', 'skipped', 'failure', 'cancelled']) {
    for (const succeeded of [true, false]) {
      assert.equal(condition(observation.if, { [publishing.id]: { outcome: state, conclusion: 'success' } }, succeeded), state === 'success' && succeeded);
    }
  }
});

test('the probe cannot change the existing publication choice or bypass a failure', async () => {
  const workflow = yaml.load(await readFile('.github/workflows/release.yml', 'utf8'));
  const job = workflow.jobs['publish-jetbrains'];
  const guard = job.steps.find((step) => step.id === 'jetbrains-version');
  const publishing = job.steps.find((step) => step.name === 'Publish the JetBrains plugin');
  assert.equal(guard['continue-on-error'], undefined);
  assert.equal(publishing['continue-on-error'], undefined);
  for (const exists of ['true', 'false', undefined]) {
    assert.equal(condition(publishing.if, { [guard.id]: { outputs: { exists } } }, true), exists === 'false');
  }
  assert.equal(await hasJetBrainsVersion(VERSION, async () => json([])), false);
  assert.equal(await hasJetBrainsVersion(VERSION, async () => json([UPDATE])), true);
  await assert.rejects(hasJetBrainsVersion(VERSION, async () => new Response('', { status: 403 })));
  const observation = job.steps[job.steps.indexOf(publishing) + 1];
  // Execute the parsed workflow conditions with Actions outcome and failure semantics.
  // Commands use local adapters so these cases cannot publish a real update.
  async function runTail({ listed = false, lookupFails = false, publishFails = false, probeFails = false }) {
    const state = {};
    let succeeded = true;
    let uploads = 0;
    let probes = 0;
    const execute = async (step, command) => {
      if (!succeeded || (step.if && !condition(step.if, state, succeeded))) {
        if (step.id) state[step.id] = { outcome: 'skipped', outputs: {} };
        return;
      }
      try {
        const outputs = await command();
        if (step.id) state[step.id] = { outcome: 'success', outputs };
      } catch {
        if (step.id) state[step.id] = { outcome: 'failure', outputs: {} };
        if (!step['continue-on-error']) succeeded = false;
      }
    };
    await execute(guard, async () => ({ exists: String(await hasJetBrainsVersion(VERSION, async () => {
      if (lookupFails) throw new Error('Lookup failed');
      return json(listed ? [UPDATE] : []);
    })) }));
    await execute(publishing, async () => { uploads++; if (publishFails) throw new Error('Upload failed'); });
    await execute(observation, async () => { probes++; if (probeFails) throw new Error('Probe failed'); });
    return { result: succeeded ? 'success' : 'failure', uploads, probes };
  }
  assert.deepEqual(await runTail({}), { result: 'success', uploads: 1, probes: 1 });
  assert.deepEqual(await runTail({ probeFails: true }), { result: 'success', uploads: 1, probes: 1 });
  assert.deepEqual(await runTail({ listed: true }), { result: 'success', uploads: 0, probes: 0 });
  assert.deepEqual(await runTail({ lookupFails: true }), { result: 'failure', uploads: 0, probes: 0 });
  assert.deepEqual(await runTail({ publishFails: true }), { result: 'failure', uploads: 1, probes: 0 });
  const final = workflow.jobs.release;
  const inputs = { dry_run: false, publish_jetbrains: true };
  const needs = Object.fromEntries(final.needs.map((name) => [name, { result: 'success' }]));
  const finalCondition = final.if.replace(/^\$\{\{\s*|\s*\}\}$/g, '')
    .replaceAll(/needs\.([\w-]+)/g, (_, name) => `needs[${JSON.stringify(name)}]`);
  const releaseAllowed = () => new Function('inputs', 'needs', 'cancelled', `return Boolean(${finalCondition});`)(inputs, needs, () => false);
  assert.equal(releaseAllowed(), true);
  needs['publish-jetbrains'].result = 'failure';
  assert.equal(releaseAllowed(), false);
});
