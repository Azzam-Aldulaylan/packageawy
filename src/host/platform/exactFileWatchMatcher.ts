import path from 'node:path';

import { exactWatchPathKey } from './exactFileWatchIdentity.js';
import type { ExactFileWatchRequest } from '../exactFileWatchPlan.js';

/**
 * Host/RPC normalization contract: paths are
 * absolute literal filesystem identities and kinds survive every filtering layer.
 * A folder move/rename carries oldPath and destination path together, or becomes
 * delete(oldPath) + create(path). Neither may be collapsed to a content change.
 * Enclosing subscriptions must deliver structural entries, including watched bases.
 */
export type ExactFileWatchEvent =
  | { kind: 'change' | 'create' | 'delete'; path: string }
  | { kind: 'move' | 'rename'; path: string; oldPath: string };

/** No filesystem work in callbacks, and no broad directory or glob fallback. */
export function exactFileWatchMatcher(
  request: ExactFileWatchRequest, pathModule: path.PlatformPath = path
): (event: ExactFileWatchEvent) => boolean {
  const key = (file: string) => exactWatchPathKey(file, pathModule, request.caseSensitivityBySegment ?? request.caseSensitivity);
  const files = new Set(request.files.map(key));
  const structural = new Set(request.structuralPaths.map(key));
  return event => {
    const paths = 'oldPath' in event ? [event.path, event.oldPath] : [event.path];
    return paths.some(file => files.has(key(file)) || (event.kind !== 'change' && structural.has(key(file))));
  };
}
