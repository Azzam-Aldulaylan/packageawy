import { constants } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import * as path from 'node:path';

import { isFsError } from './expectedFsError.js';

export interface GitHeadLike {
  commit?: string;
  name?: string;
  upstream?: { remote?: string; name?: string };
}

export interface GitRepositoryLike<T = unknown> {
  rootPath: string;
  value: T;
}

/** Status-only repository events retain this identity and are ignored. */
export function stableGitHeadIdentity(head: GitHeadLike | undefined): string | null {
  if (head === undefined) return null;
  return JSON.stringify([
    head.commit ?? null,
    head.name ?? null,
    head.upstream?.remote ?? null,
    head.upstream?.name ?? null,
  ]);
}

async function readGitMetadata(file: string, maxBytes = 4096): Promise<string | undefined> {
  try {
    const handle = await open(file, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
    try {
      const info = await handle.stat();
      if (!info.isFile() || info.size > maxBytes) return undefined;
      const buffer = Buffer.alloc(info.size + 1);
      const { bytesRead } = await handle.read(buffer);
      return bytesRead === info.size ? buffer.toString('utf8', 0, bytesRead).trim() : undefined;
    } finally {
      await handle.close();
    }
  } catch (cause) {
    if (!isFsError(cause)) throw cause;
    return undefined;
  }
}

/** Read the branch and commit without depending on delivery of an IDE event. */
export async function readGitHeadIdentity(projectRoot: string): Promise<readonly [root: string, head: string, commit?: string | null] | null> {
  for (let dir = projectRoot; ; dir = path.dirname(dir)) {
    const dotGit = path.join(dir, '.git');
    const info = await lstat(dotGit).catch((cause: unknown) => {
      if (!isFsError(cause)) throw cause;
      return undefined;
    });
    if (info !== undefined) {
      const gitfile = info.isDirectory() ? undefined : /^gitdir:\s*(.+)$/.exec(await readGitMetadata(dotGit) ?? '');
      const gitDir = info.isDirectory() ? dotGit : gitfile?.[1] === undefined ? null : path.resolve(dir, gitfile[1]);
      if (gitDir === null) return null;
      const head = await readGitMetadata(path.join(gitDir, 'HEAD'));
      if (head === undefined) return null;
      const ref = /^ref:\s*(refs\/[^\\\s:]+)$/.exec(head)?.[1];
      if (ref === undefined || ref.split('/').some(part => part === '..')) return [dir, head];
      const commonDir = path.resolve(gitDir, await readGitMetadata(path.join(gitDir, 'commondir')) ?? '.');
      const loose = await readGitMetadata(path.join(commonDir, ref));
      const packed = loose === undefined ? await readGitMetadata(path.join(commonDir, 'packed-refs'), 4 * 1024 * 1024) : undefined;
      const commit = loose ?? packed?.split('\n').find(line => line.endsWith(` ${ref}`))?.split(' ')[0];
      return [dir, ref, commit ?? null];
    }
    if (path.dirname(dir) === dir) return null;
  }
}

function containsPath(rootPath: string, candidatePath: string): boolean {
  const relative = path.relative(rootPath, candidatePath);
  return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
}

/** Nested repositories win because their root is the deepest containing root. */
export function deepestContainingRepository<T>(
  repositories: readonly GitRepositoryLike<T>[],
  projectPath: string
): T | undefined {
  return repositories
    .filter((repository) => containsPath(repository.rootPath, projectPath))
    .sort((left, right) => right.rootPath.length - left.rootPath.length)[0]?.value;
}
