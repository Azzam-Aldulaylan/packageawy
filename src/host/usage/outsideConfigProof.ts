import { createHash } from 'node:crypto';
import * as fs from 'node:fs/promises';
import { constants, type Dirent } from 'node:fs';
import type { DependencyUsageResult } from '../../core/usage/types.js';

export const OUTSIDE_CONFIG_LIMITS = Object.freeze({
  fileBytes: 2 * 1024 * 1024,
  totalBytes: 16 * 1024 * 1024,
  roots: 500,
  probes: 2000,
  directories: 500,
  entries: 10000,
  depth: 16,
  extensions: 512,
  packageFiles: 200,
});

/** Injectable operations keep failure tests independent of local permissions. */
export type OutsideConfigFileSystem = Pick<typeof fs, 'open' | 'opendir' | 'lstat' | 'realpath' | 'readlink'>;
export type OutsideConfigLimits = { readonly [Key in keyof typeof OUTSIDE_CONFIG_LIMITS]: number };
const errorCode = (error: unknown): string | undefined => error !== null && typeof error === 'object'
  ? (error as NodeJS.ErrnoException).code : undefined;
const missing = (error: unknown): boolean => ['ENOENT', 'ENOTDIR'].includes(errorCode(error) ?? '');
const kind = (info: { isFile(): boolean; isDirectory(): boolean; isSymbolicLink(): boolean }): string =>
  info.isFile() ? 'file' : info.isDirectory() ? 'directory' : info.isSymbolicLink() ? 'link' : 'unsupported';

export class OutsideConfigPassStopped extends Error {}

/** One bounded pass. Signatures describe the operations that supplied its evidence. */
export class OutsideConfigReader {
  readonly signatures = new Map<string, string | null>();
  uncertain = false;
  private bytes = 0;
  private probes = 0;
  private directories = 0;
  private entries = 0;
  private readonly files = new Map<string, Promise<string | null>>();
  private readonly directoryEntries = new Map<string, Promise<Dirent[] | null>>();

  constructor(
    readonly cancelled: () => boolean,
    readonly io: OutsideConfigFileSystem = fs,
    readonly limits: OutsideConfigLimits = OUTSIDE_CONFIG_LIMITS
  ) {}

  check(): void {
    if (this.cancelled()) throw new OutsideConfigPassStopped();
  }

  stop(): never {
    this.uncertain = true;
    throw new OutsideConfigPassStopped();
  }

  private record(key: string, signature: string | null): void {
    // A path that changes between two reads in this pass is never trusted.
    if (this.signatures.has(key) && this.signatures.get(key) !== signature) this.stop();
    this.signatures.set(key, signature);
    if (signature === null) this.uncertain = true;
  }

  async observe<T>(operation: string, file: string, read: () => Promise<T>, signature: (value: T) => string | null): Promise<T | null> {
    this.check();
    const key = `${operation}:${file}`;
    try {
      const value = await read();
      this.check();
      this.record(key, signature(value));
      return value;
    } catch (error) {
      if (error instanceof OutsideConfigPassStopped) throw error;
      this.record(key, missing(error) ? 'missing' : null);
      return null;
    }
  }

  file(file: string): Promise<string | null> {
    this.check();
    let pending = this.files.get(file);
    if (pending === undefined) {
      pending = this.readFile(file);
      this.files.set(file, pending);
    }
    return pending;
  }

  private async readFile(file: string): Promise<string | null> {
    this.check();
    if (++this.probes > this.limits.probes) this.stop();
    const key = `file:${file}`;
    let handle: Awaited<ReturnType<typeof fs.open>> | undefined;
    try {
      // Stat before opening so a FIFO or device cannot block the reader.
      const info = await this.observe('kind', file, () => this.io.lstat(file), kind);
      if (info === null) return null;
      const target = await this.observe('realpath', file, () => this.io.realpath(file), String);
      if (target === null) return null;
      const targetInfo = await this.observe('target-kind', file, () => this.io.lstat(target), kind);
      if (targetInfo === null) return null;
      if (targetInfo.isDirectory()) {
        this.record(key, 'directory');
        return null;
      }
      if (!targetInfo.isFile()) {
        this.record(key, null);
        return null;
      }
      handle = await this.io.open(file, constants.O_RDONLY | constants.O_NONBLOCK);
      this.check();
      const opened = await handle.stat();
      this.check();
      if (!opened.isFile()) {
        this.record(key, null);
        return null;
      }
      const allowance = Math.min(this.limits.fileBytes, Math.max(0, this.limits.totalBytes - this.bytes));
      const buffer = Buffer.allocUnsafe(allowance + 1);
      let length = 0;
      while (length < buffer.length) {
        this.check();
        const read = await handle.read(buffer, length, buffer.length - length, null);
        this.check();
        this.bytes += read.bytesRead;
        length += read.bytesRead;
        if (read.bytesRead === 0) break;
      }
      if (length > allowance) {
        this.record(key, null);
        this.stop();
      }
      const bytes = buffer.subarray(0, length);
      this.record(key, `file:${opened.size}:${createHash('sha256').update(bytes).digest('hex')}`);
      return bytes.toString('utf8');
    } catch (error) {
      if (error instanceof OutsideConfigPassStopped) throw error;
      this.record(key, missing(error) ? 'missing' : errorCode(error) === 'EISDIR' ? 'directory' : null);
      return null;
    } finally {
      if (handle !== undefined) {
        try {
          await handle.close();
          this.record(`close:${file}`, 'closed');
        } catch (error) {
          if (error instanceof OutsideConfigPassStopped) throw error;
          this.record(`close:${file}`, null);
        }
      }
    }
  }

  directory(directory: string, depth: number): Promise<Dirent[] | null> {
    this.check();
    if (depth > this.limits.depth) this.stop();
    let pending = this.directoryEntries.get(directory);
    if (pending === undefined) {
      pending = this.readDirectory(directory);
      this.directoryEntries.set(directory, pending);
    }
    return pending;
  }

  private async readDirectory(directory: string): Promise<Dirent[] | null> {
    this.check();
    const key = `directory:${directory}`;
    let opened: Awaited<ReturnType<typeof fs.opendir>> | undefined;
    try {
      await this.observe('directory-realpath', directory, () => this.io.realpath(directory), String);
      opened = await this.io.opendir(directory);
      this.check();
      if (++this.directories > this.limits.directories) this.stop();
      const entries: Dirent[] = [];
      for await (const entry of opened) {
        this.check();
        if (++this.entries > this.limits.entries) {
          this.record(key, null);
          this.stop();
        }
        entries.push(entry);
      }
      this.check();
      entries.sort((a, b) => a.name.localeCompare(b.name));
      this.record(key, JSON.stringify(entries.map(entry => [entry.name, kind(entry)])));
      return entries;
    } catch (error) {
      if (error instanceof OutsideConfigPassStopped) throw error;
      this.record(key, missing(error) ? 'missing' : null);
      return null;
    } finally {
      // Async directory iteration normally closes the handle itself.
      if (opened !== undefined) {
        try {
          await opened.close();
          this.record(`directory-close:${directory}`, 'closed');
        } catch (error) {
          if (error instanceof OutsideConfigPassStopped) throw error;
          this.record(`directory-close:${directory}`, errorCode(error) === 'ERR_DIR_CLOSED' ? 'closed' : null);
        }
      }
    }
  }
}

/** Immutable evidence with only an in-flight validation shared by consumers. */
export class OutsideConfigProof {
  private pending: { promise: Promise<boolean>; consumers: Set<() => boolean> } | undefined;
  constructor(private readonly validate: (isCancelled: () => boolean) => Promise<boolean>) {}

  revalidate(current: () => boolean = () => true): Promise<boolean> {
    if (this.pending !== undefined) {
      this.pending.consumers.add(current);
      return this.pending.promise;
    }
    const consumers = new Set([current]);
    const cancelled = (): boolean => ![...consumers].some(isCurrent => isCurrent());
    const promise = (async () => this.validate(cancelled))().catch(() => false).finally(() => {
      if (this.pending?.promise === promise) this.pending = undefined;
    });
    this.pending = { promise, consumers };
    return promise;
  }
}

// Proofs stay off protocol objects, even when results are passed directly to a sink.
const proofs = new WeakMap<DependencyUsageResult, OutsideConfigProof>();
export function retainOutsideConfigProof(result: DependencyUsageResult, proof: OutsideConfigProof): void {
  proofs.set(result, proof);
}
export function outsideConfigProofs(results: Iterable<DependencyUsageResult>): OutsideConfigProof[] {
  return [...new Set([...results].flatMap(result => {
    const proof = proofs.get(result);
    return proof === undefined ? [] : [proof];
  }))];
}
export async function revalidateOutsideConfigProofs(proofs: readonly OutsideConfigProof[], current: () => boolean): Promise<boolean> {
  for (const proof of proofs) {
    if (!current()) return false;
    const valid = await proof.revalidate(current);
    if (!current() || !valid) return false;
  }
  return current();
}
