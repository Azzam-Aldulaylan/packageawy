import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';

export type ProjectInputReason = 'manifest' | 'registry' | 'membership' | 'lockfile' | 'pnpmfile' | 'pnpm-config' | 'structure';
export type ProjectInputOperation = 'read' | 'probe' | 'search' | 'lstat' | 'read-no-follow';
export interface ProjectInputDependency {
  path: string;
  kind: 'file' | 'structural';
  reason: ProjectInputReason;
  operation: ProjectInputOperation;
  status: 'pending' | 'read' | 'present' | 'absent' | 'unreadable';
  /** Host-private content comparison. Never retain configuration text or credentials. */
  signature?: string;
}

const active = new AsyncLocalStorage<ProjectInputRecorder>();
const projects = new WeakMap<object, readonly ProjectInputDependency[]>();

/** One discovery attempt, including failed operations and early refusals. */
export class ProjectInputRecorder {
  private readonly entries: ProjectInputDependency[] = [];

  constructor(private readonly parent?: ProjectInputRecorder) {}

  run<T>(work: () => T): T {
    return active.run(this, work);
  }

  snapshot(): readonly ProjectInputDependency[] {
    return this.entries.map(entry => ({ ...entry }));
  }

  private include(entry: ProjectInputDependency): void {
    this.entries.push(entry);
    this.parent?.include(entry);
  }

  begin(file: string, reason: ProjectInputReason, operation: ProjectInputOperation): ProjectInputDependency {
    const entry: ProjectInputDependency = { path: file, kind: reason === 'structure' ? 'structural' : 'file', reason, operation, status: 'pending' };
    this.include(entry);
    return entry;
  }
}

/** Metadata lives beside the host result, never on a serializable result field. */
export function projectInputs(project: object): readonly ProjectInputDependency[] {
  return (projects.get(project) ?? []).map(entry => ({ ...entry }));
}

export async function recordProjectInputs<T extends object>(work: () => Promise<T>): Promise<T> {
  // Each invocation owns its subtree; parent recorders still aggregate all children.
  const recorder = new ProjectInputRecorder(active.getStore());
  return recorder.run(async () => {
    const result = await work();
    // A cached/shared result must not overwrite an earlier invocation's metadata.
    // Preserve its prototype and fields while giving this invocation its own identity.
    const owned: T = projects.has(result)
      ? Object.assign(Object.create(Object.getPrototypeOf(result)) as T, result) : result;
    projects.set(owned, recorder.snapshot());
    return owned;
  });
}

/** Begin before invoking the filesystem operation, including synchronously thrown failures. */
export async function observeProjectInput<T>(
  file: string, reason: ProjectInputReason, operation: ProjectInputOperation, work: () => Promise<T>
): Promise<T> {
  const entry = active.getStore()?.begin(file, reason, operation);
  try {
    const value = await work();
    if (entry !== undefined) {
      entry.status = operation === 'read' || operation === 'read-no-follow' ? 'read' : 'present';
      if (typeof value === 'string') entry.signature = createHash('sha256').update(value).digest('hex');
    }
    return value;
  } catch (cause) {
    if (entry !== undefined) {
      const code = (cause as NodeJS.ErrnoException | null)?.code;
      entry.status = code === 'ENOENT' || code === 'ENOTDIR' ? 'absent' : 'unreadable';
    }
    throw cause;
  }
}

/** Record the bounded candidates before checking which lockfiles exist. */
export async function observeLockfileSearch(files: readonly string[], work: () => Promise<string[]>): Promise<string[]> {
  const entries = files.map(file => active.getStore()?.begin(file, 'lockfile', 'search'));
  try {
    const found = await work();
    const present = new Set(found);
    entries.forEach(entry => { if (entry !== undefined) entry.status = present.has(entry.path) ? 'present' : 'absent'; });
    return found;
  } catch (cause) {
    entries.forEach(entry => { if (entry !== undefined) entry.status = 'unreadable'; });
    throw cause;
  }
}
