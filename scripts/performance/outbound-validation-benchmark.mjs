/** Compile each checkout first; pass the separate origin/main checkout, then the saved pre-optimization checkout. */
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { constructPipelineSnapshot, constructHydratedSnapshot, snapshotCacheText, hydrateSnapshot, snapshotTimings } from '../../test/helpers/outbound-snapshot.mjs';
import { toDashboardData } from '../../out/host/dashboardData.js';
import { isValidOutbound } from '../../out/host/outboundValidation.js';
import assert from 'node:assert/strict';
import { PersistentProjectCacheStore } from '../../out/core/cache/projectCacheStore.js';

const require = createRequire(import.meta.url);
const [mainRoot, beforeRoot] = process.argv.slice(2);
if (!mainRoot) throw new Error('Usage: node scripts/performance/outbound-validation-benchmark.mjs <compiled-main-checkout> [compiled-before-checkout]');
const main = require(resolve(mainRoot, 'out/host/dashboardData.js')).toDashboardData;
const scenarios = [{ name: 'origin/main', produce: main, validate: () => true, immutable: false,
  store: require(resolve(mainRoot, 'out/core/cache/projectCacheStore.js')).PersistentProjectCacheStore }];
if (beforeRoot) scenarios.push({ name: 'B3 before',
  produce: require(resolve(beforeRoot, 'out/host/dashboardData.js')).toDashboardData,
  validate: require(resolve(beforeRoot, 'out/host/outboundValidation.js')).isValidOutbound, immutable: false,
  store: require(resolve(beforeRoot, 'out/core/cache/projectCacheStore.js')).PersistentProjectCacheStore });
scenarios.push({ name: 'B3 after', produce: toDashboardData, validate: isValidOutbound, immutable: true,
  store: PersistentProjectCacheStore });
const results = [];
for (const count of [10, 50]) {
  const expected = constructPipelineSnapshot(count, main, false);
  for (const scenario of scenarios) {
    if (scenario.name === 'B3 before') continue; // Saved for the cold-hydration comparison only.
    const construct = () => constructPipelineSnapshot(count, scenario.produce, scenario.immutable);
    assert.deepEqual(construct(), expected);
    results.push({ path: 'pipeline', scenario: scenario.name, rows: 500, advisoriesPerRow: count,
      ...snapshotTimings(construct, scenario.validate) });
  }
  const text = snapshotCacheText(count);
  for (const scenario of scenarios) {
    const hydrate = () => hydrateSnapshot(text, scenario.store, scenario.immutable);
    const construct = snapshot => constructHydratedSnapshot(snapshot, scenario.produce);
    assert.deepEqual(construct(hydrate()), expected);
    results.push({ path: 'hydrated', scenario: scenario.name, rows: 500, advisoriesPerRow: count,
      ...snapshotTimings(construct, scenario.validate, { hydrate }) });
  }
}
console.log(JSON.stringify({ node: process.version, benchmark: fileURLToPath(import.meta.url), warmups: 10, samples: 31, results }, null, 2));
