import { lstat } from 'node:fs/promises';
import path from 'node:path';
import { isRecoveryPath } from '../../../core/workspace/scan.js';
import { exactWatchPathKey } from '../exactFileWatchIdentity.js';
import { sameExactWatchParent, type ExactFileWatchListener, type ExactFileWatchRequest, type FileWatchReadiness } from '../fileWatchRegistration.js';
import type { FileWatcher } from '../fileWatchFilter.js';

interface EntryState {
  identity: string;
  content?: string;
}

const missing = { identity: 'missing' };

async function readEntry(file: string): Promise<EntryState> {
  try {
    const stat = await lstat(file, { bigint: true });
    const identity = [stat.mode & 0o170000n, stat.dev, stat.ino, stat.birthtimeNs].join(':');
    return stat.isDirectory() ? { identity } : { identity, content: [stat.size, stat.mtimeNs, stat.ctimeNs, stat.mode].join(':') };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === 'ENOENT' || code === 'ENOTDIR' ? missing : { identity: 'unreadable' };
  }
}

/** Read only planned entries. A Windows native directory watch can prevent renaming an ancestor. */
export function watchExactFileMetadata(request: ExactFileWatchRequest, listener: ExactFileWatchListener, interval = 500): FileWatcher {
  type Entry = { file: string; content: boolean; previous?: EntryState };
  let entries = new Map<string, Entry>();
  let closed = false;
  let timer: NodeJS.Timeout | undefined;
  let work = Promise.resolve();
  const key = (file: string) => exactWatchPathKey(file, path, request.caseSensitivityBySegment ?? request.caseSensitivity);

  const sample = () => {
    const currentSample = work.then(async () => {
      if (closed) return;
      for (const [id, entry] of entries) {
        const current = await readEntry(entry.file);
        if (closed) return;
        if (entries.get(id) !== entry) continue;
        const previous = entry.previous;
        entry.previous = current;
        if (previous === undefined) continue;
        if (previous.identity !== current.identity) {
          listener({ kind: current === missing ? 'delete' : 'create', path: entry.file });
        } else if (entry.content && previous.content !== current.content) {
          listener({ kind: 'change', path: entry.file });
        }
      }
    });
    work = currentSample.catch(() => {});
    return currentSample;
  };

  const schedule = () => {
    if (closed) return;
    timer = setTimeout(() => {
      void sample().then(schedule, schedule);
    }, interval);
    timer.unref();
  };

  const replace = async (next: ExactFileWatchRequest): Promise<FileWatchReadiness> => {
    if (closed) return { ready: false, reason: 'disposed' };
    if (!sameExactWatchParent(request, next)) return { ready: false, reason: 'rejected' };
    const files = new Set(next.files.map(key));
    const current = new Map<string, Entry>();
    for (const file of [...next.structuralPaths, ...next.files]) {
      if (isRecoveryPath(file)) continue;
      const id = key(file);
      const entry = entries.get(id) ?? { file, content: files.has(id) };
      entry.content = files.has(id);
      current.set(id, entry);
    }
    entries = current;
    await sample();
    return closed ? { ready: false, reason: 'disposed' } : { ready: true, stage: 'subscriptions-installed' };
  };

  const ready = replace(request);
  void ready.then(schedule, schedule);
  return {
    ready,
    updateExact: replace,
    dispose() {
      closed = true;
      clearTimeout(timer);
      entries.clear();
    },
  };
}
