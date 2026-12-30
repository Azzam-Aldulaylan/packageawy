export const FOLDER = { id: 'file:///work/app', name: 'app', path: '/work/app' };

/** Records what the platform sends and answers requests from `handlers`. */
export function fakeClient(handlers = {}) {
  const requests = [];
  const notifications = [];
  const listeners = new Map();
  return {
    requests,
    notifications,
    sendRequest(method, params, token) {
      requests.push({ method, params, token });
      const handler = handlers[method];
      if (handler === undefined) return Promise.resolve(method === 'files/watch' ? { ready: true, version: 1 } : null);
      return Promise.resolve().then(() => handler(params, token));
    },
    sendNotification(method, params) {
      notifications.push({ method, params });
    },
    onNotification(method, handler) {
      listeners.set(method, handler);
    },
    /** A notification from the client. */
    emit(method, params) {
      listeners.get(method)?.(params);
    },
  };
}

export function init(overrides = {}) {
  return {
    workspaceFolders: [FOLDER],
    isWorkspaceTrusted: true,
    settings: { 'upgrade.ignoreScripts': false, 'cacheTtlMinutes': 5, 'nulled': null },
    workspaceState: { cached: { a: 1 } },
    globalState: {},
    ...overrides,
  };
}

export const tick = () => new Promise((resolve) => setImmediate(resolve));
