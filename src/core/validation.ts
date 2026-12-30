/**
 * Shared runtime validation for untrusted data: originally lived only in
 * src/host/webviewProtocol.ts (the postMessage boundary), extracted here
 * because disk persistence (workspaceState/globalState) is a second,
 * independent untrusted-input boundary that deserves the identical rigor: a
 * corrupted `PackageRow` read back from a cache file is exactly as
 * dangerous as a forged one arriving over postMessage. Both boundaries
 * import from here rather than duplicating (and risking drifting) the same
 * shape checks.
 *
 * No `vscode` import, ever. See webviewProtocol.ts's rule for why.
 */

import type {
  AttributedAdvisory,
  Advisory,
  AdvisoryIdentifier,
  PackageRow,
  PatchedVersionResult,
  ScanDataAvailability,
  Severity,
  UnresolvableReason,
} from './types.js';
import type { DependencyFinding, FindingConfidence, FindingSeverity } from './hygiene/types.js';
import { REGISTRY_SETTING, registryHost } from './diagnostics.js';
import { isImmutableJson } from './immutableJson.js';

/** A failure flattened for transport or persistence. Never a live Error instance. */
export interface ProtocolError {
  code: string;
  message: string;
}

export const SEVERITIES: ReadonlySet<string> = new Set<Severity>([
  'critical',
  'high',
  'moderate',
  'low',
  'info',
]);

export const UNRESOLVABLE_REASONS: ReadonlySet<string> = new Set<UnresolvableReason>([
  'workspace-link',
  'file',
  'git',
  'alias',
  'tarball',
  'no-lockfile',
]);

const ADVISORY_IDENTIFIER_TYPES: ReadonlySet<string> = new Set(['CVE', 'GHSA']);
const MAX_ADVISORY_IDENTIFIERS = 16;
const CVE_IDENTIFIER_PATTERN = /^CVE-\d{4}-\d{4,}$/;
const GHSA_IDENTIFIER_PATTERN = /^GHSA-[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}$/;

function isAdvisoryIdentifier(value: unknown): value is AdvisoryIdentifier {
  if (!isRecord(value)) return false;
  const type = value['type'];
  const identifier = value['value'];
  if (
    typeof type !== 'string' ||
    !ADVISORY_IDENTIFIER_TYPES.has(type) ||
    typeof identifier !== 'string' ||
    identifier.length === 0 ||
    identifier.length > 64
  ) return false;
  return type === 'CVE' ? CVE_IDENTIFIER_PATTERN.test(identifier) : GHSA_IDENTIFIER_PATTERN.test(identifier);
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function isStringOrNull(value: unknown): value is string | null {
  return value === null || typeof value === 'string';
}

/**
 * An absent optional field is valid. A present one must have the right type.
 * `null` is rejected rather than treated as absent, neither the webview nor
 * a correctly-written cache entry ever writes it, so its presence means the
 * payload did not come from us.
 */
export function isAbsentOr(value: unknown, check: (v: unknown) => boolean): boolean {
  return value === undefined || check(value);
}

export function isProtocolError(value: unknown): value is ProtocolError {
  return isRecord(value) && typeof value['code'] === 'string' && typeof value['message'] === 'string';
}

export function isAdvisory(value: unknown): value is Advisory {
  if (!isRecord(value)) return false;
  const id = value['id'];
  const identifiers = value['identifiers'];
  return (
    (typeof id === 'number' || typeof id === 'string') &&
    typeof value['severity'] === 'string' &&
    SEVERITIES.has(value['severity']) &&
    typeof value['title'] === 'string' &&
    typeof value['url'] === 'string' &&
    typeof value['vulnerableVersions'] === 'string' &&
    (identifiers === undefined ||
      (Array.isArray(identifiers) &&
        identifiers.length <= MAX_ADVISORY_IDENTIFIERS &&
        identifiers.every(isAdvisoryIdentifier)))
  );
}

export function isPatchedVersionResult(value: unknown): value is PatchedVersionResult {
  if (!isRecord(value)) return false;
  const status = value['status'];
  if (status === 'none' || status === 'unknown') return Object.keys(value).length === 1;
  if (status === 'known') {
    return Object.keys(value).length === 2 && typeof value['version'] === 'string';
  }
  return false;
}

export function isAttributedAdvisory(value: unknown): value is AttributedAdvisory {
  if (!isRecord(value)) return false;
  const path = value['path'];
  const flaggedVersion = value['flaggedVersion'];
  return (
    isAdvisory(value['advisory']) &&
    typeof value['flaggedPackage'] === 'string' &&
    Array.isArray(path) &&
    path.every((segment) => typeof segment === 'string') &&
    (flaggedVersion === null || typeof flaggedVersion === 'string') &&
    isPatchedVersionResult(value['patchedVersion'])
  );
}

const UPGRADE_REASONS: ReadonlySet<string> = new Set(['security-fix', 'update']);

// Cache only successful shape checks of graphs with private deep-immutability
// provenance. A mutable, caller-frozen, or replacement array always revalidates.
const validatedRows = new WeakSet<object>();
const standardObjectKeys = new Set([
  'constructor', '__defineGetter__', '__defineSetter__', 'hasOwnProperty', '__lookupGetter__',
  '__lookupSetter__', 'isPrototypeOf', 'propertyIsEnumerable', 'toString', 'valueOf', '__proto__', 'toLocaleString',
]);
export function isPackageRows(value: unknown): value is PackageRow[] {
  if (!Array.isArray(value)) return false;
  // Optional/missing fields are read by the shared guards. Added inherited
  // fields can change those reads even on frozen own data, so never memoize
  // while Object.prototype could supply one of the schema's field names.
  const immutable = isImmutableJson(value) && Object.getPrototypeOf(Object.prototype) === null &&
    Object.getOwnPropertyNames(Object.prototype).every(key => standardObjectKeys.has(key));
  if (immutable && validatedRows.has(value)) return true;
  if (!value.every(isPackageRow)) return false;
  if (immutable) validatedRows.add(value);
  return true;
}

export function isPackageRow(value: unknown): value is PackageRow {
  if (!isRecord(value)) return false;
  const advisories = value['advisories'];
  const worstSeverity = value['worstSeverity'];
  const upgradeTo = value['upgradeTo'];
  const upgradeReason = value['upgradeReason'];
  return (
    typeof value['name'] === 'string' &&
    isAbsentOr(value['registryName'], v => typeof v === 'string' && v.length > 0) &&
    isStringOrNull(value['current']) &&
    isStringOrNull(value['wanted']) &&
    isStringOrNull(value['latest']) &&
    typeof value['dev'] === 'boolean' &&
    typeof value['optional'] === 'boolean' &&
    typeof value['range'] === 'string' &&
    isStringOrNull(upgradeTo) &&
    // `upgradeReason` is null exactly when `upgradeTo` is. See PackageRow's doc.
    (upgradeTo === null ? upgradeReason === null : typeof upgradeReason === 'string' && UPGRADE_REASONS.has(upgradeReason)) &&
    (worstSeverity === null ||
      (typeof worstSeverity === 'string' && SEVERITIES.has(worstSeverity))) &&
    Array.isArray(advisories) &&
    advisories.every(isAttributedAdvisory) &&
    isAbsentOr(value['advisoryCoverage'], (v) => v === 'complete' || v === 'partial') &&
    isAbsentOr(value['description'], (v) => typeof v === 'string') &&
    isAbsentOr(value['license'], (v) => typeof v === 'string') &&
    isAbsentOr(value['deprecated'], (v) => typeof v === 'string') &&
    isAbsentOr(
      value['unresolvable'],
      (v) => typeof v === 'string' && UNRESOLVABLE_REASONS.has(v)
    )
  );
}

export function isScanDataAvailability(value: unknown): value is ScanDataAvailability {
  if (!isRecord(value)) return false;
  const updates = value['updates'];
  const advisories = value['advisories'];
  const unavailable = value['unavailableUpdatePackages'];
  if (updates !== 'complete' && updates !== 'partial') return false;
  if (advisories !== 'complete' && advisories !== 'partial' && advisories !== 'unavailable' && advisories !== 'off') {
    return false;
  }
  if (!Array.isArray(unavailable) || !unavailable.every((name) => typeof name === 'string' && name !== '')) return false;
  const unavailableNames = new Set(unavailable);
  if (unavailableNames.size !== unavailable.length) return false;
  if (!isAbsentOr(value['blockedRegistryUpdates'], v => isRecord(v) && Object.entries(v).every(
    ([name, key]) => unavailableNames.has(name) && typeof key === 'string' && REGISTRY_SETTING.test(key)))) return false;
  if (!isAbsentOr(value['signInRequired'], (v) => isRegistryFailureGroups(v, unavailableNames, 'https'))) return false;
  if (!isAbsentOr(value['insecureRegistries'], (v) => isRegistryFailureGroups(v, unavailableNames, 'http'))) return false;
  if (!isAbsentOr(value['registryConnectionFailures'], (v) => isRegistryFailureGroups(v, unavailableNames, 'https', true))) return false;
  return updates === 'complete' ? unavailable.length === 0 : unavailable.length > 0;
}

/** Each unavailable package occurs in at most one group of the given notice. */
function isRegistryFailureGroups(
  value: unknown, unavailable: ReadonlySet<string>, protocol: 'http' | 'https', withReason = false
): boolean {
  if (!Array.isArray(value) || value.length === 0) return false;
  const hosts = new Set<string>();
  const seen = new Set<string>();
  return value.every((group: unknown) => {
    if (!isRecord(group)) return false;
    const host = group['registryHost'];
    const packages = group['packages'];
    if (typeof host !== 'string' || host === '') return false;
    if (registryHost(`${protocol}://${host}`) !== host) return false;
    const reason = group['reason'];
    if (withReason && reason !== 'certificate' && reason !== 'refused' && reason !== 'network') return false;
    const key = withReason ? `${String(reason)}:${host}` : host;
    if (hosts.has(key)) return false;
    hosts.add(key);
    if (!Array.isArray(packages) || packages.length === 0) return false;
    return packages.every((name: unknown) => {
      if (typeof name !== 'string' || !unavailable.has(name) || seen.has(name)) return false;
      seen.add(name);
      return true;
    });
  });
}

// ------------------------------------------------------- hygiene findings

const FINDING_KINDS: ReadonlySet<string> = new Set(['deprecated', 'likely-unused']);
const FINDING_CONFIDENCES: ReadonlySet<string> = new Set<FindingConfidence>(['high', 'medium', 'low']);
const FINDING_SEVERITIES: ReadonlySet<string> = new Set<FindingSeverity>(['info', 'warning', 'attention']);

function isDeprecatedEvidence(value: Record<string, unknown>): boolean {
  return (
    value['kind'] === 'deprecated' &&
    typeof value['message'] === 'string' &&
    isAbsentOr(value['suggestedReplacement'], (v) => typeof v === 'string')
  );
}

function isLikelyUnusedEvidence(value: Record<string, unknown>): boolean {
  return (
    value['kind'] === 'likely-unused' &&
    typeof value['reason'] === 'string' &&
    typeof value['scannedFileCount'] === 'number' &&
    typeof value['truncated'] === 'boolean'
  );
}

export function isDependencyFinding(value: unknown): value is DependencyFinding {
  if (!isRecord(value)) return false;
  const kind = value['kind'];
  if (typeof kind !== 'string' || !FINDING_KINDS.has(kind)) return false;
  if (typeof value['packageName'] !== 'string') return false;
  if (typeof value['summary'] !== 'string') return false;
  if (!isAbsentOr(value['confidence'], (v) => typeof v === 'string' && FINDING_CONFIDENCES.has(v))) return false;
  if (typeof value['severity'] !== 'string' || !FINDING_SEVERITIES.has(value['severity'])) return false;

  const evidence = value['evidence'];
  if (!isRecord(evidence)) return false;
  if (kind === 'deprecated') return isDeprecatedEvidence(evidence);
  return isLikelyUnusedEvidence(evidence);
}
