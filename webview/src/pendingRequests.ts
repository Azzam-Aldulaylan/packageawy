import type { RequestTrace } from '../../src/host/requestTrace.js';
import { isOperationRequest, REPLY_FLOWS, REQUEST_FAMILIES, READ_LIFETIMES_MS } from '../../src/host/webviewProtocol.js';
import type { HostToWebviewMessage, RequestContext, WebviewRequestMessage } from '../../src/host/webviewProtocol.js';

export const READ_UNAVAILABLE = 'Not available right now';
export interface PendingRead {
  message: WebviewRequestMessage;
  context: RequestContext;
  deadline: number;
  lifetimeDeadline?: number;
  lifetimeWallDeadline?: number;
  livenessSequence: number;
  wallDeadline?: number;
  packageName?: string;
  selection?: readonly string[];
  waitingSince?: { mono: number; wall: number };
  query?: { id: string; deadline: number; wallDeadline: number };
}
interface PendingOptions {
  trace?(event: RequestTrace): void;
  monotonic(): number;
  wall(): number;
  query(operationId: string): string;
  retire(id: string): void;
  unavailable(read: PendingRead): void;
}

/** Display deadlines own no host work. A resume asks the host before trusting elapsed time. */
export function createPendingRequests(options: PendingOptions) {
  const pending = new Map<string, PendingRead>();
  let documentVisible = true, hostVisible = true;
  let lastMono = options.monotonic(), lastWall = options.wall();
  const expired = (read: PendingRead) => read.waitingSince === undefined && (
    (read.lifetimeDeadline !== undefined && options.monotonic() >= read.lifetimeDeadline) ||
    (read.lifetimeWallDeadline !== undefined && options.wall() >= read.lifetimeWallDeadline));
  const visible = () => documentVisible && hostVisible;
  const remove = (id: string) => {
    const read = pending.get(id);
    pending.delete(id);
    if (read?.query !== undefined) options.retire(read.query.id);
  };
  const trace = (read: PendingRead, stage: RequestTrace['stage'], reason: RequestTrace['reason']) => options.trace?.({ id: read.context.id, stage, reason });
  const unavailable = (read: PendingRead, reason: RequestTrace['reason']) => {
    trace(read, 'unavailable', reason);
    remove(read.context.id);
    options.unavailable(read);
    options.retire(read.context.id);
  };
  const reconcile = (cause: 'resume' | 'clock') => {
    // Register query ownership before posting, including synchronous transports.
    for (const read of [...pending.values()]) {
      if (expired(read)) { unavailable(read, 'lifetime'); continue; }
      if (read.query !== undefined || read.context.family === 'operation-status') continue;
      trace(read, 'reconcile', cause);
      read.query = { id: '', deadline: options.monotonic() + 15_000, wallDeadline: options.wall() + 15_000 };
      read.query.id = options.query(read.context.id);
    }
  };
  const waiting = (read: PendingRead, value: boolean) => {
    if (value && read.waitingSince === undefined) read.waitingSince = { mono: options.monotonic(), wall: options.wall() };
    else if (!value && read.waitingSince !== undefined) {
      if (read.lifetimeDeadline !== undefined) read.lifetimeDeadline += Math.max(0, options.monotonic() - read.waitingSince.mono);
      if (read.lifetimeWallDeadline !== undefined) read.lifetimeWallDeadline += Math.max(0, options.wall() - read.waitingSince.wall);
      delete read.waitingSince;
    }
  };
  const cause = (read: PendingRead): RequestTrace['reason'] => expired(read) ? 'lifetime' :
    read.query !== undefined || read.context.family === 'operation-status' ? 'query-deadline' : 'silence';
  return {
    register(message: WebviewRequestMessage, projectId: string) {
      const family = REQUEST_FAMILIES[message.type];
      if (family === 'utility' || isOperationRequest(message)) return;
      // Only one display owns a family, except independent status checks.
      for (const read of [...pending.values()]) {
        if (read.context.family === family && (family !== 'operation-status' ||
            (read.message.type === 'query-operation-status' && message.type === 'query-operation-status' && read.message.operationId === message.operationId))) {
          remove(read.context.id); options.retire(read.context.id);
        }
      }
      const lifetime = READ_LIFETIMES_MS[family];
      pending.set(message.request.id, { livenessSequence: 0,
        ...(lifetime === undefined ? {} : { lifetimeDeadline: options.monotonic() + lifetime, lifetimeWallDeadline: options.wall() + lifetime }), message, context: { ...message.request, action: message.type, family, projectId },
        deadline: options.monotonic() + (family === 'operation-status' ? 15_000 : 45_000),
        ...(family === 'operation-status' ? { wallDeadline: options.wall() + 15_000 } : {}) });
    },
    /** A new attempt may renew silence detection, but not the visible wait's lifetime. */
    replace(predecessorId: string, prepare: () => WebviewRequestMessage) {
      const previous = pending.get(predecessorId);
      const message = prepare();
      const replacement = pending.get(message.request.id);
      if (previous !== undefined && replacement !== undefined) {
        if (previous.lifetimeDeadline !== undefined) replacement.lifetimeDeadline = previous.lifetimeDeadline;
        if (previous.lifetimeWallDeadline !== undefined) replacement.lifetimeWallDeadline = previous.lifetimeWallDeadline;
      }
    },
    retire: remove,
    reconciling: (id: string, queryId: string): boolean => pending.get(id)?.query?.id === queryId,
    retireWhere(predicate: (read: PendingRead) => boolean) {
      for (const read of [...pending.values()]) if (predicate(read)) { remove(read.context.id); options.retire(read.context.id); }
    },
    receive(message: HostToWebviewMessage): boolean {
      const delivery = message.delivery;
      if (delivery?.kind !== 'reply') return true;
      const id = delivery.context.id;
      for (const read of pending.values()) {
        if (read.query?.id !== id) continue;
        options.retire(id);
        if (expired(read)) { unavailable(read, 'lifetime'); return false; }
        // A query has its own fixed deadline. Progress on the original cannot extend it.
        if (options.monotonic() >= read.query.deadline || options.wall() >= read.query.wallDeadline) { unavailable(read, 'query-deadline'); return false; }
        if (message.status === 'operation-status' && message.operationId === read.context.id && message.operationKind === 'read-only' && message.outcome === 'running') {
          trace(read, 'reconcile', 'running');
          waiting(read, message.waitingForUser === true);
          delete read.query;
          read.deadline = options.monotonic() + 45_000;
        } else unavailable(read, message.status === 'operation-status' && message.outcome === 'answered' ? 'query-answered' :
          message.status === 'operation-status' && message.outcome === 'unknown' ? 'query-unknown' : 'query-outcome');
        return false;
      }
      const read = pending.get(id);
      if (read === undefined) return message.status !== 'request-liveness';
      if (expired(read)) { unavailable(read, 'lifetime'); return false; }
      if (message.status === 'request-liveness') {
        if (message.sequence > read.livenessSequence) {
          read.livenessSequence = message.sequence;
          waiting(read, message.waitingForUser === true);
          read.deadline = options.monotonic() + 45_000;
        }
        return false;
      }
      if (read.context.family === 'operation-status' && (options.monotonic() >= read.deadline ||
          (read.wallDeadline !== undefined && options.wall() >= read.wallDeadline))) { unavailable(read, 'query-deadline'); return false; }
      const flow = REPLY_FLOWS[read.context.family];
      if (message.status === 'display-unavailable' || message.status === 'stale-session' || message.status === 'request-rejected' ||
          flow.terminal.some(status => status === message.status)) remove(id);
      else if (flow.progress.some(status => status === message.status)) read.deadline = options.monotonic() + 45_000;
      return true;
    },
    visibility(source: 'document' | 'host', value: boolean) {
      if ((source === 'document' ? documentVisible : hostVisible) === value) return;
      const wasVisible = visible();
      if (source === 'document') documentVisible = value;
      else hostVisible = value;
      lastMono = options.monotonic(); lastWall = options.wall();
      for (const read of pending.values()) trace(read, 'visibility', `${source}-${value ? 'visible' : 'hidden'}`);
      if (!wasVisible && visible()) reconcile('resume');
    },
    tick() {
      const mono = options.monotonic(), wall = options.wall();
      const monoStep = mono - lastMono, wallStep = wall - lastWall;
      lastMono = mono; lastWall = wall;
      if (!visible()) return;
      if (monoStep > 5_000 || wallStep - monoStep > 5_000 || monoStep < 0) {
        reconcile('clock');
        for (const read of [...pending.values()]) {
          if (expired(read) || (read.query !== undefined && (mono >= read.query.deadline || wall >= read.query.wallDeadline)) ||
              (read.wallDeadline !== undefined && wall >= read.wallDeadline)) unavailable(read, cause(read));
        }
        return;
      }
      for (const read of [...pending.values()]) {
        if (expired(read) || mono >= (read.query?.deadline ?? read.deadline) ||
            (read.wallDeadline !== undefined && wall >= read.wallDeadline)) unavailable(read, cause(read));
      }
    },
    clear() { for (const id of [...pending.keys()]) { remove(id); options.retire(id); } },
  };
}
