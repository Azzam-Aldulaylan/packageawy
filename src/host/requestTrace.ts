export const TRACE_STAGES = ['webview-send', 'webview-accept', 'webview-reject', 'reconcile', 'unavailable', 'visibility'] as const;
export const TRACE_REASONS = ['send', 'accepted', 'unknown', 'dismissed', 'answered', 'action', 'family', 'operation', 'ready',
  'epoch', 'project', 'lifetime', 'silence', 'query-deadline', 'query-outcome', 'query-answered', 'query-unknown', 'running', 'document-hidden',
  'document-visible', 'host-hidden', 'host-visible', 'resume', 'clock', 'pending'] as const;
export interface RequestTrace {
  id: string;
  stage: typeof TRACE_STAGES[number];
  reason: typeof TRACE_REASONS[number];
}
export function isRequestTrace(value: unknown): value is RequestTrace {
  if (value === null || typeof value !== 'object') return false;
  const trace = value as Record<string, unknown>;
  return Object.keys(trace).length === 3 && typeof trace.id === 'string' && /^[a-zA-Z0-9-]{1,256}$/.test(trace.id) &&
    TRACE_STAGES.some(stage => stage === trace.stage) && TRACE_REASONS.some(reason => reason === trace.reason);
}
export function requestTraceLine(trace: RequestTrace): string {
  return `request id=${trace.id} stage=${trace.stage} reason=${trace.reason}`;
}

export function safeTraceId(id: string): string {
  return /^[a-zA-Z0-9-]{1,256}$/.test(id) ? id : 'invalid';
}

export function logRequestTrace(trace: RequestTrace, log?: (line: string) => void): void {
  try { log?.(requestTraceLine(trace)); } catch { /* Diagnostics own no dispatch. */ }
}
