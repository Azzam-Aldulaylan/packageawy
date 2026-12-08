import { HOST_MESSAGE_STATUSES, isHostToWebviewMessage } from './webviewProtocol.js';
import type { HostDeliveryMessage, ReplyFamily } from './webviewProtocol.js';
import { isImmutableJson } from '../core/immutableJson.js';

export interface OutboundValidationIssue {
  type: string;
  family: ReplyFamily | 'broadcast';
  fieldPath: '$';
}

/** Boolean protocol guards report the whole rejected shape, without copying payload fields. */
export function logInvalidOutbound(status: unknown, family: ReplyFamily | undefined,
  log: (issue: OutboundValidationIssue) => void): void {
  try {
    log({ type: typeof status === 'string' && Object.hasOwn(HOST_MESSAGE_STATUSES, status) ? status : 'unknown',
      family: family ?? 'broadcast', fieldPath: '$' });
  } catch {
    // A broken logger must not reach a transaction.
  }
}

/** Use the webview's guard after checking serialization hazards. Never throw. */
export function isValidOutbound(message: unknown): message is HostDeliveryMessage {
  try {
    // Frozen own data cannot prevent hooks added later to shared prototypes.
    // JSON only calls toJSON; other executable own values/symbols fail the walk.
    return Object.getPrototypeOf(Object.prototype) === null &&
      Object.getPrototypeOf(Array.prototype) === Object.prototype &&
      !Object.getOwnPropertyDescriptor(Object.prototype, 'toJSON') &&
      !Object.getOwnPropertyDescriptor(Array.prototype, 'toJSON') &&
      isPlainMessage(message, new Map()) && isHostToWebviewMessage(message) && message.delivery !== undefined;
  } catch {
    return false;
  }
}

/** Keep serialization from invoking code or changing values after the guard passed. */
function isPlainMessage(value: unknown, checked: Map<object, boolean>): boolean {
  if (value === null || value === undefined || typeof value === 'string' || typeof value === 'boolean') return true;
  if (typeof value === 'number') return Number.isFinite(value);
  if (typeof value !== 'object') return false;
  const array = Array.isArray(value);
  if (isImmutableJson(value)) return true;
  const previous = checked.get(value);
  if (previous !== undefined) return previous;
  const prototype: unknown = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== Array.prototype && prototype !== null) return false;
  if (Object.getOwnPropertySymbols(value).length !== 0) return false;
  const keys = Object.getOwnPropertyNames(value);
  if (array && keys.length !== value.length + 1) return false;
  // A node is false while on the current path, true only after all children
  // pass. Shared subtrees are checked once; back edges still reject cycles.
  checked.set(value, false);
  if (array) {
    // Counting all names plus checking every numeric slot rejects both holes
    // and extra properties, without parsing or round-tripping index strings.
    for (let index = 0; index < value.length; index++) {
      const descriptor = Object.getOwnPropertyDescriptor(value, index);
      if (descriptor === undefined || !descriptor.enumerable || !('value' in descriptor) ||
          descriptor.value === undefined || !isPlainMessage(descriptor.value, checked)) return false;
    }
  } else {
    for (const key of keys) {
      const descriptor = Object.getOwnPropertyDescriptor(value, key)!;
      if (!descriptor.enumerable || !('value' in descriptor) || key === 'toJSON' || !isPlainMessage(descriptor.value, checked)) return false;
    }
  }
  checked.set(value, true);
  return true;
}

