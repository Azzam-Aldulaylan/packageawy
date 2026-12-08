import type { OperationStatusFacts, RequestContext } from '../../src/host/webviewProtocol.js';

export interface ChangeDisplayState {
  request: RequestContext;
  reason: string;
  facts?: OperationStatusFacts;
  open: boolean;
  blocked: boolean;
  query: { phase: 'idle' | 'checking' | 'answered' | 'unavailable'; id?: string };
}

/** Display loss is separate from operation failure and never starts recovery. */
export function unavailableChange(request: RequestContext, reason: string, facts?: OperationStatusFacts): ChangeDisplayState {
  return { request, reason, ...(facts === undefined ? {} : { facts }), open: true, blocked: true, query: { phase: 'idle' } };
}

export function applyStatusAnswer(state: ChangeDisplayState | null, queryId: string, facts: OperationStatusFacts): ChangeDisplayState | null {
  if (state === null || state.query.phase !== 'checking' || state.query.id !== queryId ||
      facts.operationId !== state.request.id || facts.operationKind !== 'change') return state;
  return { ...state, facts, blocked: facts.admission !== 'allowed', query: { phase: 'answered' } };
}
