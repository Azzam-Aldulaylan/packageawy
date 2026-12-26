import type { Advisory } from '../types.js';
import type { GitHubAdvisoryEvidence } from './githubIdentifiers.js';
import { advisoryCves, advisoryGhsa } from './identifiers.js';
import type { KevIndex } from './kevIndex.js';
import { SHIPPED_KEV_ALIASES } from './kevAliases.js';

export interface KevMatch {
  cve: string;
  dateAdded: string;
  relation: 'own' | 'upstream';
}

export function matchKevAdvisories(
  advisories: readonly Advisory[],
  evidence: ReadonlyMap<string, GitHubAdvisoryEvidence>,
  index: KevIndex | undefined
): ReadonlyMap<Advisory, KevMatch> {
  const matches = new Map<Advisory, KevMatch>();
  if (index === undefined) return matches;
  for (const advisory of advisories) {
    const ghsa = advisoryGhsa(advisory);
    const confirmed = ghsa === undefined ? undefined : evidence.get(ghsa);
    const ownCves = [...(confirmed?.identifiers ?? [])
      .filter(({ type }) => type === 'CVE').map(({ value }) => value), ...advisoryCves(advisory)];
    const own = ownCves.find(cve => index.dates[cve] !== undefined) ??
      (ghsa === undefined ? undefined : index.aliases[ghsa]);
    const upstream = ownCves.length === 0
      ? confirmed?.upstreamCves.find(cve => index.dates[cve] !== undefined)
      : undefined;
    const shipped = ghsa !== undefined && confirmed === undefined && ownCves.length === 0
      ? SHIPPED_KEV_ALIASES[ghsa]
      : undefined;
    const cve = own ?? upstream ?? shipped?.[0];
    const dateAdded = cve === undefined ? undefined : index.dates[cve];
    if (cve !== undefined && dateAdded !== undefined) {
      const relation = own !== undefined ? 'own' : upstream !== undefined ? 'upstream' : shipped?.[1] ?? 'own';
      matches.set(advisory, { cve, dateAdded, relation });
    }
  }
  return matches;
}
