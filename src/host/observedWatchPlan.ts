import path from 'node:path';
import { lstat, opendir, readlink } from 'node:fs/promises';
import { nativeRealpath } from './pathIdentity.js';
import { planExactFileWatches, type ExactWatchScope } from './exactFileWatchPlan.js';
import type { FileSystemCaseSensitivity } from './platform/exactFileWatchIdentity.js';
import type { ProjectInputDependency } from './projectInputDependencies.js';

/** Resolve naming on each inspected directory, including targets on other volumes.
 * Unknown policies match conservatively: an extra reload is preferable to a missed event.
 * Read-only probes use an existing entry. No files are created and no OS-wide policy is assumed. */
export async function observedWatchPlan(inputs: readonly ProjectInputDependency[], scope: ExactWatchScope) {
  const policies = new Map<string, FileSystemCaseSensitivity>();
  const naming = async (directory: string) => {
    if (policies.has(directory)) return;
    policies.set(directory, 'insensitive');
    try {
      const entries = await opendir(directory);
      for await (const entry of entries) {
        const flipped = entry.name.replace(/[a-zA-Z]/, letter => letter === letter.toLowerCase() ? letter.toUpperCase() : letter.toLowerCase());
        if (flipped === entry.name) continue;
        const original = path.join(directory, entry.name);
        try {
          const actual = await nativeRealpath(original);
          const alternatePath = path.join(directory, flipped);
          let alternate: string;
          try { alternate = await nativeRealpath(alternatePath); }
          catch (cause) {
            // Only a missing alternate with a still-existing original is evidence
            // of sensitive naming. Access errors and dangling probes prove nothing.
            if ((cause as NodeJS.ErrnoException).code === 'ENOENT') {
              await lstat(original);
              policies.set(directory, 'sensitive');
            }
            break;
          }
          if (actual === alternate) {
            const [originalEntry, alternateEntry] = await Promise.all([lstat(original), lstat(alternatePath)]);
            if (originalEntry.ino === alternateEntry.ino && originalEntry.dev === alternateEntry.dev) policies.set(directory, 'insensitive');
          } else policies.set(directory, 'sensitive');
        } catch { /* No reliable evidence: keep conservative matching. */ }
        break;
      }
    } catch { /* Planning independently reports inaccessible inputs. */ }
  };
  const resolvingScope = { ...scope, casePolicy: (directory: string) => policies.get(directory) ?? 'insensitive' as const };
  await planExactFileWatches(inputs, resolvingScope, {
    path, readlink, realpath: nativeRealpath,
    async lstat(file) {
      const result = await lstat(file);
      await naming(path.dirname(file));
      if (result.isDirectory()) await naming(file);
      return result;
    },
  });
  // The swap also uses this resolved policy when comparing recorded input identities.
  // Freeze it before the authoritative plan rather than changing keys mid-plan.
  scope.casePolicy = resolvingScope.casePolicy;
  return planExactFileWatches(inputs, scope, { path, lstat, readlink, realpath: nativeRealpath });
}
