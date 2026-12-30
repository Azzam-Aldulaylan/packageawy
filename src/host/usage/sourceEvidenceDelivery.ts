import { lstat } from 'node:fs/promises';
import type { fileWatchMatcher } from '../platform/fileWatchFilter.js';

/** Known inputs and their ancestors invalidate synchronously. Unknown structural
 * paths fence removal while an asynchronous type check is pending. A missing, unrecorded path has no consumed
 * source beneath it. Moved-in directories still invalidate even with dotted names. */
export function sourceEvidenceDelivery(
  matcher: ReturnType<typeof fileWatchMatcher>, listener: (file: string) => void,
  inspect: (file: string) => Promise<{ isDirectory(): boolean; isSymbolicLink?(): boolean }> = lstat,
  pending: () => () => void = () => () => {}
): { accept(file: string): void; whenSettled(): Promise<void>; dispose(): void } {
  let disposed = false;
  const work = new Set<Promise<void>>();
  return {
    accept(file) {
      if (disposed) return;
      if (matcher.matches(file, false)) { listener(file); return; }
      if (!matcher.matches(file, true)) return;
      const release = pending();
      const task = inspect(file).then(stat => {
        if (!disposed && (matcher.matches(file, false) || stat.isDirectory() || stat.isSymbolicLink?.() === true)) listener(file);
      }, cause => {
        // Inaccessibility cannot prove irrelevance. Ordinary vanished siblings
        // are rejected, while recorded missing inputs matched synchronously above.
        if (!disposed && (matcher.matches(file, false) || !['ENOENT', 'ENOTDIR'].includes((cause as NodeJS.ErrnoException)?.code ?? ''))) listener(file);
      }).finally(() => { release(); work.delete(task); });
      work.add(task);
    },
    async whenSettled() { await Promise.all(work); },
    dispose() { disposed = true; },
  };
}
