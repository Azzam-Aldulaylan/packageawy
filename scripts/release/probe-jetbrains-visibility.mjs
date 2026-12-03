// Advisory observations only. This script has no publication outputs.
import { appendFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const PLUGIN_ID = 35704;
const PLUGIN_XML_ID = 'io.github.azzamaldulaylan.packageawy';
const CHANNEL = '';
export const PROBE_LIMITS = Object.freeze({
  attempts: 4,
  deadlineMs: 60_000,
  requestTimeoutMs: 8_000,
  pollIntervalMs: 5_000,
  responseBytes: 256 * 1024,
  updateIds: 8,
});

class ProbeFailure extends Error {
  constructor(status) {
    super(status);
    this.status = status;
  }
}

function updatesObservation(updates, version) {
  if (!Array.isArray(updates) || updates.some((update) =>
    update?.pluginId !== PLUGIN_ID || typeof update.version !== 'string' ||
    (update.channel !== null && typeof update.channel !== 'string') ||
    (update.id !== undefined && (!Number.isSafeInteger(update.id) || update.id <= 0))
  )) throw new ProbeFailure('malformed-response');

  const exact = updates.filter((update) => update.version === version);
  if (exact.some((update) => update.channel === null)) throw new ProbeFailure('channel-unavailable');
  const matches = exact.filter((update) => update.channel === CHANNEL);
  const ids = [...new Set(matches.flatMap((update) => update.id === undefined ? [] : [update.id]))].sort((a, b) => a - b);
  if (ids.length > PROBE_LIMITS.updateIds) throw new ProbeFailure('too-many-matches');
  // approve, hidden and listed are not independent evidence of pending review.
  // The official PluginUpdateBean has no approval status contract:
  // https://github.com/JetBrains/plugin-repository-rest-client/blob/master/rest/src/main/kotlin/org/jetbrains/intellij/pluginRepository/model/PluginUpdateBean.kt
  return { status: 'ok', visibility: matches.length ? 'visible' : 'not-observed', updateIds: ids };
}

async function readUpdates(response) {
  if (!response.body) throw new ProbeFailure('malformed-response');
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > PROBE_LIMITS.responseBytes) throw new ProbeFailure('response-too-large');
      chunks.push(value);
    }
  } finally {
    // Cancellation must not extend the request deadline.
    reader.cancel().catch(() => {});
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new ProbeFailure('malformed-response');
  }
}

async function lookup(url, version, token, fetchImpl, timeoutMs) {
  const controller = new AbortController();
  let timer;
  let httpStatus;
  try {
    return await Promise.race([
      (async () => {
        const headers = { Accept: 'application/json' };
        if (token) headers.Authorization = `Bearer ${token}`;
        const response = await fetchImpl(url, {
          method: 'GET', headers, signal: controller.signal,
          redirect: 'manual', credentials: 'omit', cache: 'no-store',
        });
        if (!Number.isInteger(response.status) || response.status < 100 || response.status > 599) {
          throw new ProbeFailure('malformed-response');
        }
        httpStatus = response.status;
        if (httpStatus === 401 || httpStatus === 403) throw new ProbeFailure('authentication-failure');
        if (httpStatus >= 300 && httpStatus < 400) throw new ProbeFailure('redirect');
        if (httpStatus !== 200) throw new ProbeFailure('http-failure');
        return { ...updatesObservation(await readUpdates(response), version), httpStatus };
      })(),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new ProbeFailure('timeout')), timeoutMs);
      }),
    ]);
  } catch (error) {
    return {
      status: error instanceof ProbeFailure ? error.status : 'transport-failure',
      visibility: 'unknown', updateIds: [],
      ...(httpStatus === undefined ? {} : { httpStatus }),
    };
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}

// Overrides can only shorten the production bounds. They support local fixtures.
export async function probeJetBrainsVisibility(version, {
  token, fetchImpl = fetch, now = () => performance.now(), sleep = delay,
  deadlineMs = PROBE_LIMITS.deadlineMs,
  requestTimeoutMs = PROBE_LIMITS.requestTimeoutMs,
  pollIntervalMs = PROBE_LIMITS.pollIntervalMs,
} = {}) {
  const started = now();
  const startedAt = new Date().toISOString();
  const budget = Math.max(1, Math.min(deadlineMs, PROBE_LIMITS.deadlineMs));
  const deadline = started + budget;
  const observations = [];
  const report = (reason) => ({
    pluginId: PLUGIN_ID, pluginXmlId: PLUGIN_XML_ID,
    version: /^\d{1,6}\.\d{1,6}\.\d{1,6}$/.test(version ?? '') ? version : 'invalid',
    channel: 'stable', outcome: 'inconclusive', reason,
    pendingStatus: 'unavailable', startedAt, elapsedMs: Math.max(0, Math.round(now() - started)), observations,
  });
  if (!/^\d{1,6}\.\d{1,6}\.\d{1,6}$/.test(version ?? '')) return report('invalid-version');
  if (typeof token !== 'string' || !token.trim()) return report('missing-token');

  const url = new URL(`https://plugins.jetbrains.com/api/plugins/${PLUGIN_XML_ID}/updates`);
  url.searchParams.set('version', version);
  url.searchParams.set('family', 'intellij');
  for (let attempt = 1; attempt <= PROBE_LIMITS.attempts; attempt++) {
    const remaining = deadline - now();
    if (remaining <= 0) return report('deadline');
    const timeoutMs = Math.max(1, Math.min(requestTimeoutMs, PROBE_LIMITS.requestTimeoutMs, remaining));
    const observedAt = Math.max(0, Math.round(now() - started));
    const [publicLookup, authenticatedLookup] = await Promise.all([
      lookup(url, version, undefined, fetchImpl, timeoutMs),
      lookup(url, version, token, fetchImpl, timeoutMs),
    ]);
    observations.push({ attempt, observedAtMs: observedAt, completedAtMs: Math.max(0, Math.round(now() - started)), publicLookup, authenticatedLookup });
    if (now() >= deadline) return report('deadline');
    if (attempt < PROBE_LIMITS.attempts) {
      await sleep(Math.max(0, Math.min(pollIntervalMs, PROBE_LIMITS.pollIntervalMs, deadline - now())));
    }
  }
  // Visibility alone cannot establish pending status, propagation or approval.
  // Empty lists never confirm absence. Keep IDs and times for independent review.
  return report('polling-exhausted');
}

export async function runJetBrainsVisibilityProbe({
  version, token, summaryPath, fetchImpl = fetch, appendSummary = appendFile, ...options
}) {
  try {
    const report = await probeJetBrainsVisibility(version, { ...options, token, fetchImpl });
    if (summaryPath) {
      // Only constructed identities, numeric timings and closed status values reach disk.
      let summary = `\n### JetBrains post-upload visibility\n\nPending status is unavailable. Visibility does not prove pending review or absence.\n\n\`\`\`json\n${JSON.stringify(report, null, 2)}\n\`\`\`\n`;
      if (token) summary = summary.replaceAll(token, '[redacted]');
      await appendSummary(summaryPath, summary);
    }
  } catch {
    // Raw errors can contain credentials or response bodies. Never print them.
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  // Also bounds a stalled transport or summary write. This is always advisory.
  const watchdog = setTimeout(() => process.exit(0), PROBE_LIMITS.deadlineMs);
  try {
    await runJetBrainsVisibilityProbe({
      version: process.argv[2], token: process.env['JETBRAINS_PUBLISH_TOKEN'],
      summaryPath: process.env['GITHUB_STEP_SUMMARY'],
    });
  } finally {
    clearTimeout(watchdog);
    process.exit(0);
  }
}
