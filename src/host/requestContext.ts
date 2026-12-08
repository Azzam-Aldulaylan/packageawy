import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import type { AttemptOutcome, ChangeAdmission, HostToWebviewMessage, HostDeliveryMessage, OperationOutcome, OperationStatusFacts, RequestContext, WebviewToHostMessage } from './webviewProtocol.js';
import { isOperationRequest, isRequestContext, isUsageCorrelation, REPLY_FLOWS, REQUEST_FAMILIES, READ_LIFETIMES_MS } from './webviewProtocol.js';
import { isValidOutbound, logInvalidOutbound, type OutboundValidationIssue } from './outboundValidation.js';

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
interface ActiveRequest { owner: RequestDelivery; tracked: boolean; context: RequestContext; operation?: OperationRecord; answered: boolean; stopLiveness?: () => void; usageAttempt?: string }

/** Async chains keep their own identity, including progress callbacks and detached continuations. */
const requests = new AsyncLocalStorage<ActiveRequest>();
const recordHistories = new WeakMap<OperationRecord, RequestHistory>();

/** Read own data descriptors only, even when the original shape is invalid. */
function outboundProperties(value: unknown): { values: Record<string, unknown>; plain: boolean } {
  const values: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  if (value === null || typeof value !== 'object') return { values, plain: false };
  const prototype: unknown = Object.getPrototypeOf(value);
  let plain = (prototype === Object.prototype || prototype === null) && Object.getOwnPropertySymbols(value).length === 0;
  for (const [key, descriptor] of Object.entries(Object.getOwnPropertyDescriptors(value))) {
    if (!descriptor.enumerable || !('value' in descriptor)) plain = false;
    if ('value' in descriptor) values[key] = descriptor.value;
  }
  return { values, plain };
}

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
  private readonly liveReads = new Map<string, { family: RequestContext['family']; requestId: string | undefined; attemptId: string | undefined; stop(): void }>();
  private disposed = false;

  /** Small control messages only: never capture, clone or inspect a result payload. */
  watchRead(context: RequestContext, options: {
    supersedeFamily?: boolean; requestId?: string | undefined; attemptId?: string | undefined;
  } = {}): () => void {
    const lifetime = READ_LIFETIMES_MS[context.family];
    if (this.disposed || lifetime === undefined || this.emit === undefined) return () => {};
    // A newer display in the same family supersedes its predecessor's heartbeat.
    if (options.supersedeFamily !== false) {
      for (const read of this.liveReads.values()) if (read.family === context.family) read.stop();
    }
    let sequence = 0;
    const started = Date.now(), startedMonotonic = performance.now();
    const stop = () => { clearInterval(timer); this.liveReads.delete(context.id); };
    const timer = setInterval(() => {
      if (Date.now() - started >= lifetime || performance.now() - startedMonotonic >= lifetime) { stop(); return; }
      this.emit?.({ status: 'request-liveness', sequence: ++sequence, delivery: { kind: 'reply', context } });
    }, 15_000);
    timer.unref();
    this.liveReads.set(context.id, { family: context.family, requestId: options.requestId, attemptId: options.attemptId, stop });
    return stop;
  }

  /** Queued host-owned B1 generations use the same bounded history and heartbeat. */
  replacement(id: string, projectId: string, root: string, predecessorAttemptId?: string): () => void {
    const context: RequestContext = { id, epoch: this.epoch, action: 'where-used', family: 'usage', projectId };
    this.history.register(context, root, false);
    // Several previously viewed packages can be queued at once. Replacing one
    // package must not silence another package's still-visible replacement.
    for (const read of this.liveReads.values()) {
      if (read.family === 'usage' && read.attemptId === predecessorAttemptId) read.stop();
    }
    const stop = this.watchRead(context, { supersedeFamily: false, attemptId: id });
    return () => { stop(); this.history.answered(id); };
  }

  dispose(): void {
    this.disposed = true;
    for (const read of this.liveReads.values()) read.stop();
  }

  private session = { epoch: randomUUID() as string, retired: false };
  get epoch(): string { return this.session.epoch; }
  set epoch(value: string) {
    for (const read of this.liveReads.values()) read.stop();
    this.session = { epoch: value, retired: false };
  }
  get epochRetired(): boolean { return this.session.retired; }
  retirement(): () => void {
    const session = this.session;
    return () => { session.retired = true; };
  }
  constructor(private readonly projectId: () => string, private readonly admission: () => ChangeAdmission, private readonly history = requestHistory,
    private readonly emit?: (message: HostToWebviewMessage) => void) {}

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
    const active: ActiveRequest = { owner: this, tracked, context, answered: false,
      ...(operation === undefined ? {} : { operation }),
      ...(usageAttempt === undefined ? {} : { usageAttempt }),
    };
    const cancelledFamily: Partial<Record<WebviewToHostMessage['type'], RequestContext['family']>> = {
      'cancel-usage-analysis': 'usage', 'cancel-removal-impact': 'removal-impact',
      'cancel-smart-cleanup-metadata': 'cleanup-metadata', 'cancel-upgrade-targets': 'upgrade-targets',
      'cancel-remediation-analysis': 'remediation-analysis',
      'cancel-upgrade': 'upgrade-analysis', 'cancel-remove': 'remove-analysis',
    };
    const family = cancelledFamily[context.action];
    const requestId = message !== undefined && 'requestId' in message ? message.requestId : undefined;
    if (tracked && family !== undefined) {
      for (const read of this.liveReads.values()) {
        if (read.family === family && (requestId === undefined || read.requestId === requestId)) read.stop();
      }
    }
    if (tracked && context.action === 'cancel-usage-analysis') {
      for (const read of this.liveReads.values()) if (read.family === 'cleanup') read.stop();
    }
    if (tracked && context.action === 'change-project') {
      for (const read of this.liveReads.values()) read.stop();
    }
    if (tracked) active.stopLiveness = this.watchRead(context, { requestId, attemptId: usageAttempt });
    try { await requests.run(active, run); }
    finally { active.stopLiveness?.(); }
  }

  /** Called before recording or sending, including when the panel has already closed. */
  prepare(message: HostToWebviewMessage, log: (issue: OutboundValidationIssue) => void = () => {}): HostDeliveryMessage | undefined {
    const stored = requests.getStore();
    const active = stored?.owner === this ? stored : undefined;
    const context = active?.context;
    const flow = context === undefined ? undefined : REPLY_FLOWS[context.family];
    let status: unknown;
    let reply = false;
    let terminal = false;
    let progress = false;
    let replyContext = context;
    let prepared: HostDeliveryMessage | undefined;
    let safeMessage: Record<string, unknown> = {};
    try {
      // Inspect the original before a spread, classification, or field read can
      // execute accessors and turn them into ordinary data properties.
      const original = outboundProperties(message);
      safeMessage = original.values;
      status = safeMessage['status'];
      terminal = flow?.terminal.some(value => value === status) === true ||
        (typeof status === 'string' && ['display-unavailable', 'stale-session', 'request-rejected'].includes(status));
      progress = status === 'request-liveness' || flow?.progress.some(value => value === status) === true;
      reply = context !== undefined && (terminal || progress);
      // Only valid correlation can identify B1's replacement generation.
      // Malformed foreground correlation must fail through the active request.
      if (context?.family === 'usage' && isUsageCorrelation(safeMessage) &&
          active?.usageAttempt !== safeMessage['attemptId']) reply = false;
      if (safeMessage['delivery'] !== undefined) {
        const envelope = outboundProperties(safeMessage['delivery']);
        reply = envelope.values['kind'] === 'reply';
        if (reply) {
          const explicit = outboundProperties(envelope.values['context']);
          if (explicit.plain && isRequestContext(explicit.values)) {
            replyContext = { ...explicit.values };
            const explicitFlow = REPLY_FLOWS[replyContext.family];
            progress = status === 'request-liveness' || explicitFlow.progress.some(value => value === status);
            terminal = explicitFlow.terminal.some(value => value === status) ||
              (typeof status === 'string' && ['display-unavailable', 'stale-session', 'request-rejected'].includes(status));
          }
        }
        if (original.plain) prepared = message as HostDeliveryMessage;
      } else if (original.plain) {
        const snapshot = typeof status === 'string' && ['ready', 'empty', 'stale', 'partial-error', 'fatal-error'].includes(status);
        prepared = { ...safeMessage,
          ...(snapshot ? { sessionEpoch: context?.epoch ?? this.epoch } : {}),
          delivery: reply && context !== undefined ? { kind: 'reply', context } :
            { kind: 'broadcast', projectId: context?.projectId ?? this.projectId(), epoch: context?.epoch ?? this.epoch } } as HostDeliveryMessage;
      }
    } catch {
      // Validation also covers payload construction. It never changes a host outcome.
    }
    if (prepared === undefined || !isValidOutbound(prepared)) {
      logInvalidOutbound(status, reply ? replyContext?.family : undefined, log);
      if (!reply || progress || replyContext === undefined) return undefined;
      prepared = this.unavailable(replyContext, safeMessage);
      if (prepared === undefined) return undefined;
      terminal = true;
    }
    if (active !== undefined && prepared.delivery.kind === 'reply' &&
        prepared.delivery.context.id === context?.id && !active.answered && terminal) {
      active.answered = true;
      active.stopLiveness?.();
      if (active.tracked) {
        if (active.operation === undefined) this.history.answered(active.context.id);
        else this.history.cache(active.context.id, prepared);
      }
    }
    return prepared;
  }

  private unavailable(context: RequestContext, message: Record<string, unknown>): HostDeliveryMessage | undefined {
    const fallback: HostDeliveryMessage = { status: 'display-unavailable', request: context,
      reason: 'The response is not available for display.', delivery: { kind: 'reply', context },
      ...(context.action === 'ready' ? { sessionEpoch: context.epoch } : {}) };
    try {
      const facts = message.status === 'operation-status' ? {
        operationId: message.operationId, operationKind: message.operationKind, outcome: message.outcome, admission: message.admission,
      } : 'facts' in message ? message.facts : undefined;
      if (facts !== undefined) {
        const withFacts = { ...fallback, facts };
        if (isValidOutbound(withFacts)) return withFacts;
      }
    } catch {
      // A bad presentation cannot prevent a fresh authoritative facts lookup.
    }
    try {
      const withFacts = { ...fallback, facts: this.facts(context) };
      if (isValidOutbound(withFacts)) return withFacts;
    } catch {
      // Facts are optional. A failed admission lookup must not hide the fallback.
    }
    return isValidOutbound(fallback) ? fallback : undefined;
  }

  answered(): boolean { return requests.getStore()?.answered === true; }
}
