import type { Advisory, AdvisoryIdentifier } from '../types.js';

const PUBLIC_IDENTIFIER_PATTERN = /\b(?:GHSA-[a-z0-9-]+|CVE-\d{4}-\d{4,})\b/gi;
const GHSA_PATTERN = /^GHSA-[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}$/;
const CVE_PATTERN = /^CVE-\d{4}-\d{4,}$/;

export function normalizedIdentifier(type: 'CVE' | 'GHSA', value: unknown): AdvisoryIdentifier | null {
  if (typeof value !== 'string' || value.length > 64) return null;
  const normalized = value.trim().toUpperCase();
  const valid = type === 'CVE' ? CVE_PATTERN.test(normalized) : GHSA_PATTERN.test(normalized);
  return valid ? { type, value: normalized } : null;
}

export function ghsaIdentifierFromAdvisoryUrl(rawUrl: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return null;
  }
  if (parsed.origin !== 'https://github.com' || parsed.username !== '' || parsed.password !== '') return null;
  const match = /^\/advisories\/([^/]+)\/?$/i.exec(parsed.pathname);
  return normalizedIdentifier('GHSA', match?.[1])?.value ?? null;
}

export function advisoryGhsa(advisory: Advisory): string | undefined {
  return ghsaIdentifierFromAdvisoryUrl(advisory.url) ??
    normalizedIdentifier('GHSA', advisory.identifiers?.find(({ type }) => type === 'GHSA')?.value)?.value ??
    normalizedIdentifier('GHSA', advisory.id)?.value;
}

export function advisoryCves(advisory: Advisory): string[] {
  return (advisory.identifiers ?? [])
    .filter(({ type }) => type === 'CVE')
    .flatMap(({ value }) => normalizedIdentifier('CVE', value)?.value ?? [])
    .concat(normalizedIdentifier('CVE', advisory.id)?.value ?? []);
}

/** Human-facing public identifiers. npm's source id remains internal. */
export function vulnerabilityIdentifiers(advisory: Advisory): string[] {
  const identifiers: string[] = [];
  const seen = new Set<string>();
  const add = (value: string): void => {
    const trimmed = value.trim();
    const key = trimmed.toLowerCase();
    if (trimmed === '' || seen.has(key)) return;
    seen.add(key);
    identifiers.push(trimmed);
  };

  for (const identifier of advisory.identifiers ?? []) {
    if (identifier.type === 'CVE') add(identifier.value.toUpperCase());
  }
  for (const identifier of advisory.identifiers ?? []) {
    if (identifier.type === 'GHSA') add(identifier.value.toUpperCase());
  }
  for (const source of [advisory.url, advisory.title]) {
    for (const match of source.match(PUBLIC_IDENTIFIER_PATTERN) ?? []) add(match.toUpperCase());
  }
  PUBLIC_IDENTIFIER_PATTERN.lastIndex = 0;
  return identifiers;
}
