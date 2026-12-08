import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import type { AttemptOutcome, ChangeAdmission, HostToWebviewMessage, HostDeliveryMessage, OperationOutcome, OperationStatusFacts, RequestContext, WebviewToHostMessage } from './webviewProtocol.js';
import { isOperationRequest, REPLY_FLOWS, REQUEST_FAMILIES } from './webviewProtocol.js';

export interface OperationRecord {
  readonly id: string;
  readonly action: WebviewToHostMessage['type'];
  readonly root: string;
  readonly epoch: string;
  outcome: OperationOutcome;
  time: number;
  started: boolean;
  retireEpoch?: () => void;
}
interface AttemptRecord { action: WebviewToHostMessage['type']; root: string; epoch: string; outcome: AttemptOutcome }
interface ActiveRequest { owner: RequestDelivery; tracked: boolean; context: RequestContext; operation?: OperationRecord; answered: boolean; usageAttempt?: string }

/** Async chains keep their own identity, including progress callbacks and detached continuations. */
const requests = new AsyncLocalStorage<ActiveRequest>();
const recordHistories = new WeakMap<OperationRecord, RequestHistory>();

/** Outcome facts never depend on retaining a presentation payload. Shared by all panels in this process. */
export class RequestHistory {
  private readonly operations = new Map<string, OperationRecord>();
  private readonly retired = new Set<string>();
  private readonly attempts = new Map<string, AttemptRecord>();
  private readonly replies = new Map<string, { message: HostToWebviewMessage; bytes: number }>();
  private replyBytes = 0;

  register(context: RequestContext, root: string, change: boolean, retireEpoch?: () => void): 'new' | 'known' | 'conflict' {
    const previous = this.operations.get(context.id) ?? this.attempts.get(context.id);
    if (previous !== undefined) {
      return previous.action === context.action && previous.root === root && previous.epoch === context.epoch ? 'known' : 'conflict';
    }
    if (change) {
      const record: OperationRecord = { id: context.id, action: context.action, root, epoch: context.epoch,
        outcome: 'pending', time: Date.now(), started: false, ...(retireEpoch === undefined ? {} : { retireEpoch }) };
      this.operations.set(context.id, record);
      recordHistories.set(record, this);
    } else {
      this.attempts.set(context.id, { action: context.action, root, epoch: context.epoch, outcome: 'running' });
      if (this.attempts.size > 256) this.attempts.delete(this.attempts.keys().next().value!);
    }
    return 'new';
  }

  operation(id: string): OperationRecord | undefined { return this.operations.get(id); }

  settle(record: OperationRecord, outcome: OperationOutcome): void {
    // Keep the object captured by the writer authoritative after a panel closes.
    record.outcome = outcome;
    record.time = Date.now();
    if (outcome === 'pending') return;
    this.retired.add(record.id);
    while (this.retired.size > 1024) {
      const oldest = this.retired.values().next().value!;
      this.retired.delete(oldest);
      this.operations.get(oldest)?.retireEpoch?.();
      this.operations.delete(oldest);
      this.removeReply(oldest);
    }
  }

  answered(id: string): void {
    const attempt = this.attempts.get(id);
    if (attempt !== undefined) attempt.outcome = 'answered';
  }

  facts(id: string, kind: 'change' | 'read-only', admission: ChangeAdmission): OperationStatusFacts {
    const record = kind === 'change' ? this.operations.get(id) : this.attempts.get(id);
    return { operationId: id, operationKind: kind, outcome: record?.outcome ?? 'unknown', admission };
  }

  cache(id: string, message: HostToWebviewMessage): void {
    this.removeReply(id);
    try {
      const serialized = JSON.stringify(message);
      const bytes = Buffer.byteLength(serialized);
      if (bytes > 256 * 1024) return;
      while (this.replies.size >= 32 || this.replyBytes + bytes > 256 * 1024) this.removeReply(this.replies.keys().next().value!);
      this.replies.set(id, { message: JSON.parse(serialized) as HostToWebviewMessage, bytes });
      this.replyBytes += bytes;
    } catch {
      // Optional display caching must never affect a writer or its outcome.
    }
  }

  reply(id: string): HostToWebviewMessage | undefined {
    const reply = this.replies.get(id);
    return reply === undefined ? undefined : structuredClone(reply.message);
  }

  private removeReply(id: string): void {
    const previous = this.replies.get(id);
    if (previous !== undefined) this.replyBytes -= previous.bytes;
    this.replies.delete(id);
  }
}

export const requestHistory = new RequestHistory();

export function currentRequestContext(): RequestContext | undefined { return requests.getStore()?.context; }
export function currentOperation(): OperationRecord | undefined { return requests.getStore()?.operation; }
export function settleOperation(outcome: OperationOutcome, record = currentOperation()): void {
  if (record !== undefined) recordHistories.get(record)?.settle(record, outcome);
}
export function beginOperation(): OperationRecord | undefined {
  const record = currentOperation();
  if (record !== undefined) record.started = true;
  return record;
}

/** Shared scans can invoke a subscriber from a different request's async chain. */
export function bindRequest<Args extends unknown[], Result>(run: (...args: Args) => Result): (...args: Args) => Result {
  const active = requests.getStore();
  return (...args) => active === undefined ? requests.exit(() => run(...args)) : requests.run(active, () => run(...args));
}

/** Marks background work explicitly, even when scheduled during a request. */
export function withoutRequest<T>(run: () => T): T { return requests.exit(run); }

export class RequestDelivery {
  private session = { epoch: randomUUID() as string, retired: false };
  get epoch(): string { return this.session.epoch; }
  set epoch(value: string) { this.session = { epoch: value, retired: false }; }
  get epochRetired(): boolean { return this.session.retired; }
  retirement(): () => void {
    const session = this.session;
    return () => { session.retired = true; };
  }
  constructor(private readonly projectId: () => string, private readonly admission: () => ChangeAdmission, private readonly history = requestHistory) {}

  context(message: WebviewToHostMessage): RequestContext {
    return { id: message.request?.id ?? randomUUID(), epoch: message.type === 'ready' ? this.epoch : message.request?.epoch ?? this.epoch,
      action: message.type, family: REQUEST_FAMILIES[message.type], projectId: this.projectId() };
  }

  facts(context: RequestContext): OperationStatusFacts {
    return this.history.facts(context.id, isOperationRequest({ type: context.action }) ? 'change' : 'read-only', this.admission());
  }

  async run(context: RequestContext, run: () => Promise<void>, message?: WebviewToHostMessage, tracked = true): Promise<void> {
    const operation = this.history.operation(context.id);
    const usageAttempt = message !== undefined && 'attemptId' in message ? message.attemptId : undefined;
    await requests.run({ owner: this, tracked, context, answered: false,
      ...(operation === undefined ? {} : { operation }),
      ...(usageAttempt === undefined ? {} : { usageAttempt }),
    }, run);
  }

  /** Called before recording or sending, including when the panel has already closed. */
  prepare(message: HostToWebviewMessage): HostDeliveryMessage {
    const stored = requests.getStore();
    const active = stored?.owner === this ? stored : undefined;
    if (message.delivery !== undefined) return message as HostDeliveryMessage;
    const snapshot = ['ready', 'empty', 'stale', 'partial-error', 'fatal-error'].includes(message.status);
    const context = active?.context;
    const flow = context === undefined ? undefined : REPLY_FLOWS[context.family];
    const terminal = flow?.terminal.some(status => status === message.status) === true;
    const progress = flow?.progress.some(status => status === message.status) === true;
    const fallback = 'request' in message && ['display-unavailable', 'stale-session', 'request-rejected'].includes(message.status);
    // A superseded usage attempt now belongs to B1's replacement generation.
    const usageMatches = context?.family !== 'usage' || !('attemptId' in message) || active?.usageAttempt === message.attemptId;
    const reply = context !== undefined && active !== undefined && (terminal || progress || fallback) && usageMatches;
    const prepared: HostDeliveryMessage = { ...message,
      ...(snapshot ? { sessionEpoch: context?.epoch ?? this.epoch } : {}),
      delivery: reply ? { kind: 'reply', context } : { kind: 'broadcast', projectId: context?.projectId ?? this.projectId(), epoch: context?.epoch ?? this.epoch } };
    if (reply && !active.answered && (terminal || fallback)) {
      active.answered = true;
      if (active.tracked) {
        if (active.operation === undefined) this.history.answered(context.id);
        else this.history.cache(context.id, prepared);
      }
    }
    return prepared;
  }

  answered(): boolean { return requests.getStore()?.answered === true; }
}
