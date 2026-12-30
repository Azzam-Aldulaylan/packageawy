import { advisoryCves, advisoryGhsa, normalizedIdentifier } from '../core/advisories/identifiers.js';
import type { AttributedAdvisory, KevMatch, PackageRow } from '../core/types.js';
import { isRecord } from '../core/validation.js';

type Finding = Pick<AttributedAdvisory, 'advisory' | 'flaggedPackage'>;
export type KevMatches = Readonly<Record<string, KevMatch>>;

export interface KevPresentation {
  checkedAt: number | null;
  checking: boolean;
  matches: KevMatches;
  unanswered: readonly string[];
}

export function kevFindingKey({ advisory, flaggedPackage }: Finding): string {
  return JSON.stringify([advisory.id, flaggedPackage]);
}

export function kevMatchFor(finding: Finding, matches: KevMatches | undefined): KevMatch | undefined {
  return matches?.[kevFindingKey(finding)];
}

export function rowHasKev(row: PackageRow, matches: KevMatches | undefined): boolean {
  return matches !== undefined && row.advisories.some(entry => kevMatchFor(entry, matches) !== undefined);
}

const kevDate = new Intl.DateTimeFormat('en-US', {
  month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC',
});

export function formatKevDate(date: string | number): string {
  return kevDate.format(typeof date === 'string' ? new Date(date) : date);
}

export function kevStatusText(row: PackageRow, kev: KevPresentation | null | undefined, now = Date.now()): string | undefined {
  if (kev == null) return undefined;
  const comparable = row.advisories.filter(({ advisory }) =>
    advisoryGhsa(advisory) !== undefined || advisoryCves(advisory).length > 0);
  if (comparable.length === 0) return undefined;
  if (kev.checkedAt === null) return kev.checking ? undefined : "CISA's list could not be loaded.";
  if (now - kev.checkedAt > 7 * 24 * 60 * 60 * 1_000) {
    return `CISA's list last checked on ${formatKevDate(kev.checkedAt)}.`;
  }
  if (kev.unanswered.length > 0 && comparable.every(entry => kev.unanswered.includes(kevFindingKey(entry)))) {
    return "These vulnerabilities could not be compared with CISA's list.";
  }
  return undefined;
}

export function isKevPresentation(value: unknown): value is KevPresentation {
  if (!isRecord(value)) return false;
  const { checkedAt, checking, matches, unanswered } = value;
  return (checkedAt === null || (typeof checkedAt === 'number' && Number.isFinite(new Date(checkedAt).getTime()))) &&
    typeof checking === 'boolean' && isRecord(matches) && Object.values(matches).every(isKevMatch) &&
    Array.isArray(unanswered) && unanswered.every((key: unknown) => typeof key === 'string');
}

export function isKevMatch(value: unknown): value is KevMatch {
  if (!isRecord(value)) return false;
  const { cve, dateAdded, relation } = value;
  return typeof cve === 'string' && normalizedIdentifier('CVE', cve)?.value === cve &&
    typeof dateAdded === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(dateAdded) && Number.isFinite(Date.parse(dateAdded)) &&
    (relation === 'own' || relation === 'upstream');
}
