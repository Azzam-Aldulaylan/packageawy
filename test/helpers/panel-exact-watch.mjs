import { planExactFileWatches } from '../../out/host/exactFileWatchPlan.js';
import path from 'node:path';
import { exactFileWatchMatcher } from '../../out/host/platform/exactFileWatchMatcher.js';

/** Ready fake host registrations, with the same A matcher and B updates as production. */
export function panelExactWatch(watches) {
  return (request, callback) => {
    let matches = exactFileWatchMatcher(request);
    const watcher = { request, base: request.parent, baseDir: request.parent,
      glob: request.files.map(file => path.basename(file)).join(','), disposed: false, active: true,
      listener(value) {
        const event = typeof value === 'string' ? { kind: 'change', path: value } : value;
        if (!watcher.disposed && matches(event)) callback(event);
      },
      ready: Promise.resolve({ ready: true, stage: 'subscriptions-installed' }),
      async updateExact(next) {
        watcher.request = next;
        watcher.glob = next.files.map(file => path.basename(file)).join(',');
        matches = exactFileWatchMatcher(next);
        return { ready: true, stage: 'subscriptions-installed' };
      },
      dispose() { watcher.disposed = true; watcher.active = false; },
    };
    watches.push(watcher);
    return watcher;
  };
}

/** Exercise every recorded input, including filesystem-root probes. */
export async function fixtureWatchPlan(inputs, scope) {
  return planExactFileWatches(inputs, scope);
}
