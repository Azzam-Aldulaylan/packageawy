/**
 * Pure derivations for the dashboard's four summary cards (Total, Updates
 * Available, Affected packages, Needs Attention) and the per-row predicates
 * that back their click-to-filter behavior.
 *
 * See severityDisplay.ts for why this lives under src/host rather than
 * webview/src. Everything here reads only fields already present on
 * `PackageRow`: no additional fetch, no re-running preflight, no calling
 * npm/the registry. Card counts must stay cheap because they are recomputed
 * on every render of the currently loaded rows.
 */

import type { PackageRow, ScanDataAvailability, Severity } from '../core/types.js';
import { classifyRowUpdate } from './updateClassification.js';
import { rowHasKev, type KevMatches } from './kevPresentation.js';

export type SummaryFilterId = 'all' | 'updates' | 'vulnerabilities' | 'attention';

export interface SummaryMetrics {
  total: number;
  updatesAvailable: number;
  majorUpdates: number;
  minorUpdates: number;
  patchUpdates: number;
  otherUpdates: number;
  vulnerable: number;
  /** Distinct npm advisory records + flagged package pairs reachable from the direct dependency rows. */
  advisoryFindings: number;
  /** Published reports, counted once across all reached packages. */
  knownVulnerabilities: number;
  knownVulnerabilitySeverities: Record<Severity, number>;
  criticalAdvisoryFindings: number;
  highAdvisoryFindings: number;
  moderateAdvisoryFindings: number;
  lowAdvisoryFindings: number;
  infoAdvisoryFindings: number;
  /** Direct dependencies grouped by their worst reachable severity. */
  criticalVulnerabilities: number;
  highVulnerabilities: number;
  moderateVulnerabilities: number;
  lowVulnerabilities: number;
  infoVulnerabilities: number;
  needsAttention: number;
  additionalUrgentPackages?: number;
  deprecatedCount: number;
  /**
   * Registry dependencies with no installed version (missing from the
   * lockfile, or no lockfile at all), so their updates were never checked.
   * Workspace, file, git and tarball dependencies are not counted: they have
   * no registry versions to check.
   */
  notChecked: number;
}

export interface SummaryCardValue {
  count: number | string;
  subtitle: string;
}

/**
 * A newer version than what's installed exists, per `npm outdated` semantics:
 * Wanted (highest in-range) differing from Current, or Latest (highest
 * stable overall) differing from Current: the latter is what surfaces an
 * update sitting outside the declared range (a major bump).
 *
 * A row with no resolved `current` (workspace link, file:/git: specifier, no
 * lockfile, ...) has nothing to compare against, so it never counts as
 * having an update: that mirrors the Action column, which never offers an
 * upgrade for the same rows (see isSafeUpgradeTarget).
 */
export function rowHasUpdate(row: PackageRow): boolean {
  if (row.current === null) return false;
  const wantedDiffers = row.wanted !== null && row.wanted !== row.current;
  const latestDiffers = row.latest !== null && row.latest !== row.current;
  return wantedDiffers || latestDiffers;
}

/** Whether the available update crosses a semver major boundary. See updateClassification.ts. */
export function rowIsMajorUpdate(row: PackageRow): boolean {
  return classifyRowUpdate(row) === 'major';
}

export function rowHasVulnerability(row: PackageRow): boolean {
  return row.worstSeverity !== null;
}

/**
 * Actionable beyond merely being outdated, using only what `PackageRow`
 * already carries: a critical/high advisory, or an upstream deprecation
 * notice. Compatibility conflicts and blocked upgrades are not represented
 * on `PackageRow` at all today (that analysis runs later, during the
 * upgrade-assistant preflight): this deliberately does not invent a signal
 * the domain model doesn't yet expose.
 */
export function rowNeedsAttention(row: PackageRow, matches?: KevMatches): boolean {
  if (row.worstSeverity === 'critical' || row.worstSeverity === 'high') return true;
  if (row.deprecated !== undefined) return true;
  return rowHasKev(row, matches);
}

const CARD_PREDICATES: Record<Exclude<SummaryFilterId, 'all'>, (row: PackageRow) => boolean> = {
  updates: rowHasUpdate,
  vulnerabilities: rowHasVulnerability,
  attention: rowNeedsAttention,
};

/** The row-level test a given card's selection applies to the table: `all` matches everything. */
export function summaryFilterPredicate(filter: SummaryFilterId, matches?: KevMatches): (row: PackageRow) => boolean {
  if (filter === 'all') return () => true;
  if (filter === 'attention' && matches !== undefined) return row => rowNeedsAttention(row, matches);
  return CARD_PREDICATES[filter];
}

function countSeverity(rows: readonly PackageRow[], severity: Severity): number {
  return rows.reduce((count, row) => (row.worstSeverity === severity ? count + 1 : count), 0);
}

export function summaryMetrics(rows: readonly PackageRow[], matches?: KevMatches): SummaryMetrics {
  let updatesAvailable = 0;
  let majorUpdates = 0;
  let minorUpdates = 0;
  let patchUpdates = 0;
  let otherUpdates = 0;
  let vulnerable = 0;
  let needsAttention = 0;
  let additionalUrgentPackages = 0;
  let deprecatedCount = 0;
  const advisoryFindingKeys = new Set<string>();
  const reports = new Map<string, Severity>();
  const advisoryFindingCounts: Record<Severity, number> = {
    critical: 0,
    high: 0,
    moderate: 0,
    low: 0,
    info: 0,
  };

  for (const row of rows) {
    if (rowHasUpdate(row)) {
      updatesAvailable += 1;
      const updateKind = classifyRowUpdate(row);
      if (updateKind === 'major') majorUpdates += 1;
      else if (updateKind === 'minor') minorUpdates += 1;
      else if (updateKind === 'patch') patchUpdates += 1;
      else otherUpdates += 1;
    }
    if (rowHasVulnerability(row)) vulnerable += 1;
    for (const attributed of row.advisories) {
      const advisory = attributed.advisory;
      reports.set(`${typeof advisory.id}:${String(advisory.id)}`, advisory.severity);
      const findingKey = `${typeof advisory.id}:${String(advisory.id)}\u0000${attributed.flaggedPackage}`;
      if (!advisoryFindingKeys.has(findingKey)) {
        advisoryFindingKeys.add(findingKey);
        advisoryFindingCounts[advisory.severity] += 1;
      }
    }
    const knownExploited = rowHasKev(row, matches);
    if (rowNeedsAttention(row) || knownExploited) needsAttention += 1;
    if (knownExploited && row.worstSeverity !== 'critical' && row.worstSeverity !== 'high') {
      additionalUrgentPackages += 1;
    }
    if (row.deprecated !== undefined) deprecatedCount += 1;
  }

  const knownVulnerabilitySeverities: Record<Severity, number> = { critical: 0, high: 0, moderate: 0, low: 0, info: 0 };
  for (const severity of reports.values()) knownVulnerabilitySeverities[severity] += 1;
  return {
    knownVulnerabilities: reports.size,
    knownVulnerabilitySeverities,
    total: rows.length,
    updatesAvailable,
    majorUpdates,
    minorUpdates,
    patchUpdates,
    otherUpdates,
    vulnerable,
    advisoryFindings: advisoryFindingKeys.size,
    criticalAdvisoryFindings: advisoryFindingCounts.critical,
    highAdvisoryFindings: advisoryFindingCounts.high,
    moderateAdvisoryFindings: advisoryFindingCounts.moderate,
    lowAdvisoryFindings: advisoryFindingCounts.low,
    infoAdvisoryFindings: advisoryFindingCounts.info,
    criticalVulnerabilities: countSeverity(rows, 'critical'),
    highVulnerabilities: countSeverity(rows, 'high'),
    moderateVulnerabilities: countSeverity(rows, 'moderate'),
    lowVulnerabilities: countSeverity(rows, 'low'),
    infoVulnerabilities: countSeverity(rows, 'info'),
    needsAttention,
    ...(additionalUrgentPackages > 0 ? { additionalUrgentPackages } : {}),
    deprecatedCount,
    notChecked: rows.filter(isUncheckedRegistryRow).length,
  };
}

/**
 * The second line under each card's headline count: every card's version of
 * "why should I care," never filler. `null` means the card has nothing worth
 * saying beyond its count.
 */

export function updatesCardSubtitle(metrics: SummaryMetrics): string {
  if (metrics.updatesAvailable === 0) return 'Up to date';
  const counts: [string, number][] = [
    ['major', metrics.majorUpdates],
    ['minor', metrics.minorUpdates],
    ['patch', metrics.patchUpdates],
    ['other', metrics.otherUpdates],
  ];
  return counts
    .filter(([, count]) => count > 0)
    .map(([category, count]) => `${count} ${category}`)
    .join(' · ');
}

function incompleteCount(known: number): string {
  return known === 0 ? '—' : `≥${known}`;
}

function isUncheckedRegistryRow(row: PackageRow): boolean {
  return row.current === null && (row.unresolvable === undefined || row.unresolvable === 'no-lockfile');
}

export function updatesCardValue(metrics: SummaryMetrics, availability: ScanDataAvailability): SummaryCardValue {
  // "Up to date" would be a claim about packages whose versions were never
  // compared, so unchecked packages make the count a lower bound instead.
  if (availability.updates === 'complete' && metrics.notChecked > 0) {
    return {
      count: incompleteCount(metrics.updatesAvailable),
      subtitle: `${metrics.notChecked} package${metrics.notChecked === 1 ? '' : 's'} not checked`,
    };
  }
  if (availability.updates === 'complete') {
    return { count: metrics.updatesAvailable, subtitle: updatesCardSubtitle(metrics) };
  }
  const unavailable = availability.unavailableUpdatePackages.length;
  return {
    count: incompleteCount(metrics.updatesAvailable),
    subtitle: `${unavailable} package update check${unavailable === 1 ? '' : 's'} unavailable`,
  };
}

const SEVERITY_LABELS: Record<Severity, string> = {
  critical: 'critical',
  high: 'high',
  moderate: 'moderate',
  low: 'low',
  info: 'info',
};

/**
 * Report severities account for the known-vulnerability total. The
 * headline remains the number of affected direct dependencies because that
 * is what selecting the card filters in the table.
 */
export function vulnerabilitiesCardSubtitle(metrics: SummaryMetrics): string {
  if (metrics.vulnerable === 0) return 'No known vulnerabilities';
  const findingCounts: [keyof typeof SEVERITY_LABELS, number][] = [
    ['critical', metrics.knownVulnerabilitySeverities.critical],
    ['high', metrics.knownVulnerabilitySeverities.high],
    ['moderate', metrics.knownVulnerabilitySeverities.moderate],
    ['low', metrics.knownVulnerabilitySeverities.low],
    ['info', metrics.knownVulnerabilitySeverities.info],
  ];
  const findingBreakdown = findingCounts
    .filter(([, count]) => count > 0)
    .map(([severity, count]) => `${count} ${SEVERITY_LABELS[severity]}`)
    .join(' · ');
  if (metrics.knownVulnerabilities > 0) {
    return `${metrics.knownVulnerabilities} known vulnerabilit${metrics.knownVulnerabilities === 1 ? 'y' : 'ies'}\n${findingBreakdown}`;
  }

  // Defensive fallback for a partially-constructed PackageRow carrying a
  // worst severity without its attributed advisory records.
  const rootCounts: [keyof typeof SEVERITY_LABELS, number][] = [
    ['critical', metrics.criticalVulnerabilities],
    ['high', metrics.highVulnerabilities],
    ['moderate', metrics.moderateVulnerabilities],
    ['low', metrics.lowVulnerabilities],
    ['info', metrics.infoVulnerabilities],
  ];
  return `Highest severity: ${rootCounts
    .filter(([, count]) => count > 0)
    .map(([severity, count]) => `${count} ${SEVERITY_LABELS[severity]}`)
    .join(' · ')}`;
}

export function vulnerabilitiesCardValue(
  metrics: SummaryMetrics,
  availability: ScanDataAvailability
): SummaryCardValue {
  if (availability.advisories === 'complete') {
    return { count: metrics.vulnerable, subtitle: vulnerabilitiesCardSubtitle(metrics) };
  }
  if (availability.advisories === 'partial') {
    return { count: incompleteCount(metrics.vulnerable), subtitle: 'Install dependencies to complete security checks' };
  }
  if (availability.advisories === 'off') return { count: 'Off', subtitle: 'Security checks are turned off' };
  return { count: '—', subtitle: 'Advisory data unavailable' };
}

/**
 * Deliberately different vocabulary from vulnerabilitiesCardSubtitle's own
 * "N critical · N high": Needs Attention and Vulnerabilities overlap in
 * data (a critical/high row counts toward both), so reading as two
 * differently-worded summaries matters for the cards not to look like the
 * same count twice. "Urgent" names the category this card is about
 * (act on this), where the Vulnerabilities card names the specific
 * severities.
 */
export function attentionCardSubtitle(metrics: SummaryMetrics): string {
  if (metrics.needsAttention === 0) return 'Nothing needs attention';
  const parts: string[] = [];
  const urgent = metrics.criticalVulnerabilities + metrics.highVulnerabilities + (metrics.additionalUrgentPackages ?? 0);
  if (urgent > 0) parts.push(`${urgent} urgent`);
  if (metrics.deprecatedCount > 0) parts.push(`${metrics.deprecatedCount} deprecated`);
  return parts.join(' · ');
}

export function attentionCardValue(metrics: SummaryMetrics, availability: ScanDataAvailability): SummaryCardValue {
  if (availability.advisories === 'complete') {
    return { count: metrics.needsAttention, subtitle: attentionCardSubtitle(metrics) };
  }
  if (availability.advisories === 'partial') {
    return { count: incompleteCount(metrics.needsAttention), subtitle: 'Install dependencies to complete security checks' };
  }
  if (availability.advisories === 'off') {
    // No advisory facts exist, so only deprecations count here, and that count is exact.
    return { count: metrics.needsAttention, subtitle: attentionCardSubtitle(metrics) };
  }
  return { count: incompleteCount(metrics.needsAttention), subtitle: 'Advisory data unavailable' };
}
