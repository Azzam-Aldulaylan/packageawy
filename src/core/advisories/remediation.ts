/**
 * Wires "first patched version" onto already-attributed advisories.
 *
 * Named `remediation.ts`, not `resolve.ts`: that name is already taken by
 * the advisory-URL-trust module in this same directory, which answers an
 * unrelated question (is this URL safe to open) rather than this one (what
 * version fixes this vulnerability).
 *
 * `attributeAdvisories` (attribution.ts) has no registry access, so every
 * `AttributedAdvisory` it produces starts with `patchedVersion: { status:
 * 'unknown' }`. This module fills that in from a caller-supplied packument
 * lookup: the network fetch itself belongs to pipeline.ts, which already
 * owns every other registry call in this pipeline.
 */

import semver from 'semver';
import { createImmutableAttributionList, immutableJsonCopy, isImmutableAttributionList } from '../immutableJson.js';
import { parsePublishedVersions, resolveFirstPatchedVersion } from '../version/resolve.js';
import { ghsaIdentifierFromAdvisoryUrl } from './identifiers.js';
import type { GitHubAdvisoryEvidence } from './githubIdentifiers.js';
import type { AttributedAdvisory } from '../types.js';

/**
 * Rewrites `patchedVersion` on every entry from the version list the caller
 * fetched for that entry's `flaggedPackage`. A package missing from
 * `packumentsByPackage` (fetch failed, or was never requested) resolves to
 * `unknown`: `resolveFirstPatchedVersion` already treats an empty version
 * list as unprovable rather than "no fix exists".
 */
export function attachPatchedVersions(
  attributedByRoot: ReadonlyMap<string, readonly AttributedAdvisory[]>,
  packumentsByPackage: ReadonlyMap<string, readonly string[]>,
  evidenceByGhsa?: ReadonlyMap<string, GitHubAdvisoryEvidence>
): Map<string, AttributedAdvisory[]> {
  const publishedByPackage = new Map(
    [...packumentsByPackage].map(([name, versions]) => [name, parsePublishedVersions(versions)] as const));
  const result = new Map<string, AttributedAdvisory[]>();
  for (const [root, entries] of attributedByRoot) {
    const owned = isImmutableAttributionList(entries);
    // Public callers can supply arbitrary entries. Audit before field reads or
    // spread; preserve extras so malformed values still reach outbound checks.
    const safeEntries = owned ? entries : immutableJsonCopy(entries);
    const output = createImmutableAttributionList();
    const copies: AttributedAdvisory[] = [];
    for (const entry of safeEntries) {
      const ghsa = evidenceByGhsa === undefined ? null : ghsaIdentifierFromAdvisoryUrl(entry.advisory.url);
      const preferredVersions = ghsa === null ? undefined : evidenceByGhsa?.get(ghsa)?.npmPatches
        .filter(([name, range]) => name === entry.flaggedPackage && entry.flaggedVersion !== null &&
          semver.satisfies(entry.flaggedVersion, range, { includePrerelease: true }))
        .map(([, , version]) => version);
      const patchedVersion = resolveFirstPatchedVersion(
        publishedByPackage.get(entry.flaggedPackage) ?? [],
        entry.advisory.vulnerableVersions, entry.flaggedVersion, preferredVersions);
      if (owned) output.append(entry.advisory, entry.flaggedPackage, entry.flaggedVersion, entry.path, patchedVersion);
      else copies.push({ ...entry, patchedVersion });
    }
    result.set(root, owned ? output.finish() : immutableJsonCopy(copies));
  }
  return result;
}

/** Every distinct flagged package across an attribution map: the fetch list for `attachPatchedVersions`. */
export function distinctFlaggedPackages(
  attributedByRoot: ReadonlyMap<string, readonly AttributedAdvisory[]>
): Set<string> {
  const names = new Set<string>();
  for (const entries of attributedByRoot.values()) {
    for (const entry of entries) names.add(entry.flaggedPackage);
  }
  return names;
}
