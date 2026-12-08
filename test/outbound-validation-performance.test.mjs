import test from 'node:test';
import assert from 'node:assert/strict';
import { isValidOutbound } from '../out/host/outboundValidation.js';
import { constructPipelineSnapshot, constructHydratedSnapshot, snapshotCacheText, hydrateSnapshot, snapshotTimings } from './helpers/outbound-snapshot.mjs';
import { PersistentProjectCacheStore } from '../out/core/cache/projectCacheStore.js';

// The fixed fixture's pre-B3 dashboard wrapper (verified against origin/main).
// It retains its original rows and has no outbound host validation.
export function baselineDashboardData(source, project, canChangeProject, build, generatedAt) {
  return { rows: source.rows, availability: source.availability, hygieneFindings: source.hygieneFindings ?? [],
    project, canChangeProject, ...build, generatedAt };
}

function median(values) {
  return [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];
}

function pairedSnapshotTimings(measureBaseline, measureCurrent) {
  const pairs = [];
  for (let index = 0; index < 5; index++) {
    // Alternate order so JIT, GC and changing runner load do not consistently
    // favor one implementation. Each call still warms up and uses fresh graphs.
    let baseline, current;
    if (index % 2 === 0) {
      baseline = measureBaseline();
      current = measureCurrent();
    } else {
      current = measureCurrent();
      baseline = measureBaseline();
    }
    pairs.push({ baseline, current, addedMs: current.totalMs - baseline.totalMs,
      addedCpuMs: current.totalCpuMs - baseline.totalCpuMs });
  }
  const summarize = side => Object.fromEntries(Object.keys(pairs[0][side])
    .map(key => [key, median(pairs.map(pair => pair[side][key]))]));
  return { baseline: summarize('baseline'), current: summarize('current'),
    addedMs: median(pairs.map(pair => pair.addedMs)),
    addedCpuMs: median(pairs.map(pair => pair.addedCpuMs)), pairs };
}

function assertOverhead(t, path, count, budget, timings) {
  const ci = Boolean(process.env.CI);
  // Windows process CPU counters advance in ~15.6 ms ticks, larger than the
  // small-fixture ceiling. Use paired wall medians there so a zero baseline
  // CPU reading cannot turn a single timer tick into a false regression.
  const useWallTime = process.platform === 'win32';
  const metric = useWallTime ? 'wall' : 'CPU';
  const addedMs = useWallTime ? timings.addedMs : timings.addedCpuMs;
  const baselineMs = useWallTime ? timings.baseline.totalMs : timings.baseline.totalCpuMs;
  // CI checks only large regressions: 5x the 3/10 ms local wall targets gives
  // 15/50 ms floors, comfortably above the observed 7.32/26.65 ms runner noise.
  // Above those floors, one extra baseline total catches a doubling of cost.
  // Local added-time ceilings remain 6/20 ms on every OS.
  const limitMs = ci ? Math.max(budget * 5, baselineMs) : budget * 2;
  const rule = `${useWallTime ? 'win32-paired-wall' : 'paired-cpu'}-${ci ? 'ci-large-regression-ceiling' : 'local-fixed-ceiling'}`;
  t.diagnostic(JSON.stringify({ path, advisoriesPerRow: count, platform: process.platform,
    ci, rule, metric, limitMs, ...timings }));
  assert.ok(addedMs < limitMs,
    `total added ${path} ${metric} time was ${addedMs.toFixed(2)} ms ` +
    `(limit ${limitMs.toFixed(2)} ms; local wall target ${budget} ms; CI ${ci}; rule ${rule})`);
}

for (const [count, budget] of [[10, 3], [50, 10]]) {
  test(`cached reopen overhead stays bounded for 500 rows with ${count} advisories each`, t => {
    const text = snapshotCacheText(count);
    // Main's actual format is a collection object decoded by storage. Its
    // loader validates that object; keep JSON.parse INSIDE the measurement.
    const timings = pairedSnapshotTimings(
      () => snapshotTimings(snapshot => constructHydratedSnapshot(snapshot, baselineDashboardData), () => true,
        { hydrate: () => hydrateSnapshot(text, PersistentProjectCacheStore, false) }),
      () => snapshotTimings(constructHydratedSnapshot, isValidOutbound, { hydrate: () => hydrateSnapshot(text) }));
    assertOverhead(t, 'hydrated', count, budget, timings);
    assert.deepEqual(constructHydratedSnapshot(hydrateSnapshot(text)),
      constructHydratedSnapshot(hydrateSnapshot(text, PersistentProjectCacheStore, false), baselineDashboardData));
  });
}

for (const [count, budget] of [[10, 3], [50, 10]]) {
  test(`total snapshot overhead stays bounded for 500 rows with ${count} advisories each`, t => {
    // Include ALL factory/audit/copy/freeze work and serialization, even when
    // it occurs upstream of toDashboardData.
    const timings = pairedSnapshotTimings(
      () => snapshotTimings(() => constructPipelineSnapshot(count, baselineDashboardData, false), () => true),
      () => snapshotTimings(() => constructPipelineSnapshot(count), isValidOutbound));
    assertOverhead(t, 'pipeline', count, budget, timings);
    assert.deepEqual(constructPipelineSnapshot(count), constructPipelineSnapshot(count, baselineDashboardData, false));
  });
}
