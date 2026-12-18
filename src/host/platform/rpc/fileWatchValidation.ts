import path from 'node:path';
import type { ExactFileWatchEvent } from '../exactFileWatchMatcher.js';
import { ErrorCodes, ResponseError } from './jsonRpc.js';

const invalid = (): never => { throw new ResponseError(ErrorCodes.InvalidParams, 'Invalid file event'); };
function object(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return invalid();
  return value as Record<string, unknown>;
}
function absolute(value: unknown): string {
  if (typeof value !== 'string' || value.includes('\0') || !(path.isAbsolute(value) || path.win32.isAbsolute(value))) return invalid();
  return value;
}

export function validateWatchId(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) {
    throw new ResponseError(ErrorCodes.InvalidParams, 'watchId must be a safe positive integer');
  }
  return value;
}

/** New structured events take precedence. Legacy path batches remain accepted for one release. */
export function parseFileEvents(params: unknown): { watchId: number; paths: string[]; events: ExactFileWatchEvent[] } {
  const value = object(params);
  if (Object.keys(value).some(key => !['watchId', 'path', 'paths', 'events', 'eventVersion'].includes(key))) invalid();
  const watchId = validateWatchId(value['watchId']);
  const legacy = value['paths'] === undefined ? (value['path'] === undefined ? undefined : [value['path']]) : value['paths'];
  if (value['paths'] !== undefined && value['path'] !== undefined) invalid();
  if (legacy !== undefined && !Array.isArray(legacy)) invalid();
  const paths = legacy === undefined ? undefined : (legacy as unknown[]).map(absolute);
  if (value['events'] === undefined) {
    if (value['eventVersion'] !== undefined || paths === undefined) return invalid();
    return { watchId, paths, events: [...new Set(paths)].map(path => ({ kind: 'change', path })) };
  }
  if (value['eventVersion'] !== 1 || !Array.isArray(value['events'])) return invalid();
  const events = value['events'].map(item => {
    const event = object(item);
    const kind = event['kind'];
    const paired = kind === 'move' || kind === 'rename';
    if (!paired && !['change', 'create', 'delete'].includes(kind as string)) return invalid();
    if (Object.keys(event).sort().join(',') !== (paired ? 'kind,oldPath,path' : 'kind,path')) return invalid();
    const file = absolute(event['path']);
    return paired ? { kind, path: file, oldPath: absolute(event['oldPath']) } as ExactFileWatchEvent
      : { kind, path: file } as ExactFileWatchEvent;
  });
  const identities = events.flatMap(event => 'oldPath' in event ? [event.oldPath, event.path] : [event.path]);
  if (paths !== undefined && JSON.stringify([...new Set(paths)]) !== JSON.stringify([...new Set(identities)])) invalid();
  return { watchId, events, paths: identities };
}
