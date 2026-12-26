/**
 * A `KeyValueStore` that keeps each key in its own JSON file under one
 * directory. Used for bulky caches (registry responses, packuments) that
 * would otherwise bloat the editor's global state, which VS Code loads and
 * saves as a single value.
 *
 * `get` is synchronous, as `KeyValueStore` requires: known keys are loaded
 * asynchronously before exposing the store, then served from memory.
 * Shared entries use readLatest and updateLatest to see writes from other
 * windows. Ordinary reads use memory.
 * `update` changes the in-memory value at once and writes the file in the
 * background, one write
 * at a time per key, through a temporary file and a rename so a crash never
 * leaves half a file behind. A missing, unreadable, or corrupt file reads as
 * `undefined`. Callers validate what they read anyway.
 */

import { mkdir, readFile, rename, rm, rmdir, stat, writeFile } from 'node:fs/promises';
import * as path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import type { KeyValueStore } from '../../core/cache/keyValueStore.js';

function fileNameFor(key: string): string {
  return `${encodeURIComponent(key)}.json`;
}

const STALE_LOCK_MS = 60_000;

export class FileKeyValueStore implements KeyValueStore {
  private readonly values = new Map<string, unknown>();
  private readonly writes = new Map<string, Promise<void>>();

  constructor(private readonly directory: string) {}

  /** Load every persisted key the consumer will read before its synchronous hydration. */
  static async open(directory: string, keys: readonly string[]): Promise<FileKeyValueStore> {
    const store = new FileKeyValueStore(directory);
    for (const key of new Set(keys)) {
      store.values.set(key, await store.readLatest(key));
    }
    return store;
  }

  /** Memory only: persisted keys must have been included in `open`. */
  get(key: string): unknown {
    return this.values.get(key);
  }

  async readLatest(key: string): Promise<unknown> {
    try {
      return JSON.parse(await readFile(this.filePath(key), 'utf8')) as unknown;
    } catch {
      return undefined;
    }
  }

  async updateLatest(key: string, change: (current: unknown) => unknown): Promise<unknown> {
    await mkdir(this.directory, { recursive: true });
    const lock = `${this.filePath(key)}.lock`;
    const deadline = Date.now() + 1_000;
    for (;;) {
      try {
        await mkdir(lock);
        break;
      } catch (cause) {
        if ((cause as NodeJS.ErrnoException).code !== 'EEXIST' || Date.now() >= deadline) throw cause;
        const info = await stat(lock).catch(() => undefined);
        if (info !== undefined && Date.now() - info.mtimeMs > STALE_LOCK_MS) {
          await rmdir(lock).catch(() => undefined);
        }
        await delay(20);
      }
    }
    try {
      const current = await this.readLatest(key);
      const value = change(current);
      if (value !== current) await this.write(key, value);
      this.values.set(key, value);
      return value;
    } finally {
      await rmdir(lock);
    }
  }

  /**
   * Rejects when the file could not be written, so a caller never treats an
   * unsaved value as saved. A failed write does not block later writes of
   * the same key, which still run in order.
   */
  update(key: string, value: unknown): Promise<void> {
    this.values.set(key, value);
    const previous = this.writes.get(key) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(() => this.write(key, value));
    this.writes.set(key, next);
    return next;
  }

  private filePath(key: string): string {
    return path.join(this.directory, fileNameFor(key));
  }

  private async write(key: string, value: unknown): Promise<void> {
    const target = this.filePath(key);
    if (value === undefined) {
      await rm(target, { force: true });
      return;
    }
    await mkdir(this.directory, { recursive: true });
    const temporary = `${target}.${process.pid}.tmp`;
    await writeFile(temporary, JSON.stringify(value), 'utf8');
    await rename(temporary, target);
  }
}

/**
 * The file store at `directory` when it can be written, otherwise
 * `fallback` (global state), so a read-only or full disk keeps the cache
 * where it already was.
 */
export async function createCacheStore(
  directory: string,
  fallback: KeyValueStore,
  keys: readonly string[]
): Promise<{ store: KeyValueStore; fileBacked: boolean }> {
  try {
    await mkdir(directory, { recursive: true });
    const probe = path.join(directory, `.write-check.${process.pid}`);
    await writeFile(probe, '');
    await rm(probe, { force: true });
    return { store: await FileKeyValueStore.open(directory, keys), fileBacked: true };
  } catch {
    return { store: fallback, fileBacked: false };
  }
}

/**
 * Moves `keys` from `from` (the old home, usually global state) to `to`.
 * A value already in `to` wins: it is newer than anything left behind.
 * The old key is cleared only once `to` holds the value on disk. When the
 * write fails the old key stays and the move is tried again next time.
 */
export async function migrateStoreKeys(
  from: KeyValueStore,
  to: KeyValueStore,
  keys: readonly string[]
): Promise<void> {
  for (const key of keys) {
    const legacy = from.get(key);
    if (legacy === undefined) continue;
    try {
      if (to.get(key) === undefined) await to.update(key, legacy);
    } catch {
      continue;
    }
    await from.update(key, undefined);
  }
}
