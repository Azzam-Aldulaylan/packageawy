import type { HostToWebviewMessage, RequestIdentity, WebviewRequestMessage, WebviewToHostMessage } from '../../src/host/webviewProtocol.js';
import { isOperationRequest, REPLY_FLOWS, REQUEST_FAMILIES } from '../../src/host/webviewProtocol.js';

export interface SentRequest { message: WebviewToHostMessage; identity: RequestIdentity; projectId: string; dismissed: boolean; answered: boolean }

/** One namespace per webview load. Payload ids continue to identify their existing review owners. */
export function createRequestIdentity(hooks?: { prepared?(request: SentRequest): void; dismissed?(id: string): void; projectChanged?(): void }) {
  const namespace = globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  let sequence = 0;
  let epoch = 'awaiting-ready';
  let projectId = 'unselected';
  let readyId: string | undefined;
  const sent = new Map<string, SentRequest>();
  const next = (): RequestIdentity => ({ id: `${namespace}-${++sequence}`, epoch });
  return {
    next,
    prepare(message: WebviewToHostMessage): WebviewRequestMessage {
      const identity = message.request ?? next();
      const family = REQUEST_FAMILIES[message.type];
      if (family !== 'utility' && family !== 'operation-status' && !isOperationRequest(message)) {
        for (const previous of sent.values()) {
          if (!isOperationRequest(previous.message) && REQUEST_FAMILIES[previous.message.type] === family && !previous.dismissed) {
            previous.dismissed = true;
            hooks?.dismissed?.(previous.identity.id);
          }
        }
      }
      if (message.type === 'ready') readyId = identity.id;
      sent.set(identity.id, { message, identity, projectId, dismissed: false, answered: REQUEST_FAMILIES[message.type] === 'utility' });
      // Active changes stay addressable until the display has settled or been dismissed.
      if (sent.size > 512) {
        for (const [id, request] of sent) {
          if (request.answered || request.dismissed) { sent.delete(id); break; }
        }
      }
      hooks?.prepared?.(sent.get(identity.id)!);
      return { ...message, request: identity };
    },
    receive(message: HostToWebviewMessage): boolean {
      const delivery = message.delivery;
      if (delivery?.kind === 'reply') {
        const request = sent.get(delivery.context.id);
        if (request === undefined || request.dismissed || (request.answered && REQUEST_FAMILIES[request.message.type] !== 'dashboard' && !isOperationRequest(request.message)) || request.message.type !== delivery.context.action ||
            REQUEST_FAMILIES[request.message.type] !== delivery.context.family) return false;
        if (message.status === 'operation-status' && request.message.type === 'query-operation-status' &&
            (message.operationId !== request.message.operationId || message.operationKind !== request.message.operationKind)) return false;
        if (request.message.type === 'ready' && delivery.context.id !== readyId) return false;
        if (request.message.type !== 'ready' && (delivery.context.epoch !== request.identity.epoch ||
            delivery.context.epoch !== epoch || request.projectId !== projectId || delivery.context.projectId !== request.projectId)) return false;
        if (REPLY_FLOWS[delivery.context.family].terminal.some(status => status === message.status)) request.answered = true;
      } else if (delivery !== undefined && delivery.epoch !== epoch && message.sessionEpoch === undefined) return false;
      if (message.sessionEpoch !== undefined) {
        // Only a reply to this mount's ready can replace an established epoch.
        if (epoch !== 'awaiting-ready' && message.sessionEpoch !== epoch &&
            !(delivery?.kind === 'reply' && delivery.context.action === 'ready')) return false;
        epoch = message.sessionEpoch;
      }
      if ('data' in message && projectId !== message.data.project.id) {
        const previous = projectId;
        projectId = message.data.project.id;
        // The first snapshot establishes the wire identity for the ready request.
        if (previous !== 'unselected') hooks?.projectChanged?.();
      }
      return true;
    },
    lookup(id: string): SentRequest | undefined { return sent.get(id); },
    dismiss(id: string): void { const request = sent.get(id); if (request !== undefined) request.dismissed = true; hooks?.dismissed?.(id); },
    projectId: () => projectId,
    epoch: (): string => epoch,
  };
}
