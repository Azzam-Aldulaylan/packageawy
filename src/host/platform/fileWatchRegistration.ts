import type { ExactFileWatchRequest } from '../exactFileWatchPlan.js';
import type { ExactFileWatchEvent } from './exactFileWatchMatcher.js';

export type FileWatchReadiness =
  | { ready: true; stage: 'subscriptions-installed' | 'parents-loaded' }
  | { ready: false; reason: 'rejected' | 'malformed-reply' | 'timeout' | 'disconnected' | 'disposed' };

export type ExactFileWatchListener = (event: ExactFileWatchEvent) => void;
export type { ExactFileWatchRequest, ExactFileWatchEvent };
