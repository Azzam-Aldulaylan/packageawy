import assert from 'node:assert/strict';
import path from 'node:path';
import { ExactFileWatchSwap } from '../../out/host/exactFileWatchSwap.js';
import { exactFileWatchMatcher } from '../../out/host/platform/exactFileWatchMatcher.js';
import { observeProjectInput } from '../../out/host/projectInputDependencies.js';
import { fake } from './exact-watch-fixtures.mjs';

export function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

export function fakeClock() {
  let now = 0, next = 0;
  const timers = new Map();
  return {
    setTimeout(callback, delay) { const id = ++next; timers.set(id, { at: now + delay, callback }); return id; },
    clearTimeout(id) { timers.delete(id); },
    advance(ms) {
      now += ms;
      for (const [id, timer] of [...timers]) {
        if (timer.at > now) continue;
        timers.delete(id);
        timer.callback();
      }
    },
    get size() { return timers.size; },
  };
}

// Bounded microtask draining only. No timers, filesystem operations or scheduler races.
export async function until(check) {
  for (let i = 0; i < 2_000; i++) {
    if (check()) return;
    await Promise.resolve();
  }
  assert.fail('Expected deterministic microtask progress');
}

export const ready = { ready: true, stage: 'subscriptions-installed' };
export const scope = { folderPath: '/work', homeDir: '/home', casePolicy: () => 'sensitive' };
export const change = (file = '/work/a') => ({ kind: 'change', path: file });

export async function readInputs(values) {
  for (const value of values) {
    const [file, content = 'same', status = 'read'] = typeof value === 'string' ? [value] : value;
    try {
      await observeProjectInput(file, 'registry', status === 'read' ? 'read' : 'probe', async () => {
        if (status === 'absent' || status === 'unreadable') {
          throw Object.assign(Error(status), { code: status === 'absent' ? 'ENOENT' : 'EACCES' });
        }
        return status === 'read' ? content : {};
      });
    } catch { /* Discovery can return refusal data while preserving failed probes. */ }
  }
}

export function planFor(files, { complete = true, extraIdentities = [], structural = [] } = {}) {
  const parents = new Map();
  const request = file => {
    const parent = path.posix.dirname(file);
    if (!parents.has(parent)) parents.set(parent, { parent, pattern: '*', recursive: false,
      caseSensitivity: 'sensitive', files: [], structuralPaths: [] });
    return parents.get(parent);
  };
  for (const file of files) { request(file).files.push(file); request(file).structuralPaths.push(file); }
  for (const file of structural) request(file).structuralPaths.push(file);
  return { requests: [...parents.values()], identities: [...files, ...extraIdentities].map(file => ({ path: file, kind: 'lexical' })),
    complete, incomplete: complete ? [] : [{ path: '/', reason: 'root' }] };
}

export function fixture(options = {}) {
  const clock = fakeClock();
  const registrations = [], publications = [], refreshes = [], states = [], order = [];
  let reads = 0, plans = 0;
  const f = {
    clock, registrations, publications, refreshes, states, order,
    values: ['/work/a'], autoReady: true, lateFactory: false,
    get reads() { return reads; }, get plans() { return plans; },
    get live() { return registrations.filter(registration => registration.disposals === 0); },
    async discover() {
      const number = ++reads;
      await f.onRead?.(number);
      await readInputs(f.values);
      return { number };
    },
    emit(event, raw = false) {
      for (const registration of [...registrations]) {
        if (!registration.disposals && (raw || registration.matches(event))) registration.listener(event);
      }
    },
    start(overrides = {}) {
      return f.swapper.swap({ selection: 'project', context: 'startup', scope,
        discover: () => f.discover(), publish(snapshot, observation) {
          order.push('publish'); publications.push({ snapshot, observation }); f.onPublish?.();
        }, ...overrides });
    },
    async commit(overrides = {}) {
      const result = await f.start(overrides).result;
      assert.equal(result.status, 'complete');
      return result;
    },
  };
  f.swapper = new ExactFileWatchSwap({
    clock,
    // Synthetic plans and matchers in this fixture use POSIX paths on every host.
    fileSystem: fake(path.posix, {}),
    watch(request, listener) {
      const completion = deferred(), factory = deferred();
      const registration = { request, listener, completion, factory, disposals: 0,
        matches: exactFileWatchMatcher(request, path.posix) };
      const watcher = { ready: completion.promise,
        async updateExact(next) {
          registration.request = next;
          registration.matches = exactFileWatchMatcher(next, path.posix);
          return await f.onUpdate?.(registration) ?? ready;
        },
        dispose() { registration.disposals++; order.push(`dispose:${request.parent}`); } };
      registration.watcher = watcher;
      registrations.push(registration);
      f.onRegister?.(registration);
      if (f.autoReady) completion.resolve(ready);
      return f.lateFactory ? factory.promise : watcher;
    },
    async plan(inputs) {
      const number = ++plans;
      await f.onPlan?.(number, inputs);
      return f.makePlan?.(inputs, number) ?? planFor(inputs.map(input => input.path));
    },
    requestRefresh(request) { refreshes.push(request); f.onRefresh?.(request); },
    onState(state, round) { states.push({ state, round }); f.onState?.(state, round); },
    ...options,
  });
  return f;
}
