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

for (const [count, budget] of [[10, 3], [50, 10]]) {
  test(`cached reopen overhead stays bounded for 500 rows with ${count} advisories each`, t => {
    const text = snapshotCacheText(count);
    // Main's actual format is a collection object decoded by storage. Its
    // loader validates that object; keep JSON.parse INSIDE the measurement.
    const baseline = snapshotTimings(snapshot => constructHydratedSnapshot(snapshot, baselineDashboardData), () => true,
      { hydrate: () => hydrateSnapshot(text, PersistentProjectCacheStore, false) });
    const current = snapshotTimings(constructHydratedSnapshot, isValidOutbound, { hydrate: () => hydrateSnapshot(text) });
    const addedMs = current.totalMs - baseline.totalMs;
    const addedCpuMs = current.totalCpuMs - baseline.totalCpuMs;
    t.diagnostic(JSON.stringify({ path: 'hydrated', advisoriesPerRow: count, baseline, current, addedMs, addedCpuMs }));
    assert.deepEqual(constructHydratedSnapshot(hydrateSnapshot(text)),
      constructHydratedSnapshot(hydrateSnapshot(text, PersistentProjectCacheStore, false), baselineDashboardData));
    assert.ok(addedCpuMs < budget * 2,
      `total added cached reopen CPU time was ${addedCpuMs.toFixed(2)} ms (local target ${budget} ms)`);
  });
}

for (const [count, budget] of [[10, 3], [50, 10]]) {
  test(`total snapshot overhead stays bounded for 500 rows with ${count} advisories each`, t => {
    const baseline = snapshotTimings(() => constructPipelineSnapshot(count, baselineDashboardData, false), () => true);
    const current = snapshotTimings(() => constructPipelineSnapshot(count), isValidOutbound);
    const addedCpuMs = current.totalCpuMs - baseline.totalCpuMs;
    const addedMs = current.totalMs - baseline.totalMs;
    t.diagnostic(JSON.stringify({ advisoriesPerRow: count, baseline, current, addedMs, addedCpuMs }));
    assert.deepEqual(constructPipelineSnapshot(count), constructPipelineSnapshot(count, baselineDashboardData, false));
    // Include ALL factory/audit/copy/freeze work and serialization, even when
    // it occurs upstream of toDashboardData. CPU excludes descheduling by other
    // test files. Allow 2x the local added-time budget on slower CI machines.
    assert.ok(addedCpuMs < budget * 2,
      `total added snapshot CPU time was ${addedCpuMs.toFixed(2)} ms (local target ${budget} ms)`);
  });
}
