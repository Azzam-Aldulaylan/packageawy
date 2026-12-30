import type { ExactFileWatchRequest } from '../exactFileWatchPlan.js';
import type { ExactFileWatchEvent } from './exactFileWatchMatcher.js';

export type FileWatchReadiness =
  | { ready: true; stage: 'subscriptions-installed' | 'parents-loaded' }
  | { ready: false; reason: 'rejected' | 'malformed-reply' | 'timeout' | 'disconnected' | 'disposed' };

export type ExactFileWatchListener = (event: ExactFileWatchEvent) => void;
export type { ExactFileWatchRequest, ExactFileWatchEvent };

/** Filter replacement cannot alter the installed parent subscription or its naming policy. */
export function sameExactWatchParent(a: ExactFileWatchRequest, b: ExactFileWatchRequest): boolean {
  return a.parent === b.parent && a.pattern === b.pattern && a.recursive === b.recursive
    && a.caseSensitivity === b.caseSensitivity
    && JSON.stringify(a.caseSensitivityBySegment) === JSON.stringify(b.caseSensitivityBySegment);
}
