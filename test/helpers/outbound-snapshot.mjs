import { immutableJsonArray, immutableJsonCopy, createImmutableAttributionList, immutablePatchedVersion } from '../../out/core/immutableJson.js';
import { toDashboardData } from '../../out/host/dashboardData.js';
import { PersistentProjectCacheStore } from '../../out/core/cache/projectCacheStore.js';
import { CACHE_SCHEMA_VERSION } from '../../out/core/cache/schema.js';

// Matches attribution.ts: advisory facts are shared across roots, while each
// attribution, path and patched-version result belongs to its own row.
export function outboundSnapshot(advisoriesPerRow = 50, beforeProduce = () => {}, produce = toDashboardData) {
  const advisories = Array.from({ length: advisoriesPerRow }, (_, id) => ({
    id, severity: 'high', title: `Advisory ${id}`, url: `https://example.com/advisory/${id}`,
    vulnerableVersions: '<2.0.0',
  }));
  const message = {
    status: 'ready', sessionEpoch: 'benchmark',
    delivery: { kind: 'broadcast', projectId: 'project', epoch: 'benchmark' },
    data: {
      generatedAt: '2026-12-04T00:00:00.000Z',
      rows: Array.from({ length: 500 }, (_, index) => ({
        name: `package-${index}`, current: '1.0.0', wanted: '1.0.0', latest: '2.0.0',
        dev: false, optional: false, range: '^1.0.0', worstSeverity: 'high',
        upgradeTo: '2.0.0', upgradeReason: 'security-fix',
        advisories: advisories.map(advisory => ({
          advisory, flaggedPackage: 'transitive', flaggedVersion: '1.0.0',
          path: [`package-${index}`, 'transitive'], patchedVersion: { status: 'known', version: '2.0.0' },
        })),
      })),
      availability: { updates: 'complete', advisories: 'complete', unavailableUpdatePackages: [] },
      project: { id: 'project', label: 'project', manifestPath: 'package.json' }, canChangeProject: false,
      extensionVersion: 'test', builtAt: 'test', hygieneFindings: [],
    },
  };
  const { data } = message;
  beforeProduce(data.rows);
  message.data = produce(data, data.project, data.canChangeProject,
    { extensionVersion: data.extensionVersion, builtAt: data.builtAt }, data.generatedAt);
  return message;
}

export function validationTimings(validate, message, samples = 31) {
  for (let i = 0; i < 10; i++) {
    if (!validate(message)) throw new Error('Benchmark payload must be valid');
  }
  const elapsed = [];
  const cpu = [];
  for (let i = 0; i < samples; i++) {
    const cpuStart = process.cpuUsage();
    const start = performance.now();
    if (!validate(message)) throw new Error('Benchmark payload must be valid');
    elapsed.push(performance.now() - start);
    const usage = process.cpuUsage(cpuStart);
    cpu.push((usage.user + usage.system) / 1000);
  }
  elapsed.sort((a, b) => a - b);
  cpu.sort((a, b) => a - b);
  return { medianMs: elapsed[Math.floor(elapsed.length / 2)], medianCpuMs: cpu[Math.floor(cpu.length / 2)] };
}

// Exercise the same immutable factories as attribution.ts, remediation.ts and
// pipeline.ts. Timing starts BEFORE these run, including the placeholder entry
// and the patched entry that replaces it. Main uses the equivalent plain copies.
export function constructPipelineSnapshot(advisoriesPerRow, produce = toDashboardData, immutable = true) {
  const array = immutable ? immutableJsonArray : (...values) => values;
  const own = immutable ? immutableJsonCopy : value => value;
  const list = () => {
    if (immutable) return createImmutableAttributionList();
    const entries = [];
    return { append: (advisory, flaggedPackage, flaggedVersion, path, patchedVersion) =>
      entries.push({ advisory, flaggedPackage, flaggedVersion, path, patchedVersion }), finish: () => entries };
  };
  const patch = immutable ? immutablePatchedVersion : (status, version) => status === 'known' ? { status, version } : { status };
  const advisories = own(Array.from({ length: advisoriesPerRow }, (_, id) => ({
    id, severity: 'high', title: `Advisory ${id}`, url: `https://example.com/advisory/${id}`, vulnerableVersions: '<2.0.0',
  })));
  const rows = array(...Array.from({ length: 500 }, (_, index) => {
    const path = immutable ? array(`package-${index}`, 'transitive') : undefined;
    const entries = list();
    for (const advisory of advisories) entries.append(advisory, 'transitive', '1.0.0',
      path ?? array(`package-${index}`, 'transitive'), patch('unknown'));
    const patched = list();
    for (const entry of entries.finish()) patched.append(entry.advisory, entry.flaggedPackage, entry.flaggedVersion,
      entry.path, patch('known', '2.0.0'));
    return own({
      name: `package-${index}`, current: '1.0.0', wanted: '1.0.0', latest: '2.0.0',
      dev: false, optional: false, range: '^1.0.0', worstSeverity: 'high',
      upgradeTo: '2.0.0', upgradeReason: 'security-fix', advisories: patched.finish(),
    });
  }));
  const source = { rows, availability: { updates: 'complete', advisories: 'complete', unavailableUpdatePackages: [] }, hygieneFindings: [] };
  return { status: 'ready', sessionEpoch: 'benchmark',
    delivery: { kind: 'broadcast', projectId: 'project', epoch: 'benchmark' },
    data: produce(source, { id: 'project', label: 'project', manifestPath: 'package.json' }, false,
      { extensionVersion: 'test', builtAt: 'test' }, '2026-12-04T00:00:00.000Z') };
}

// Same collection persisted by PersistentProjectCacheStore. Fixture creation
// models a previous session's write; each timed read parses these bytes anew.
export function snapshotCacheText(advisoriesPerRow) {
  const { data } = constructPipelineSnapshot(advisoriesPerRow, (source) => source, false);
  return JSON.stringify({ schemaVersion: CACHE_SCHEMA_VERSION, entries: [['project', {
    ...data, generatedAt: '2026-12-04T00:00:00.000Z', lockfilePath: null,
    sourceFingerprint: { manifestHash: 'manifest', lockfileHash: 'lockfile', lockfilePath: null },
  }]] });
}

export function hydrateSnapshot(text, CacheStore = PersistentProjectCacheStore, encoded = true) {
  const store = new CacheStore({ get: () => encoded ? text : JSON.parse(text), update: async () => {} });
  const snapshot = store.get('project');
  if (!snapshot) throw new Error('Benchmark cache must hydrate');
  return snapshot;
}

export function constructHydratedSnapshot(snapshot, produce = toDashboardData) {
  return { status: 'ready', sessionEpoch: 'benchmark',
    delivery: { kind: 'broadcast', projectId: 'project', epoch: 'benchmark' },
    data: produce(snapshot, { id: 'project', label: 'project', manifestPath: 'package.json' }, false,
      { extensionVersion: 'test', builtAt: 'test' }, snapshot.generatedAt) };
}

export function snapshotTimings(construct, validate, { warmups = 10, samples = 31, hydrate } = {}) {
  const timings = [];
  for (let index = 0; index < warmups + samples; index++) {
    const cpuStart = process.cpuUsage();
    const start = performance.now();
    const hydrated = hydrate?.();
    const hydration = performance.now();
    const message = construct(hydrated);
    const construction = performance.now();
    if (!validate(message)) throw new Error('Benchmark payload must be valid');
    const validation = performance.now();
    const serialized = JSON.stringify(message);
    const end = performance.now();
    const usage = process.cpuUsage(cpuStart);
    if (serialized.length === 0) throw new Error('Benchmark must serialize its payload');
    if (index >= warmups) timings.push({ hydrationMs: hydrate ? hydration - start : 0,
      constructionMs: construction - (hydrate ? hydration : start), validationMs: validation - construction,
      serializationMs: end - validation, totalMs: end - start, totalCpuMs: (usage.user + usage.system) / 1000 });
  }
  const median = key => timings.map(timing => timing[key]).sort((a, b) => a - b)[Math.floor(samples / 2)];
  return Object.fromEntries(Object.keys(timings[0]).map(key => [key, median(key)]));
}
