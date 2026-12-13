import type { RequestTrace } from '../../src/host/requestTrace.js';
/**
 * The host bridge VS Code injects into the webview's global scope.
 *
 * `acquireVsCodeApi` may only be called once per webview load: calling it
 * twice throws, so it is called here and the result shared as a module
 * singleton.
 *
 * The protocol import is `import type`, which esbuild erases entirely. Nothing
 * from the extension host reaches this bundle through it.
 */

import { createPendingRequests } from './pendingRequests.js';
import type { PendingRead } from './pendingRequests.js';
import { createRequestIdentity } from './requestIdentity.js';
import { isOperationRequest, REQUEST_FAMILIES } from '../../src/host/webviewProtocol.js';
import type { WebviewToHostMessage } from '../../src/host/webviewProtocol.js';

export interface VsCodeApi {
  postMessage(message: WebviewToHostMessage): void;
  getState(): unknown;
  setState(state: unknown): void;
}

declare global {
  function acquireVsCodeApi(): VsCodeApi;
}

const bridge = acquireVsCodeApi();
const trace = (event: RequestTrace) => {
  try { bridge.postMessage({ type: 'request-trace', trace: event }); } catch { /* Diagnostics own no request work. */ }
};
let started: ((family: string) => void) | undefined;
let unavailable: ((read: PendingRead) => void) | undefined;
export const pendingRequests = createPendingRequests({
  trace,
  monotonic: () => performance.now(), wall: () => Date.now(),
  query: operationId => {
    const request = requestIdentity.next();
    // Queue posting until the helper has recorded the query id.
    queueMicrotask(() => {
      if (!pendingRequests.reconciling(operationId, request.id)) return;
      vscode.postMessage({ type: 'query-operation-status', operationId, operationKind: 'read-only', request });
    });
    return request.id;
  },
  retire: id => requestIdentity.dismiss(id),
  unavailable: read => unavailable?.(read),
});
export const requestIdentity = createRequestIdentity({
  trace,
  prepared: sent => {
    if (isOperationRequest(sent.message) || sent.message.type === 'upgrade' || sent.message.type === 'bulk-upgrade') {
      pendingRequests.retireWhere(read => read.context.family === 'enrichment');
      started?.('enrichment');
    }
    pendingRequests.register({ ...sent.message, request: sent.identity }, sent.projectId);
    started?.(REQUEST_FAMILIES[sent.message.type]);
  },
  dismissed: id => pendingRequests.retire(id),
  projectChanged: () => pendingRequests.retireWhere(read => read.context.family !== 'dashboard'),
});
export function watchReadRequests(handler: (read: PendingRead) => void, onStarted: (family: string) => void): () => void {
  unavailable = handler;
  started = onStarted;
  pendingRequests.visibility('document', document.visibilityState !== 'hidden');
  const visibility = () => pendingRequests.visibility('document', document.visibilityState !== 'hidden');
  document.addEventListener('visibilitychange', visibility);
  let active = true;
  const tick = () => {
    if (!active) return;
    pendingRequests.tick();
    if (active) timer = window.setTimeout(tick, 1_000);
  };
  let timer = window.setTimeout(tick, 1_000);
  return () => {
    active = false;
    window.clearTimeout(timer);
    document.removeEventListener('visibilitychange', visibility);
    unavailable = undefined;
    started = undefined;
    pendingRequests.clear();
  };
}
export const vscode: VsCodeApi = {
  postMessage: message => {
    const prepared = requestIdentity.prepare(message);
    trace({ id: prepared.request.id, stage: 'webview-send', reason: 'send' });
    bridge.postMessage(prepared);
  },
  getState: () => bridge.getState(),
  setState: state => bridge.setState(state),
};
