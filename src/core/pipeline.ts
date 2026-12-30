/**
 * The composition root for the table's data.
 *
 * Chains the manifest and lockfile graph, version fetching, and the advisory
 * stages (bulk advisories, attribution, severity, fixAvailable) into
 * PackageRow[]. Each stage is already written to fail per-item rather than
 * per-batch. This file's job is to keep that property end to end, so that a
 * dead registry, an unreachable npm, or a single 404 degrades one column
 * instead of emptying the table.
 *
 * Nothing here may import 'vscode'. See types.ts.
 */

import { immutableJsonArray, immutableJsonCopy } from './immutableJson.js';

import semver from 'semver';

import type { AuditRunner } from './audit/npmAudit.js';
import { runNpmAudit, mapFixAvailableToDirectDependencies, auditUnavailableReasonFor } from './audit/npmAudit.js';
import type { AuditUnavailableReason, DiagnosticArea } from './diagnostics.js';
import { registryHost, versionListFailureFromFetch } from './diagnostics.js';
import { worstSeverity, resolveUpgradeTarget } from './advisories/aggregate.js';
import { advisoryCoverageByRoot, attributeAdvisories } from './advisories/attribution.js';
import { attachPatchedVersions, distinctFlaggedPackages } from './advisories/remediation.js';
import { buildBulkRequestBody, fetchBulkAdvisories } from './advisories/bulk.js';
import { enrichGitHubAdvisories } from './advisories/githubIdentifiers.js';
import type { GitHubAdvisoryEvidence } from './advisories/githubIdentifiers.js';
import { directNodes } from './lockfile/parse.js';
import { buildDependencyGraph } from './lockfile/build.js';
import { npmAlias } from './lockfile/identity.js';
import { computeGraphHygieneFindings } from './hygiene/index.js';
import type { DependencyFinding } from './hygiene/index.js';
import { isCatalogSpecifier, parseManifest } from './manifest/parse.js';
import type { PerformanceRecorder } from './performance/measurement.js';
import { NOOP_PERFORMANCE_RECORDER } from './performance/measurement.js';
import { instrumentEtagStore, instrumentHttpClient } from './pipelineInstrumentation.js';
import type { HttpClient } from './registry/http.js';
import { FetchError } from './registry/http.js';
import type { EtagStore, VersionRequest } from './registry/versions.js';
import { fetchAllVersions, fetchPackument } from './registry/versions.js';
import type { PackumentDoc } from './registry/versions.js';
import { DEFAULT_CONCURRENCY, runPool } from './registry/pool.js';
import { limitMetadataRequests } from './registry/requestLimiter.js';
import { scanResources } from './registry/scanResources.js';
import { BlockedRegistryError, registryForPackage } from './registry/npmrc.js';
import { resolveUpgradeCandidate } from './upgrade/candidate.js';
import type { Advisory, AttributedAdvisory, FixAvailable, PackageRow, RegistryConnectionFailureGroup, ScanDataAvailability, VersionInfo } from './types.js';
import type { PackageManagerKind, ResolvedRegistry } from './types.js';

export interface BuildPackageRowsOptions {
  /** Absolute path to the directory holding package.json. */
  root: string;
  manifestText: string;
  /** Raw lockfile text, or null when no lockfile exists. */
  lockfileText: string | null;
  packageManager?: PackageManagerKind;
  importerId?: string;
  /** Resolved from .npmrc: version data only. Advisories always go to npm. */
  registry: string;
  /**
   * Full .npmrc routing, including `@scope:registry` overrides. When given,
   * every registry metadata request in the scan goes to the package's own
   * registry, so scoped names never reach the default registry.
   */
  resolvedRegistry?: ResolvedRegistry;
  /**
   * Called once per failed registry lookup or npm audit run, with allowlisted
   * codes only, so the host can write a troubleshooting line through
   * src/core/diagnostics.ts. Never receives raw error messages.
   */
  onDiagnostic?: (entry: { area: DiagnosticArea; code: string; packageName?: string; registryUrl?: string }) => void;
  httpClient: HttpClient;
  etagStore: EtagStore;
  /** Omit entirely to skip the optional `npm audit` enrichment. */
  auditRunner?: AuditRunner;
  /**
   * Defaults to true so an accidentally omitted npm runner remains visible as
   * degraded coverage. Set false only when npm audit is genuinely not
   * applicable, currently the pnpm host path.
   */
  auditUnavailableWhenOmitted?: boolean;
  /**
   * True when the project has no lockfile its package manager would read
   * (package-lock.json or npm-shrinkwrap.json for npm, pnpm-lock.yaml for
   * pnpm). Audit runs with --package-lock-only, so a failure then is reported
   * as 'no-lockfile' from this evidence rather than guessed from npm's output.
   */
  lockfileMissing?: boolean;
  /**
   * Defaults to true. False means the project turned the public advisory
   * check off: no package names go to the bulk advisory endpoint or GitHub,
   * npm audit does not run, and availability reports advisories as 'off'.
   */
  publicAdvisoryCheck?: boolean;
  /** Re-read immediately before each advisory chunk is dispatched. */
  publicAdvisoryCheckEnabled?: () => boolean;
  concurrency?: number;
  signal?: AbortSignal;
  /** Local diagnostics only. The default recorder is a zero-allocation no-op. */
  performance?: PerformanceRecorder;
  /** Real, observable progress only. Never a fabricated percentage. */
  onProgress?: (progress: ScanProgress) => void;
}

export type ScanProgressStage =
  | 'manifest'
  | 'dependency-graph'
  | 'versions'
  | 'advisories'
  | 'patched-versions'
  | 'npm-audit'
  | 'rows';

export interface ScanProgress {
  stage: ScanProgressStage;
  completed?: number;
  total?: number;
}

export interface BuildPackageRowsResult {
  rows: PackageRow[];
  /** Completeness of the update/advisory facts represented by these rows. */
  availability: ScanDataAvailability;
  /** Set when the bulk fetch failed outright. Rows are still returned, without advisory data. */
  advisoriesError?: FetchError;
  /** True when no runner was given, or audit failed / returned unparseable output. */
  auditUnavailable?: boolean;
  /** Why audit was unavailable. Set only alongside `auditUnavailable`. */
  auditUnavailableReason?: AuditUnavailableReason;
  /**
   * Deprecated findings: deterministic, and
   * therefore cheap enough to compute on every scan (see
   * src/core/hygiene/index.ts). Likely-unused findings are never included
   * here. They require an on-demand workspace scan (see src/core/usage/).
   */
  hygieneFindings: DependencyFinding[];
}

/**
 * Cancellation is not a degraded-data case like a dead registry or missing
 * npm: it means the caller no longer wants a result at all. Every other
 * failure here is swallowed into `advisoriesError`/`auditUnavailable` so rows
 * still render. An abort instead stops the whole call, checked at each stage
 * boundary so a signal firing mid-run doesn't let later stages keep going and
 * hand back rows built from a mix of fresh and abandoned work.
 */
function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted === true) {
    throw new FetchError('CANCELLED', 'buildPackageRows was aborted');
  }
}

export async function buildPackageRows(
  options: BuildPackageRowsOptions
): Promise<BuildPackageRowsResult> {
  const { root, manifestText, lockfileText, registry, signal } = options;
  const recorder = options.performance ?? NOOP_PERFORMANCE_RECORDER;
  const resources = scanResources(options.httpClient, options.etagStore, signal);
  const httpClient = instrumentHttpClient(resources.httpClient, recorder);
  const metadataClient = limitMetadataRequests(httpClient, options.concurrency);
  const etagStore = instrumentEtagStore(resources.etagStore, recorder);
  const resolvedRegistry = options.resolvedRegistry;
  const registryFor = (name: string): string =>
    resolvedRegistry === undefined ? registry : registryForPackage(resolvedRegistry, name);
  throwIfAborted(signal);

  options.onProgress?.({ stage: 'manifest' });
  const endManifest = recorder.start('manifest parse');
  const manifest = parseManifest(manifestText);
  endManifest({ 'direct dependencies': manifest.dependencies.length });
  recorder.setMetadata('direct dependencies', manifest.dependencies.length);

  options.onProgress?.({ stage: 'dependency-graph' });
  const graph = buildDependencyGraph({
    root,
    manifest,
    lockfileText,
    packageManager: options.packageManager ?? 'npm',
    ...(options.importerId === undefined ? {} : { importerId: options.importerId }),
    performance: recorder,
  });
  const roots = directNodes(graph);
  const advisoryCoverage = advisoryCoverageByRoot(graph);
  recorder.setMetadata('graph nodes', graph.nodes.size);

  const packumentPromises = new Map<string, Promise<PackumentDoc>>();
  const loadPackument = async (
    name: string,
    reason: 'version resolution' | 'patched version' | 'upgrade-target fallback',
    requestSignal?: AbortSignal
  ): Promise<PackumentDoc> => {
    const cached = packumentPromises.get(name);
    if (cached !== undefined) {
      recorder.increment('scan-local packument hits');
      return cached;
    }
    recorder.increment(`packument requests for ${reason}`);
    const pending = fetchPackument(metadataClient, etagStore, registryFor(name), name, requestSignal);
    packumentPromises.set(name, pending);
    return pending;
  };

  // npm audit is subprocess-bound and independent of registry metadata. Start
  // it as soon as the normalized graph provides the direct-name allow-list,
  // then consume its optional fixAvailable enrichment at the original stage.
  const advisoryEnabled = (): boolean => options.publicAdvisoryCheck !== false && (options.publicAdvisoryCheckEnabled?.() ?? true);
  const advisoryCheckOff = !advisoryEnabled();
  type AuditOutcome = { fixes: Map<string, FixAvailable>; unavailable: boolean; reason?: AuditUnavailableReason };
  const unavailableAudit = (reason: AuditUnavailableReason): AuditOutcome => ({
    fixes: new Map<string, FixAvailable>(),
    unavailable: true,
    // Without a lockfile, audit cannot run however npm itself failed.
    reason: options.lockfileMissing === true ? 'no-lockfile' : reason,
  });
  const auditPromise: Promise<AuditOutcome> = (() => {
    // npm audit sends the same inventory to the registry, so it follows the advisory setting.
    if (advisoryCheckOff) return Promise.resolve({ fixes: new Map(), unavailable: false });
    if (options.auditRunner === undefined) {
      return Promise.resolve(
        options.auditUnavailableWhenOmitted ?? true
          ? unavailableAudit('failed')
          : { fixes: new Map(), unavailable: false }
      );
    }
    options.onProgress?.({ stage: 'npm-audit' });
    const endAudit = recorder.start('npm audit');
    recorder.increment('package-manager subprocesses');
    return runNpmAudit(options.auditRunner, root, signal)
      .then((vulnerabilities) => ({
        fixes: mapFixAvailableToDirectDependencies(vulnerabilities, new Set(roots.map((node) => node.name))),
        unavailable: false,
      }))
      .catch((error: unknown) => {
        const outcome = unavailableAudit(auditUnavailableReasonFor(error));
        // A cancelled scan is not a failure worth logging.
        if (signal?.aborted !== true) options.onDiagnostic?.({ area: 'npm-audit', code: outcome.reason ?? 'failed' });
        return outcome;
      })
      .finally(() => {
        endAudit();
      });
  })();

  // The bulk advisory request depends only on the normalized graph. Start it
  // alongside version metadata instead of placing its network latency behind
  // every /latest request. This adds one bounded request (to npm's advisory
  // endpoint) while metadata GETs share their own request budget.
  let knownFlaggedPackages = new Set<string>();
  let advisoryRequestSettled = advisoryCheckOff;
  if (!advisoryCheckOff) options.onProgress?.({ stage: 'advisories' });
  const advisoryPromise: Promise<{
    advisoriesByName: Map<string, Advisory[]>;
    evidenceByGhsa?: Map<string, GitHubAdvisoryEvidence>;
    advisoriesError?: FetchError;
  }> = (async () => {
    if (advisoryCheckOff) return { advisoriesByName: new Map<string, Advisory[]>() };
    const bulkRequestBody = buildBulkRequestBody(graph);
    const endAdvisoryRequest = recorder.start('bulk advisory request');
    let advisoriesByName = new Map<string, Advisory[]>();
    let evidenceByGhsa = new Map<string, GitHubAdvisoryEvidence>();
    let advisoriesError: FetchError | undefined;
    try {
      const npmAdvisories = await fetchBulkAdvisories(httpClient, bulkRequestBody, signal, advisoryEnabled);
      knownFlaggedPackages = distinctFlaggedPackages(attributeAdvisories(graph, npmAdvisories));
      for (const name of knownFlaggedPackages) {
        // Keep the original promise in the map, including failures. Only the
        // patched-version stage consumes its result and reports progress.
        loadPackument(name, 'patched version', signal).catch(() => {});
      }
      ({ advisoriesByName, evidenceByGhsa } = await enrichGitHubAdvisories(httpClient, etagStore, npmAdvisories, signal));
    } catch (cause) {
      advisoriesError =
        cause instanceof FetchError
          ? cause
          : new FetchError('NETWORK', cause instanceof Error ? cause.message : String(cause));
    } finally {
      advisoryRequestSettled = true;
    }
    endAdvisoryRequest({ packages: advisoriesByName.size });
    recorder.setMetadata('advisory packages', advisoriesByName.size);
    return advisoriesError === undefined ? { advisoriesByName, evidenceByGhsa } : { advisoriesByName, advisoriesError };
  })();

  // --- versions -------------------------------------------------------
  // Unresolvable nodes (workspace links, file:/git: specifiers, no lockfile)
  // have no registry entry. Asking would be a guaranteed 404 presented to the
  // user as an error on a perfectly healthy dependency.
  const versionNodes = roots.filter((node) => node.unresolvable === undefined ||
    (node.unresolvable === 'alias' && node.registryName !== undefined && node.version !== null));
  const requests: VersionRequest[] = versionNodes.map((node) => ({
    name: node.registryName ?? node.name,
    range: npmAlias(node.range)?.range ?? node.range,
    installed: node.version,
    exactPinEligible: node.unresolvable === undefined && node.registryName === undefined &&
      npmAlias(node.range) === null && semver.valid(node.range) === node.range &&
      node.version === node.range && semver.prerelease(node.range) === null,
  }));

  const fetchOptions: Parameters<typeof fetchAllVersions>[0] = {
    client: metadataClient,
    store: etagStore,
    registry,
    registryFor,
    packumentLoader: (name, requestSignal) => loadPackument(name, 'version resolution', requestSignal),
    isFlagged: (name) => knownFlaggedPackages.has(name),
  };
  if (options.concurrency !== undefined) fetchOptions.limit = options.concurrency;
  if (signal !== undefined) fetchOptions.signal = signal;
  let resolvedVersions = 0;
  fetchOptions.onSettled = () => {
    resolvedVersions += 1;
    options.onProgress?.({ stage: 'versions', completed: resolvedVersions, total: requests.length });
  };

  options.onProgress?.({ stage: 'versions', completed: 0, total: requests.length });
  const endVersions = recorder.start('version metadata resolution');
  const settled = await fetchAllVersions(fetchOptions, requests);
  endVersions({ requests: requests.length });
  throwIfAborted(signal);
  const versionsByName = new Map<string, VersionInfo>();
  const unavailableUpdatePackages: string[] = [];
  const blockedRegistryUpdates = new Map<string, string>();
  const signInPackagesByHost = new Map<string, string[]>();
  const insecurePackagesByHost = new Map<string, string[]>();
  const connectionFailures = new Map<string, RegistryConnectionFailureGroup>();
  versionNodes.forEach((node, i) => {
    const result = settled[i];
    // A per-package failure is simply an absent entry: that row renders with
    // null wanted/latest and doesn't disturb any other row.
    if (result?.ok === true) {
      versionsByName.set(node.name, result.value);
      return;
    }
    unavailableUpdatePackages.push(node.name);
    if (result?.error instanceof BlockedRegistryError) {
      blockedRegistryUpdates.set(node.name, result.error.setting);
      return;
    }
    const code = result?.error.code ?? 'UNKNOWN';
    const registryUrl = registryFor(node.registryName ?? node.name);
    if (code !== 'CANCELLED' && signal?.aborted !== true) {
      options.onDiagnostic?.({
        area: 'update-check',
        code,
        packageName: node.name,
        registryUrl,
      });
    }
    const host = result?.error.registryHost;
    const status = result?.error.status;
    if (code === 'REGISTRY_AUTH_REQUIRED' && (status === 401 || status === 403) && host !== undefined) {
      const packages = signInPackagesByHost.get(host) ?? [];
      packages.push(node.name);
      signInPackagesByHost.set(host, packages);
    }
    if (versionListFailureFromFetch(code, registryUrl) === 'insecure-registry') {
      const insecureHost = registryHost(registryUrl);
      if (insecureHost === undefined) return;
      const packages = insecurePackagesByHost.get(insecureHost) ?? [];
      packages.push(node.name);
      insecurePackagesByHost.set(insecureHost, packages);
    }
    const reason = result?.error.connectionFailure;
    if (reason !== undefined && host !== undefined) {
      const key = `${reason}:${host}`;
      const group = connectionFailures.get(key) ?? { registryHost: host, packages: [], reason };
      group.packages.push(node.name);
      connectionFailures.set(key, group);
    }
  });
  throwIfAborted(signal);

  // --- advisories -----------------------------------------------------
  // If versions won the race, make the remaining wait explicit in the
  // loading UI instead of leaving it at "versions N of N".
  if (!advisoryRequestSettled) options.onProgress?.({ stage: 'advisories' });
  const { advisoriesByName, evidenceByGhsa, advisoriesError } = await advisoryPromise;
  throwIfAborted(signal);

  const endAttribution = recorder.start('advisory attribution');
  let attributed = attributeAdvisories(graph, advisoriesByName);
  endAttribution();

  // --- patched-version remediation ---------------------------------------
  // One packument fetch per distinct flagged package (not per row: a
  // transitive advisory's flagged package is rarely a direct dependency), so
  // this scales with how many packages actually carry a vulnerability, never
  // with the size of the dependency tree. Cached through the same EtagStore
  // as every other registry call. A failed fetch simply leaves that
  // package's advisories at the `unknown` placeholder attribution already set.
  const flaggedPackages = distinctFlaggedPackages(attributed);
  if (flaggedPackages.size > 0) {
    const packumentsByPackage = new Map<string, string[]>();
    const names = [...flaggedPackages];
    let completed = 0;
    options.onProgress?.({ stage: 'patched-versions', completed, total: names.length });
    const endPatchedVersions = recorder.start('patched-version metadata');
    const patchedSettled = await runPool(
      names,
      (name, poolSignal) => loadPackument(name, 'patched version', poolSignal),
      {
        limit: options.concurrency ?? DEFAULT_CONCURRENCY,
        ...(signal === undefined ? {} : { signal }),
        onSettled: () => {
          completed += 1;
          options.onProgress?.({ stage: 'patched-versions', completed, total: names.length });
        },
      }
    );
    names.forEach((name, index) => {
      const result = patchedSettled[index];
      if (result?.ok === true) packumentsByPackage.set(name, result.value.versions);
    });
    endPatchedVersions({ packages: names.length });
    attributed = attachPatchedVersions(attributed, packumentsByPackage, evidenceByGhsa);
  }
  throwIfAborted(signal);

  // --- audit enrichment (optional) -------------------------------------
  const audit = await auditPromise;
  const fixes = audit.fixes;
  const auditUnavailable = audit.unavailable;
  throwIfAborted(signal);

  // --- packument escalation, only where the fallback will use it --------
  // Version fetching is designed to avoid fetching the packument for every package
  // (31x the wire bytes, 54x the parse cost). The self-computed fallback needs
  // the full version list, but only for a direct dependency that is itself
  // flagged AND has no usable fixAvailable: usually a handful of packages,
  // and none at all when audit is healthy.
  const availableVersions = new Map<string, string[]>();
  const fallbackNodes = roots.filter((node) => {
    if (node.unresolvable !== undefined) return false;
    const own = attributed.get(node.name)?.some((a) => a.path.length === 1) ?? false;
    const fix = fixes.get(node.name);
    // An object names an explicit version and `false` says no fix exists, so
    // neither needs a version-list lookup. Boolean `true` names no version;
    // verify a clean candidate ourselves just as we do when audit is absent.
    const needsSelfComputedFix = fix === undefined || fix === true;
    return own && needsSelfComputedFix;
  });
  const fallbackSettled = await runPool(
    fallbackNodes,
    (node, poolSignal) => loadPackument(node.registryName ?? node.name, 'upgrade-target fallback', poolSignal),
    {
      limit: options.concurrency ?? DEFAULT_CONCURRENCY,
      ...(signal === undefined ? {} : { signal }),
    }
  );
  fallbackNodes.forEach((node, index) => {
    const result = fallbackSettled[index];
    availableVersions.set(node.name, result?.ok === true ? result.value.versions : []);
  });
  throwIfAborted(signal);

  // --- rows ------------------------------------------------------------
  options.onProgress?.({ stage: 'rows' });
  const endRows = recorder.start('row composition');
  const declaredByName = new Map(manifest.dependencies.map((dependency) => [dependency.name, dependency]));
  const rows: PackageRow[] = immutableJsonArray(...roots.map((node) => {
    const info = versionsByName.get(node.name);
    const advisories: AttributedAdvisory[] = attributed.get(node.name) ?? [];
    const fixAvailable = fixes.get(node.name);

    const securityTarget = resolveUpgradeTarget({
      installed: node.version,
      range: node.range,
      availableVersions: availableVersions.get(node.name) ?? [],
      advisories,
      ...(fixAvailable === undefined ? {} : { fixAvailable }),
    });
    const catalogOwned = isCatalogSpecifier(node.range);
    const candidate = blockedRegistryUpdates.has(node.name) ? null : resolveUpgradeCandidate({
      securityTarget,
      current: node.version,
      wanted: info?.wanted ?? null,
      latest: info?.latest ?? null,
    });

    const row: PackageRow = {
      name: node.name,
      ...(node.registryName === undefined ? {} : { registryName: node.registryName }),
      current: node.version,
      wanted: info?.wanted ?? null,
      latest: info?.latest ?? null,
      dev: node.dev,
      optional: declaredByName.get(node.name)?.optional ?? false,
      range: node.range,
      advisories,
      advisoryCoverage: advisoryCoverage.get(node.name) ?? 'partial',
      worstSeverity: worstSeverity(advisories),
      // A catalog specifier is owned by pnpm-workspace.yaml, and an npm:
      // alias would lose its declaration in an ordinary install. Neither is
      // offered an upgrade here.
      upgradeTo: catalogOwned || node.registryName !== undefined ? null : (candidate?.target ?? null),
      upgradeReason: catalogOwned || node.registryName !== undefined ? null : (candidate?.reason ?? null),
    };
    if (info?.description !== undefined) row.description = info.description;
    if (info?.license !== undefined) row.license = info.license;
    if (info?.deprecated !== undefined) row.deprecated = info.deprecated;
    if (node.unresolvable !== undefined) row.unresolvable = node.unresolvable;
    return immutableJsonCopy(row);
  }));

  const hygieneFindings = computeGraphHygieneFindings(rows);
  endRows({ rows: rows.length, 'hygiene findings': hygieneFindings.length });

  const availability: ScanDataAvailability = {
    updates: unavailableUpdatePackages.length === 0 ? 'complete' : 'partial',
    advisories: advisoryCheckOff ? 'off'
      : advisoriesError !== undefined ? 'unavailable'
      : [...advisoryCoverage.values()].includes('partial') ? 'partial' : 'complete',
    unavailableUpdatePackages,
  };
  if (blockedRegistryUpdates.size > 0) availability.blockedRegistryUpdates = Object.fromEntries(blockedRegistryUpdates);
  if (signInPackagesByHost.size > 0) {
    availability.signInRequired = [...signInPackagesByHost]
      .map(([registryHost, packages]) => ({ registryHost, packages }));
  }
  if (insecurePackagesByHost.size > 0) {
    availability.insecureRegistries = [...insecurePackagesByHost]
      .map(([registryHost, packages]) => ({ registryHost, packages }));
  }
  if (connectionFailures.size > 0) availability.registryConnectionFailures = [...connectionFailures.values()];
  const result: BuildPackageRowsResult = { rows, availability, hygieneFindings };
  if (advisoriesError !== undefined) result.advisoriesError = advisoriesError;
  if (auditUnavailable) {
    result.auditUnavailable = true;
    result.auditUnavailableReason = audit.reason ?? 'failed';
  }
  return result;
}
