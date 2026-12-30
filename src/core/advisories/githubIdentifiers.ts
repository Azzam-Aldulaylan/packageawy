/**
 * Optional CVE/GHSA alias enrichment for advisories already found by npm.
 *
 * npm's bulk endpoint is still the vulnerability detector. This module only
 * follows a trusted `github.com/advisories/GHSA-...` URL from that response
 * to GitHub's public Global Security Advisory API and copies its bounded,
 * validated identifier aliases and npm patch evidence. Failure never removes or
 * changes the npm finding.
 */

import semver from 'semver';
import type { Advisory, AdvisoryIdentifier, Severity } from '../types.js';
import type { HttpClient } from '../registry/http.js';
import { FetchError, errorForStatus, getAtDispatch } from '../registry/http.js';
import type { EtagStore } from '../registry/versions.js';
import { prepareCacheRequest } from '../registry/cacheOrdering.js';
import { isRecord } from '../validation.js';
import { isSafeNpmPackageName } from '../upgrade/plan.js';
import { ghsaIdentifierFromAdvisoryUrl, normalizedIdentifier } from './identifiers.js';

export { ghsaIdentifierFromAdvisoryUrl } from './identifiers.js';

export const GITHUB_ADVISORIES_API = 'https://api.github.com/advisories';
export const GITHUB_API_VERSION = '2022-11-28';
export const GITHUB_IDENTIFIER_BATCH_PAGE_SIZE = 100;
export const MAX_GITHUB_IDENTIFIER_BATCH_PAGES = 10;
export const MAX_GITHUB_IDENTIFIER_BATCH_URL_LENGTH = 7_000;
export const GITHUB_IDENTIFIER_TIMEOUT_MS = 2_500;
export const GITHUB_IDENTIFIER_CACHE_TTL_MS = 24 * 60 * 60 * 1_000;

const SEVERITY_RANK: Record<Severity, number> = { critical: 4, high: 3, moderate: 2, low: 1, info: 0 };
const UPSTREAM_CVE = /\btracked upstream as[ \t]+(?:\[(CVE-\d{4}-\d{4,})\]\([^)\r\n]+\)|(CVE-\d{4}-\d{4,})(?![\w-]))/gi;

const MAX_NPM_PATCHES = 16;
const MAX_PATCH_RANGE_LENGTH = 256;

export type GitHubNpmPatch = readonly [packageName: string, range: string, version: string];

export interface GitHubAdvisoryEvidence {
  identifiers: AdvisoryIdentifier[];
  upstreamCves: string[];
  npmPatches: GitHubNpmPatch[];
}

function parseNpmPatches(record: Record<string, unknown>, cached: boolean): GitHubNpmPatch[] {
  const entries = record[cached ? 'npm_patches' : 'vulnerabilities'];
  if (!Array.isArray(entries)) return [];
  const patches: GitHubNpmPatch[] = [];
  for (const entry of entries.slice(0, MAX_NPM_PATCHES)) {
    let fields: unknown[];
    if (cached) {
      if (!Array.isArray(entry) || entry.length !== 3) continue;
      fields = entry;
    } else {
      if (!isRecord(entry) || !isRecord(entry['package']) || entry['package']['ecosystem'] !== 'npm') continue;
      fields = [entry['package']['name'], entry['vulnerable_version_range'], entry['first_patched_version']];
    }
    const [name, range, version] = fields;
    if (typeof name !== 'string' || !isSafeNpmPackageName(name) ||
        typeof range !== 'string' || range.length > MAX_PATCH_RANGE_LENGTH ||
        typeof version !== 'string' || semver.valid(version) === null) continue;
    const parts = range.split(',').map(part => part.trim());
    const npmRange = parts.join(' ');
    if (parts.some(part => part === '') || semver.validRange(npmRange) === null) continue;
    patches.push([name, npmRange, version]);
  }
  return patches;
}

function addIdentifier(
  target: AdvisoryIdentifier[],
  seen: Set<string>,
  identifier: AdvisoryIdentifier | null
): void {
  if (identifier === null) return;
  const key = `${identifier.type}:${identifier.value}`;
  if (seen.has(key)) return;
  seen.add(key);
  target.push(identifier);
}

function parseGitHubAdvisoryEvidence(
  record: Record<string, unknown>,
  expectedGhsa: string,
  url: string,
  cached = false
): GitHubAdvisoryEvidence {
  const responseGhsa = normalizedIdentifier('GHSA', record['ghsa_id']);
  if (responseGhsa?.value !== expectedGhsa) {
    throw new FetchError('PARSE_ERROR', `GitHub advisory identifier mismatch from ${url}`);
  }

  const identifiers: AdvisoryIdentifier[] = [];
  const seen = new Set<string>();
  addIdentifier(identifiers, seen, normalizedIdentifier('GHSA', expectedGhsa));
  addIdentifier(identifiers, seen, normalizedIdentifier('CVE', record['cve_id']));

  const rawIdentifiers = record['identifiers'];
  if (Array.isArray(rawIdentifiers)) {
    for (const rawIdentifier of rawIdentifiers.slice(0, 16)) {
      if (typeof rawIdentifier !== 'object' || rawIdentifier === null || Array.isArray(rawIdentifier)) continue;
      const candidate = rawIdentifier as Record<string, unknown>;
      if (candidate['type'] === 'CVE') {
        addIdentifier(identifiers, seen, normalizedIdentifier('CVE', candidate['value']));
      } else if (candidate['type'] === 'GHSA') {
        const candidateGhsa = normalizedIdentifier('GHSA', candidate['value']);
        if (candidateGhsa?.value === expectedGhsa) addIdentifier(identifiers, seen, candidateGhsa);
      }
    }
  }

  identifiers.sort((left, right) => {
    const leftRank = left.type === 'CVE' ? 0 : 1;
    const rightRank = right.type === 'CVE' ? 0 : 1;
    return leftRank - rightRank || left.value.localeCompare(right.value);
  });

  const upstreamCves = new Set<string>();
  const description = record['description'];
  const savedCves = record['upstream_cves'];
  if (!identifiers.some(({ type }) => type === 'CVE')) {
    const candidates = cached
      ? Array.isArray(savedCves) ? savedCves.slice(0, 16) : []
      : typeof description === 'string' ? description.matchAll(UPSTREAM_CVE) : [];
    for (const candidate of candidates) {
      const value: unknown = !cached && Array.isArray(candidate) ? candidate[1] ?? candidate[2] : candidate;
      const cve = normalizedIdentifier('CVE', value);
      if (cve !== null) upstreamCves.add(cve.value);
      if (upstreamCves.size === 16) break;
    }
  }
  return { identifiers, upstreamCves: [...upstreamCves], npmPatches: parseNpmPatches(record, cached) };
}

function advisoryCacheKey(ghsa: string): string {
  return `${GITHUB_ADVISORIES_API}/${encodeURIComponent(ghsa)}`;
}

function cachedEvidence(store: EtagStore, ghsa: string): { evidence: GitHubAdvisoryEvidence; cachedAt: number | undefined } | undefined {
  const url = advisoryCacheKey(ghsa);
  const cached = store.get(url);
  if (cached === undefined) return undefined;
  try {
    const parsed: unknown = JSON.parse(cached.body);
    if (!isRecord(parsed)) return undefined;
    const evidence = parseGitHubAdvisoryEvidence(parsed, ghsa, url, true);
    // Entries saved by 1.2 and earlier have no upstream CVEs, so an advisory without its own CVE is asked again.
    if (!Array.isArray(parsed['upstream_cves']) && !evidence.identifiers.some(({ type }) => type === 'CVE')) return undefined;
    const timestamp = parsed['cached_at'];
    return { evidence, cachedAt: typeof timestamp === 'number' && Array.isArray(parsed['npm_patches']) ? timestamp : undefined };
  } catch {
    return undefined;
  }
}

export function readGitHubAdvisoryEvidence(store: EtagStore, ghsa: string): GitHubAdvisoryEvidence | undefined {
  return cachedEvidence(store, ghsa)?.evidence;
}

function compactCachedBody(ghsa: string, evidence: GitHubAdvisoryEvidence, cachedAt: number): string {
  return JSON.stringify({
    ghsa_id: ghsa,
    cve_id: evidence.identifiers.find((identifier) => identifier.type === 'CVE')?.value ?? null,
    identifiers: evidence.identifiers,
    upstream_cves: evidence.upstreamCves,
    npm_patches: evidence.npmPatches,
    cached_at: cachedAt,
  });
}

function mergeIdentifiers(advisory: Advisory, identifiers: readonly AdvisoryIdentifier[]): Advisory {
  if (identifiers.length === 0) return advisory;
  const merged: AdvisoryIdentifier[] = [];
  const seen = new Set<string>();
  for (const identifier of [...identifiers, ...(advisory.identifiers ?? [])]) {
    addIdentifier(merged, seen, normalizedIdentifier(identifier.type, identifier.value));
  }
  return merged.length === 0 ? advisory : { ...advisory, identifiers: merged };
}

function githubHeaders(): Record<string, string> {
  return {
    accept: 'application/vnd.github+json',
    'x-github-api-version': GITHUB_API_VERSION,
    'user-agent': 'packageawy',
  };
}

function batchUrl(packageNames: readonly string[]): string {
  const parameters = new URLSearchParams({
    ecosystem: 'npm',
    affects: packageNames.join(','),
    per_page: String(GITHUB_IDENTIFIER_BATCH_PAGE_SIZE),
  });
  return `${GITHUB_ADVISORIES_API}?${parameters.toString()}`;
}

function batchUrls(packageNames: readonly string[]): string[] {
  const urls: string[] = [];
  let current: string[] = [];
  for (const packageName of packageNames) {
    const candidate = [...current, packageName];
    if (current.length > 0 && batchUrl(candidate).length > MAX_GITHUB_IDENTIFIER_BATCH_URL_LENGTH) {
      urls.push(batchUrl(current));
      current = [packageName];
    } else {
      current = candidate;
    }
  }
  if (current.length > 0) urls.push(batchUrl(current));
  return urls;
}

function nextBatchPage(linkHeader: string | undefined): string | null {
  if (linkHeader === undefined) return null;
  for (const part of linkHeader.split(',')) {
    const match = /^\s*<([^>]+)>;\s*rel="next"\s*$/.exec(part);
    if (match?.[1] === undefined) continue;
    try {
      const next = new URL(match[1]);
      if (
        next.protocol === 'https:' &&
        next.hostname === 'api.github.com' &&
        next.port === '' &&
        next.username === '' &&
        next.password === '' &&
        next.pathname === '/advisories'
      ) {
        return next.toString();
      }
    } catch {
      return null;
    }
  }
  return null;
}

function parseBatchIdentifiers(
  body: string,
  url: string,
  targetGhsas: ReadonlySet<string>
): Map<string, GitHubAdvisoryEvidence> {
  let raw: unknown;
  try {
    raw = JSON.parse(body);
  } catch {
    throw new FetchError('PARSE_ERROR', `invalid JSON from ${url}`);
  }
  if (!Array.isArray(raw)) throw new FetchError('PARSE_ERROR', `unexpected JSON shape from ${url}`);

  const identifiers = new Map<string, GitHubAdvisoryEvidence>();
  for (const record of raw.slice(0, GITHUB_IDENTIFIER_BATCH_PAGE_SIZE)) {
    if (!isRecord(record)) continue;
    const ghsa = normalizedIdentifier('GHSA', record['ghsa_id'])?.value;
    if (ghsa === undefined || !targetGhsas.has(ghsa)) continue;
    identifiers.set(ghsa, parseGitHubAdvisoryEvidence(record, ghsa, url));
  }
  return identifiers;
}

interface BatchIdentifiers {
  values: GitHubAdvisoryEvidence;
  request: ReturnType<typeof prepareCacheRequest>;
}

async function fetchBatchIdentifiers(
  client: HttpClient,
  store: EtagStore,
  packageNames: readonly string[],
  targetGhsas: ReadonlySet<string>,
  signal?: AbortSignal
): Promise<Map<string, BatchIdentifiers>> {
  const identifiers = new Map<string, BatchIdentifiers>();
  let remainingPages = MAX_GITHUB_IDENTIFIER_BATCH_PAGES;

  for (const initialUrl of batchUrls(packageNames)) {
    let url: string | null = initialUrl;
    while (url !== null && remainingPages > 0) {
      remainingPages -= 1;
      try {
        const request = prepareCacheRequest(store);
        const response = await getAtDispatch(client, url, {
          headers: githubHeaders(),
          timeoutMs: GITHUB_IDENTIFIER_TIMEOUT_MS,
          ...(signal === undefined ? {} : { signal }),
        }, request.dispatch);
        if (response.status === 403 && response.headers['x-ratelimit-remaining'] === '0') {
          throw new FetchError('RATE_LIMITED', `rate limited: ${url}`, 403);
        }
        if (response.status !== 200) throw errorForStatus(response.status, url);
        for (const [ghsa, values] of parseBatchIdentifiers(response.body, url, targetGhsas)) {
          identifiers.set(ghsa, { values, request });
        }
        if (identifiers.size === targetGhsas.size) return identifiers;
        url = nextBatchPage(response.headers['link']);
      } catch (cause) {
        if (cause instanceof FetchError && cause.code === 'CANCELLED') throw cause;
        // Identifier enrichment is optional and paginated. A later page must
        // never erase exact GHSA/CVE pairs already validated from an earlier
        // page merely because that best-effort continuation timed out or was
        // rate-limited. Stop this page chain and return the verified subset.
        url = null;
      }
    }
    if (remainingPages === 0) break;
  }
  return identifiers;
}

/**
 * Enrich unique npm advisories through GitHub's documented `affects` batch
 * filter. This avoids one unauthenticated API request per GHSA (and its
 * 60-request hourly ceiling) while still attaching identifiers only when the
 * returned GHSA exactly matches an npm-issued advisory. Missing GitHub data
 * always returns the original map.
 */
export async function enrichGitHubAdvisories(
  client: HttpClient,
  store: EtagStore,
  advisoriesByName: ReadonlyMap<string, readonly Advisory[]>,
  signal?: AbortSignal
): Promise<{ advisoriesByName: Map<string, Advisory[]>; evidenceByGhsa: Map<string, GitHubAdvisoryEvidence> }> {
  const byGhsa = new Map<string, Advisory>();
  for (const advisories of advisoriesByName.values()) {
    for (const advisory of advisories) {
      const ghsa = ghsaIdentifierFromAdvisoryUrl(advisory.url);
      if (ghsa !== null && !byGhsa.has(ghsa)) byGhsa.set(ghsa, advisory);
    }
  }
  const allEntries = [...byGhsa].sort((left, right) =>
    SEVERITY_RANK[right[1].severity] - SEVERITY_RANK[left[1].severity] || left[0].localeCompare(right[0])
  );
  const evidenceByGhsa = new Map<string, GitHubAdvisoryEvidence>();
  const missingGhsas = new Set<string>();
  for (const [ghsa] of allEntries) {
    const cached = cachedEvidence(store, ghsa);
    const age = cached?.cachedAt === undefined ? Infinity : Date.now() - cached.cachedAt;
    // An expired entry still answers when the refresh below fails.
    if (cached !== undefined) evidenceByGhsa.set(ghsa, cached.evidence);
    if (age < 0 || age >= GITHUB_IDENTIFIER_CACHE_TTL_MS) missingGhsas.add(ghsa);
  }

  if (missingGhsas.size > 0) {
    const packageNames = [...advisoriesByName]
      .filter(([, advisories]) => advisories.some((advisory) => {
        const ghsa = ghsaIdentifierFromAdvisoryUrl(advisory.url);
        return ghsa !== null && missingGhsas.has(ghsa);
      }))
      .map(([name]) => name)
      .sort((left, right) => left.localeCompare(right));
    try {
      const fetched = await fetchBatchIdentifiers(client, store, packageNames, missingGhsas, signal);
      for (const [ghsa, { values, request }] of fetched) {
        evidenceByGhsa.set(ghsa, values);
        request.set({
          etag: '',
          body: compactCachedBody(ghsa, values, Date.now()),
        }, advisoryCacheKey(ghsa));
      }
    } catch (cause) {
      if (cause instanceof FetchError && cause.code === 'CANCELLED') throw cause;
    }
  }

  const enriched = new Map<string, Advisory[]>();
  for (const [name, advisories] of advisoriesByName) {
    enriched.set(name, advisories.map((advisory) => {
      const ghsa = ghsaIdentifierFromAdvisoryUrl(advisory.url);
      return ghsa === null ? advisory : mergeIdentifiers(advisory, evidenceByGhsa.get(ghsa)?.identifiers ?? []);
    }));
  }
  return { advisoriesByName: enriched, evidenceByGhsa };
}

export async function enrichAdvisoriesWithGitHubIdentifiers(
  client: HttpClient,
  store: EtagStore,
  advisoriesByName: ReadonlyMap<string, readonly Advisory[]>,
  signal?: AbortSignal
): Promise<Map<string, Advisory[]>> {
  return (await enrichGitHubAdvisories(client, store, advisoriesByName, signal)).advisoriesByName;
}
