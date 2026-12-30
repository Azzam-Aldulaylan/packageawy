/**
 * Version resolution.
 *
 * The rule this file exists to get right:
 *
 * "highest published version greater than installed, by semver" is WRONG.
 * Semver precedence compares major.minor.patch first and only consults the
 * prerelease tag when those are equal, so 19.3.0-canary-abc outranks the actual
 * latest stable 19.2.8 purely because 19.3.0 > 19.2.8. That rule would show a
 * canary build as the available update to every user of that package.
 *
 * The correct model, matching `npm outdated`:
 *   Wanted = highest version satisfying the declared package.json range
 *   Latest = highest STABLE version (dist-tags.latest as the base)
 *
 * Prereleases are only admitted when the installed version is itself a
 * prerelease on the same line, so a project deliberately tracking a beta isn't
 * told it's "behind" an older stable release.
 */

import { immutablePatchedVersion } from '../immutableJson.js';

import semver from 'semver';
import type { SemVer } from 'semver';

/** True when the version carries a prerelease tag (e.g. 1.0.0-beta.1). */
export function isPrerelease(version: string): boolean {
  const parsed = semver.parse(version);
  return parsed !== null && parsed.prerelease.length > 0;
}

/**
 * Highest version satisfying `range`.
 *
 * Prereleases are excluded unless the installed version is itself a prerelease,
 * matching npm's includePrerelease behavior.
 */
export function resolveWanted(
  versions: string[],
  range: string,
  installed: string | null
): string | null {
  const includePrerelease = installed !== null && isPrerelease(installed);
  const candidates = versions.filter((v) => semver.valid(v) !== null);
  return semver.maxSatisfying(candidates, range, { includePrerelease });
}

/**
 * Highest stable version.
 *
 * dist-tags.latest is the base: it is the maintainer's statement of what
 * "latest" means, and it is never a canary. We only look past it when the
 * installed version is a prerelease, and even then only at prereleases on the
 * same major.minor.patch line, so a 5.4.0-beta install doesn't get offered an
 * unrelated 7.0.0 nightly.
 */
export function resolveLatest(
  versions: string[],
  distTags: Record<string, string>,
  installed: string | null
): string | null {
  const tagged = distTags['latest'];
  const stableBase = tagged !== undefined && semver.valid(tagged) !== null ? tagged : null;

  if (installed === null || !isPrerelease(installed)) {
    return stableBase;
  }

  // Installed is a prerelease: consider prereleases on the same version line.
  const line = `${semver.major(installed)}.${semver.minor(installed)}.${semver.patch(installed)}`;
  const sameLine = versions.filter(
    (v) =>
      semver.valid(v) !== null &&
      isPrerelease(v) &&
      `${semver.major(v)}.${semver.minor(v)}.${semver.patch(v)}` === line &&
      semver.gt(v, installed)
  );

  const highestOnLine = sameLine.length > 0 ? semver.rsort(sameLine)[0] ?? null : null;

  if (highestOnLine === null) return stableBase;
  if (stableBase === null) return highestOnLine;
  // Whichever is actually ahead of what's installed.
  return semver.gt(stableBase, highestOnLine) ? stableBase : highestOnLine;
}

/**
 * The first patched version named by the advisory source when validated.
 * Otherwise, use the lowest published,
 * stable version that is strictly ahead of the actual resolved vulnerable
 * version and does not satisfy the advisory's vulnerable range.
 *
 * Three distinct results, deliberately not collapsed into `string | null`:
 *  - `known`  : a real published version, strictly ahead of `resolvedVersion`,
 *                proves the fix.
 *  - `none`   : every published version ahead of `resolvedVersion` was
 *                checked and every one still matches the vulnerable range.
 *                Proven, not a fallback.
 *  - `unknown`: the range couldn't be parsed, no version list was available
 *                to check against, or `resolvedVersion` itself is not known,
 *                without it there is no floor to compare against, so an
 *                "earliest historical version outside the range" answer would
 *                risk naming a version older than what's actually
 *                installed (the "Patched in 0.0.0" trap). Never guessed as
 *                `none` or `known` from incomplete data.
 *
 * `resolvedVersion` must be the actual resolved version of the flagged
 * package (`AttributedAdvisory.flaggedVersion`): for a transitive advisory
 * this is a deeper graph node's version, never the direct root dependency's
 * own version.
 *
 * Deliberately does not stop at the declared package.json range or at
 * "highest safe version" (see `resolveUpgradeTarget` in
 * advisories/aggregate.ts, which answers a different question: the best
 * version to offer, not the first version that was ever fixed).
 */
export type PatchedVersionResult =
  | { status: 'known'; version: string }
  | { status: 'none' }
  | { status: 'unknown' };

/** Published versions parsed and sorted once, so many advisories can share the work. */
export function parsePublishedVersions(versions: readonly string[]): SemVer[] {
  return versions
    .map((version) => semver.parse(version))
    .filter((version) => version !== null)
    .sort(semver.compare);
}

/** `published` must come from `parsePublishedVersions`: the first match is the lowest one. */
export function resolveFirstPatchedVersion(
  published: readonly SemVer[],
  vulnerableVersions: string,
  resolvedVersion: string | null,
  preferredVersions: readonly string[] = []
): PatchedVersionResult {
  if (semver.validRange(vulnerableVersions) === null) return immutablePatchedVersion('unknown');
  const resolved = semver.parse(resolvedVersion);
  if (resolved === null || published.length === 0) return immutablePatchedVersion('unknown');

  const vulnerable = new semver.Range(vulnerableVersions, { includePrerelease: true });
  const includePrerelease = resolved.prerelease.length > 0;
  const isPatch = (version: SemVer) =>
    (includePrerelease || version.prerelease.length === 0) &&
    version.compare(resolved) > 0 &&
    !vulnerable.test(version);
  for (const preferred of preferredVersions) {
    const version = published.find(candidate => candidate.raw === preferred);
    if (version !== undefined && isPatch(version)) return immutablePatchedVersion('known', version.raw);
  }
  const first = published.find(isPatch);
  return first === undefined ? immutablePatchedVersion('none') : immutablePatchedVersion('known', first.raw);
}

/**
 * Guard against the downgrade trap: an advisory fix can name a version LOWER
 * than what's installed, which would silently downgrade the user. Never offer
 * an upgrade that isn't strictly ahead.
 *
 * `installed === null` means there is no real installed version to compare
 * against at all (a workspace link, an unresolvable specifier, or no
 * lockfile): "strictly ahead" is unprovable, not vacuously true, so this
 * refuses rather than allows. validateUpgradeRequest's `row.current ===
 * null` check relies on this never returning true in that case.
 */
export function isSafeUpgradeTarget(
  target: string | null,
  installed: string | null
): boolean {
  if (target === null || semver.valid(target) === null) return false;
  if (installed === null) return false;
  if (semver.valid(installed) === null) return false;
  return semver.gt(target, installed);
}
