/**
 * VS Code task exits are never lost: an exit that lands before executeTask
 * resolves, or before the caller subscribes, is still reported once, only to
 * the run it belongs to, and platform disposal settles undelivered results as unknown exactly once.
 */

import assert from 'node:assert/strict';
import Module, { createRequire } from 'node:module';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { makeProject, makeCoordinator, review } from './helpers/removal-project.mjs';
import { ProjectMutationLocks, canonicalProjectRoot } from '../out/host/projectMutationLock.js';
import { resolvedTarget } from './helpers/mutation-target.mjs';

/** The fake for the current test. The vscode module below delegates to it. */
let current;

function fakeTasks() {
  const native = new Set();
  const processStarts = new Set();
  const taskStarts = new Set();
  const taskEnds = new Set();
  const opens = new Set();
  const closes = new Set();
  const fake = {
    native, processStarts, taskStarts, taskEnds, opens, closes, terminals: [],
    starts: [],
    start(execution, processId) {
      fake.taskStart(execution);
      fake.processStart(execution, processId);
    },
    processStart(execution, processId) {
      for (const handler of [...processStarts]) handler({ execution, processId });
    },
    taskStart(execution) {
      execution.task ??= { execution: new vscode.ProcessExecution(REQUEST.executable, REQUEST.args, { cwd: REQUEST.cwd }) };
      for (const handler of [...taskStarts]) handler({ execution });
    },
    taskEnd(execution) {
      for (const handler of [...taskEnds]) handler({ execution });
    },
    open(terminal) {
      fake.terminals.push(terminal);
      for (const handler of [...opens]) handler(terminal);
    },
    close(terminal) {
      fake.terminals = fake.terminals.filter(value => value !== terminal);
      for (const handler of [...closes]) handler(terminal);
    },
    /** Each executeTask call waits here until the test resolves or rejects it. */
    executeTask(task) {
      return new Promise((resolve, reject) => {
        fake.starts.push({ task, resolve, reject });
      });
    },
    end(execution, exitCode) {
      for (const entry of [...native]) entry.handler({ execution, exitCode });
    },
  };
  return fake;
}

function subscribe(set, handler) {
  set.add(handler);
  return { dispose: () => set.delete(handler) };
}

const vscode = {
  RelativePattern: class {},
  workspace: {},
  ProcessExecution: class {
    constructor(process, args, options) {
      Object.assign(this, { process, args, options });
    }
  },
  ShellExecution: class {},
  CustomExecution: class {},
  Task: class {
    constructor(definition, scope, name, source, execution) {
      Object.assign(this, { definition, scope, name, source, execution });
    }
  },
  TaskScope: { Workspace: 2 },
  TaskRevealKind: { Always: 1 },
  TaskPanelKind: { Dedicated: 2 },
  // A folder that cannot be created keeps the cache in global state, off disk.
  Uri: { joinPath: (...parts) => ({ fsPath: path.join('/dev/null', 'packageawy-test', ...parts.slice(1)) }) },
  window: {
    get terminals() { return current.terminals; },
    get activeTerminal() { return current.activeTerminal; },
    onDidOpenTerminal: handler => subscribe(current.opens, handler),
    onDidCloseTerminal: handler => subscribe(current.closes, handler),
  },
  tasks: {
    onDidStartTask: handler => subscribe(current.taskStarts, handler),
    onDidEndTask: handler => subscribe(current.taskEnds, handler),
    onDidStartTaskProcess: handler => subscribe(current.processStarts, handler),
    onDidEndTaskProcess(handler) {
      const native = current.native;
      const entry = { handler };
      native.add(entry);
      return { dispose: () => native.delete(entry) };
    },
    executeTask: (task) => current.executeTask(task),
  },
};

const load = Module._load;
Module._load = function (request, ...rest) {
  return request === 'vscode' ? vscode : load.call(this, request, ...rest);
};
const require = createRequire(import.meta.url);
const { VsCodePlatform } = require('../out/host/platform/vscode/vsCodePlatform.js');
const { UpgradeAssistantCoordinator } = require('../out/host/upgradeAssistantCoordinator.js');
const { UpgradeExecutionSession } = require('../out/host/upgradeRunner.js');

function memoryStore() {
  const values = new Map();
  return { get: (key) => values.get(key), update: async (key, value) => { values.set(key, value); } };
}

async function setup() {
  current = fakeTasks();
  const platform = await VsCodePlatform.create({ workspaceState: memoryStore(), globalState: memoryStore(), globalStorageUri: {} });
  return { tasks: current, platform };
}

const REQUEST = { executable: path.join(path.parse(process.cwd()).root, 'usr', 'bin', 'npm'), args: ['install'], cwd: path.join(process.cwd(), 'project'), title: 'Packageawy: Upgrade react', scope: 'react' };

function terminal(tasks, pid) {
  const value = { processId: Promise.resolve(pid), disposed: 0, dispose() { this.disposed += 1; tasks.close(this); } };
  tasks.open(value);
  return value;
}

async function launch(tasks, platform, pid) {
  const starting = platform.runProcess(REQUEST);
  const execution = {};
  if (pid !== undefined) tasks.start(execution, pid);
  tasks.starts.at(-1).resolve(execution);
  return { execution, running: await starting };
}

test('successful settlement closes only the pid-matched terminal and keeps native task presentation', async t => {
  const { tasks, platform } = await setup();
  t.after(() => platform.dispose());
  const { execution, running } = await launch(tasks, platform, 101);
  const own = terminal(tasks, 101);
  const unrelated = terminal(tasks, 999);
  tasks.activeTerminal = unrelated;
  assert.ok(tasks.starts[0].task.execution instanceof vscode.ProcessExecution);
  assert.deepEqual(tasks.starts[0].task.presentationOptions, { reveal: 1, panel: 2, clear: true });
  assert.equal(tasks.starts[0].task.execution.options.cwd, REQUEST.cwd);
  tasks.end(execution, 0);
  await settle();
  assert.equal(own.disposed, 0, 'exit zero alone does not authorize closing');
  running.closeAfterSuccess();
  await settle();
  assert.equal(own.disposed, 1);
  assert.equal(unrelated.disposed, 0);
  running.closeAfterSuccess();
  await settle();
  assert.equal(own.disposed, 1);
  assert.equal(tasks.taskStarts.size + tasks.taskEnds.size + tasks.processStarts.size + tasks.opens.size + tasks.closes.size, 0);
});

for (const code of [1, -1, undefined]) test(`failure or cancellation with exit ${code} keeps the terminal open`, async t => {
  const { tasks, platform } = await setup();
  t.after(() => platform.dispose());
  const { execution, running } = await launch(tasks, platform, 101);
  const own = terminal(tasks, 101);
  tasks.end(execution, code);
  running.closeAfterSuccess();
  await settle();
  assert.equal(own.disposed, 0);
});

test('two concurrent runs close their own successful terminal independently', async t => {
  const { tasks, platform } = await setup();
  t.after(() => platform.dispose());
  const first = await launch(tasks, platform, 101);
  const own = terminal(tasks, 101);
  const second = await launch(tasks, platform, 102);
  const other = terminal(tasks, 102);
  tasks.end(second.execution, 1);
  second.running.closeAfterSuccess();
  tasks.end(first.execution, 0);
  first.running.closeAfterSuccess();
  await settle();
  assert.equal(own.disposed, 1);
  assert.equal(other.disposed, 0, 'the failed concurrent run stays open');
});

test('two successful concurrent runs each close their own terminal', async t => {
  const { tasks, platform } = await setup();
  t.after(() => platform.dispose());
  const first = await launch(tasks, platform, 101);
  const second = await launch(tasks, platform, 102);
  const own = terminal(tasks, 101);
  const other = terminal(tasks, 102);
  tasks.end(first.execution, 0);
  tasks.end(second.execution, 0);
  first.running.closeAfterSuccess();
  second.running.closeAfterSuccess();
  await settle();
  assert.equal(own.disposed, 1);
  assert.equal(other.disposed, 1);
});

for (const resolveOrder of [[0, 1], [1, 0]]) test(`interleaved task launches resolve ${resolveOrder} and keep independent console ownership`, async t => {
  const { tasks, platform } = await setup();
  t.after(() => platform.dispose());
  const starting = [platform.runProcess(REQUEST), platform.runProcess(REQUEST)];
  const executions = [{}, {}];
  const consoles = [terminal(tasks, 101), terminal(tasks, 102)];
  tasks.start(executions[0], 101);
  tasks.start(executions[1], 102);
  // The first run can even exit while both executeTask promises are pending.
  tasks.end(executions[0], 0);
  const running = [];
  for (const index of resolveOrder) {
    tasks.starts[index].resolve(executions[index]);
    running[index] = await starting[index];
  }
  tasks.end(executions[1], 0);
  running.forEach(run => run.closeAfterSuccess());
  await settle();
  assert.deepEqual(consoles.map(value => value.disposed), [1, 1]);
});

for (const duringLookup of [false, true]) test(`unrelated task starts during ${duringLookup ? 'pid lookup' : 'journal settlement'} and leaves successful cleanup enabled`, async t => {
  const { tasks, platform } = await setup();
  t.after(() => platform.dispose());
  const { execution, running } = await launch(tasks, platform, 101);
  let resolvePid;
  const own = terminal(tasks, duringLookup ? new Promise(resolve => { resolvePid = resolve; }) : 101);
  tasks.end(execution, 0);
  if (duringLookup) running.closeAfterSuccess();
  const unrelated = terminal(tasks, 202);
  tasks.start({}, 202);
  tasks.activeTerminal = unrelated;
  if (duringLookup) resolvePid(101);
  else running.closeAfterSuccess();
  await settle();
  assert.equal(own.disposed, 1);
  assert.equal(unrelated.disposed, 0);
});

for (const NativeExecution of [vscode.ProcessExecution, vscode.ShellExecution]) {
  for (const duringLookup of [false, true]) test(`separated ${NativeExecution.name} start during ${duringLookup ? 'pid lookup' : 'settlement'} defers cleanup until its unrelated pid arrives`, async t => {
    const { tasks, platform } = await setup();
    t.after(() => platform.dispose());
    const { execution, running } = await launch(tasks, platform, 101);
    let resolvePid;
    const own = terminal(tasks, duringLookup ? new Promise(resolve => { resolvePid = resolve; }) : 101);
    const otherExecution = { task: { execution: new NativeExecution() } };
    const unrelated = terminal(tasks, 202);
    tasks.activeTerminal = unrelated;
    tasks.end(execution, 0);
    if (duringLookup) running.closeAfterSuccess();
    tasks.taskStart(otherExecution);
    if (duringLookup) resolvePid(101);
    else running.closeAfterSuccess();
    await settle();
    assert.equal(own.disposed, 0, 'cleanup waits while terminal reuse is unresolved');
    assert.equal(tasks.processStarts.size, 1, 'the tracker still observes the delayed pid');
    tasks.processStart(otherExecution, 202);
    await settle();
    assert.equal(own.disposed, 1, 'cleanup resumes after the unrelated pid establishes ownership');
    assert.equal(unrelated.disposed, 0);
    assert.equal(tasks.taskStarts.size + tasks.taskEnds.size + tasks.processStarts.size + tasks.opens.size + tasks.closes.size, 0);
  });
}

for (const duringLookup of [false, true]) test(`unrelated CustomExecution during ${duringLookup ? 'pid lookup' : 'settlement'} never blocks successful cleanup`, async t => {
  const { tasks, platform } = await setup();
  t.after(() => platform.dispose());
  const { execution, running } = await launch(tasks, platform, 101);
  let resolvePid;
  const own = terminal(tasks, duringLookup ? new Promise(resolve => { resolvePid = resolve; }) : 101);
  const unrelated = terminal(tasks, 202);
  tasks.end(execution, 0);
  if (duringLookup) running.closeAfterSuccess();
  tasks.taskStart({ task: { execution: new vscode.CustomExecution() } });
  if (duringLookup) resolvePid(101);
  else running.closeAfterSuccess();
  // CustomExecution has no process-start event, and may remain active indefinitely.
  await settle();
  assert.equal(own.disposed, 1);
  assert.equal(unrelated.disposed, 0);
  assert.equal(tasks.taskStarts.size + tasks.taskEnds.size + tasks.processStarts.size + tasks.opens.size + tasks.closes.size, 0);
});

for (const outcome of ['unrelated task ends', 'terminal reused', 'platform disposed', 'ownership released']) {
  test(`deferred successful cleanup handles ${outcome}`, async t => {
    const { tasks, platform } = await setup();
    t.after(() => platform.dispose());
    const { execution, running } = await launch(tasks, platform, 101);
    const own = terminal(tasks, 101);
    const otherExecution = {};
    tasks.taskStart(otherExecution);
    tasks.end(execution, 0);
    running.closeAfterSuccess();
    await settle();
    assert.equal(own.disposed, 0);
    assert.equal(tasks.processStarts.size, 1);
    if (outcome === 'unrelated task ends') tasks.taskEnd(otherExecution);
    if (outcome === 'terminal reused') tasks.processStart(otherExecution, 101);
    if (outcome === 'platform disposed') platform.dispose();
    if (outcome === 'ownership released') running.release();
    await settle();
    assert.equal(own.disposed, outcome === 'unrelated task ends' ? 1 : 0);
    tasks.processStart(otherExecution, 202);
    await settle();
    assert.equal(own.disposed, outcome === 'unrelated task ends' ? 1 : 0, 'late events cannot close a released terminal');
    assert.equal(tasks.taskStarts.size + tasks.taskEnds.size + tasks.processStarts.size + tasks.opens.size + tasks.closes.size, 0);
  });
}

test('cleanup waits for every pending native start and ignores unrelated task-end events', async t => {
  const { tasks, platform } = await setup();
  t.after(() => platform.dispose());
  const { execution, running } = await launch(tasks, platform, 101);
  const own = terminal(tasks, 101);
  const pending = [{}, {}];
  pending.forEach(other => tasks.taskStart(other));
  tasks.end(execution, 0);
  running.closeAfterSuccess();
  await settle();
  tasks.taskEnd(execution);
  tasks.taskEnd({});
  tasks.processStart(pending[0], 202);
  await settle();
  assert.equal(own.disposed, 0);
  tasks.taskEnd(pending[1]);
  await settle();
  assert.equal(own.disposed, 1);
});

test('a shared pid during interleaved startup is still ambiguous', async t => {
  const { tasks, platform } = await setup();
  t.after(() => platform.dispose());
  const starting = platform.runProcess(REQUEST);
  const execution = {};
  const own = terminal(tasks, 101);
  tasks.start({}, 101);
  tasks.starts[0].resolve(execution);
  const running = await starting;
  tasks.start(execution, 101);
  tasks.end(execution, 0);
  running.closeAfterSuccess();
  await settle();
  assert.equal(own.disposed, 0);
});

for (const scenario of ['missing start pid', 'missing terminal pid', 'ambiguous pid', 'reused before launch', 'reused after exit', 'reuse before next pid', 'closed', 'pid changed']) {
  test(`${scenario} leaves the terminal open`, async t => {
    const { tasks, platform } = await setup();
    t.after(() => platform.dispose());
    const reused = scenario === 'reused before launch' ? terminal(tasks, 101) : undefined;
    const { execution, running } = await launch(tasks, platform, scenario === 'missing start pid' ? undefined : 101);
    const own = reused ?? terminal(tasks, scenario === 'missing terminal pid' ? undefined : 101);
    const duplicate = scenario === 'ambiguous pid' ? terminal(tasks, 101) : undefined;
    await settle();
    tasks.end(execution, 0);
    if (scenario === 'reused after exit') tasks.start({}, 101);
    if (scenario === 'reuse before next pid') tasks.taskStart({});
    if (scenario === 'closed') tasks.close(own);
    if (scenario === 'pid changed') own.processId = Promise.resolve(202);
    running.closeAfterSuccess();
    await settle();
    assert.equal(own.disposed, 0);
    assert.equal(duplicate?.disposed ?? 0, 0);
  });
}

test('start and exit before executeTask resolves still establish identity by pid', async t => {
  const { tasks, platform } = await setup();
  t.after(() => platform.dispose());
  const starting = platform.runProcess(REQUEST);
  const execution = {};
  const own = terminal(tasks, 101);
  tasks.start(execution, 101);
  tasks.end(execution, 0);
  tasks.starts[0].resolve(execution);
  const running = await starting;
  running.closeAfterSuccess();
  await settle();
  assert.equal(own.disposed, 1);
});

test('restart without fresh identity leaves the old terminal open', async t => {
  const { tasks, platform } = await setup();
  const { execution, running } = await launch(tasks, platform, 101);
  let resolvePid;
  const own = terminal(tasks, new Promise(resolve => { resolvePid = resolve; }));
  tasks.end(execution, 0);
  running.closeAfterSuccess();
  platform.dispose();
  const restarted = await VsCodePlatform.create({ workspaceState: memoryStore(), globalState: memoryStore(), globalStorageUri: {} });
  t.after(() => restarted.dispose());
  tasks.end(execution, 0);
  resolvePid(101);
  await settle();
  running.closeAfterSuccess();
  assert.equal(own.disposed, 0);
  assert.equal(tasks.taskStarts.size + tasks.taskEnds.size + tasks.processStarts.size + tasks.opens.size + tasks.closes.size, 0);
});

test('Windows executable and cwd paths pass through unchanged while matching by pid', async t => {
  const { tasks, platform } = await setup();
  t.after(() => platform.dispose());
  const request = { ...REQUEST, executable: path.win32.join('C:\\', 'Program Files', 'nodejs', 'node.exe'), cwd: path.win32.join('C:\\', 'work', 'my project') };
  const starting = platform.runProcess(request);
  const execution = {};
  tasks.start(execution, 101);
  const own = terminal(tasks, 101);
  tasks.starts[0].resolve(execution);
  const running = await starting;
  assert.equal(tasks.starts[0].task.execution.process, request.executable);
  assert.equal(tasks.starts[0].task.execution.options.cwd, request.cwd);
  tasks.end(execution, 0);
  const otherExecution = {};
  tasks.taskStart(otherExecution);
  running.closeAfterSuccess();
  await settle();
  assert.equal(own.disposed, 0);
  tasks.processStart(otherExecution, 202);
  await settle();
  assert.equal(own.disposed, 1);
});

test('cancellation keeps the matched terminal even when the process exits zero', async t => {
  const cwd = await mkdtemp(path.join(tmpdir(), 'packageawy-cancelled-terminal-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const { tasks, platform } = await setup();
  t.after(() => platform.dispose());
  const abort = new AbortController();
  let own;
  tasks.executeTask = async () => {
    const execution = {};
    tasks.start(execution, 101);
    own = terminal(tasks, 101);
    abort.abort();
    tasks.end(execution, 0);
    return execution;
  };
  const session = new UpgradeExecutionSession({ isWorkspaceTrusted: () => true, runProcess: request => platform.runProcess(request) },
    () => ({ executable: process.execPath, prefixArgs: [], version: '22.0.0' }));
  t.after(() => session.dispose());
  await session.run({ cwd, packageName: 'pkg', currentVersion: '1.0.0', target: '2.0.0', classification: 'prod', packageManager: 'npm', ignoreScripts: true, signal: abort.signal });
  await settle();
  assert.equal(own.disposed, 0);
});

test('reuse while pid lookup is pending prevents a delayed close', async t => {
  const { tasks, platform } = await setup();
  t.after(() => platform.dispose());
  const { execution, running } = await launch(tasks, platform, 101);
  let resolvePid;
  const own = terminal(tasks, new Promise(resolve => { resolvePid = resolve; }));
  tasks.end(execution, 0);
  running.closeAfterSuccess();
  tasks.start({}, 101);
  resolvePid(101);
  await settle();
  assert.equal(own.disposed, 0);
});

/** Lets microtasks and zero-delay timers run. */
async function settle() {
  for (let round = 0; round < 5; round += 1) await new Promise((resolve) => setTimeout(resolve, 0));
}

function record(running) {
  const calls = [];
  const subscription = running.onDidExit((exitCode) => calls.push(exitCode));
  return { calls, subscription };
}

/** Counts zero-delay timers that are scheduled and neither fired nor cleared. */
function trackTimers(t) {
  const pending = new Set();
  const { setTimeout: originalSet, clearTimeout: originalClear } = globalThis;
  globalThis.setTimeout = (callback, delay, ...args) => {
    const handle = originalSet(() => {
      pending.delete(handle);
      callback(...args);
    }, delay);
    pending.add(handle);
    return handle;
  };
  globalThis.clearTimeout = (handle) => {
    pending.delete(handle);
    originalClear(handle);
  };
  t.after(() => {
    globalThis.setTimeout = originalSet;
    globalThis.clearTimeout = originalClear;
  });
  return pending;
}

test('an exit before executeTask resolves is reported to a later subscriber, never synchronously', async () => {
  const { tasks, platform } = await setup();
  const starting = platform.runProcess(REQUEST);
  const execution = {};
  tasks.end(execution, 0);
  tasks.starts[0].resolve(execution);
  const running = await starting;
  const { calls } = record(running);
  assert.deepEqual(calls, [], 'not called during subscription');
  await settle();
  assert.deepEqual(calls, [0]);
  assert.equal(tasks.native.size, 0, 'the native listener was removed');
});

test('an exit between startup and subscription is reported', async () => {
  const { tasks, platform } = await setup();
  const starting = platform.runProcess(REQUEST);
  const execution = {};
  tasks.starts[0].resolve(execution);
  const running = await starting;
  tasks.end(execution, 0);
  await settle();
  const { calls } = record(running);
  await settle();
  assert.deepEqual(calls, [0]);
  assert.equal(tasks.native.size, 0);
});

test('an exit after subscription is reported once', async () => {
  const { tasks, platform } = await setup();
  const starting = platform.runProcess(REQUEST);
  const execution = {};
  tasks.starts[0].resolve(execution);
  const { calls } = record(await starting);
  tasks.end(execution, 0);
  assert.deepEqual(calls, [0]);
  assert.equal(tasks.native.size, 0);
});

test('another task ending while startup is pending is ignored', async () => {
  const { tasks, platform } = await setup();
  const starting = platform.runProcess(REQUEST);
  const execution = {};
  tasks.end({}, 1);
  tasks.end(execution, 0);
  tasks.end({}, 2);
  tasks.starts[0].resolve(execution);
  const { calls } = record(await starting);
  await settle();
  tasks.end({}, 3);
  assert.deepEqual(calls, [0], 'only this task exit was taken as ours');
});

test('two runs with identical definitions each get only their own exit', async () => {
  const { tasks, platform } = await setup();
  const firstStarting = platform.runProcess(REQUEST);
  const secondStarting = platform.runProcess(REQUEST);
  const firstExecution = {};
  const secondExecution = {};
  tasks.end(secondExecution, 7);
  tasks.end(firstExecution, 3);
  tasks.starts[0].resolve(firstExecution);
  tasks.starts[1].resolve(secondExecution);
  const first = record(await firstStarting);
  const second = record(await secondStarting);
  await settle();
  assert.deepEqual(first.calls, [3]);
  assert.deepEqual(second.calls, [7]);
  assert.equal(tasks.native.size, 0);
});

test('duplicate end events notify once, and the first one wins', async () => {
  const { tasks, platform } = await setup();
  const starting = platform.runProcess(REQUEST);
  const execution = {};
  tasks.end(execution, 1);
  tasks.end(execution, 0);
  tasks.starts[0].resolve(execution);
  const { calls } = record(await starting);
  await settle();
  tasks.end(execution, 0);
  await settle();
  assert.deepEqual(calls, [1]);

  const laterStarting = platform.runProcess(REQUEST);
  const later = {};
  current.starts[1].resolve(later);
  const live = record(await laterStarting);
  tasks.end(later, 0);
  tasks.end(later, 2);
  assert.deepEqual(live.calls, [0]);
});

test('an exit without a code and a non-zero code are both reported as they are', async () => {
  const { tasks, platform } = await setup();
  const firstStarting = platform.runProcess(REQUEST);
  const withoutCode = {};
  tasks.end(withoutCode, undefined);
  tasks.starts[0].resolve(withoutCode);
  const first = record(await firstStarting);
  await settle();
  assert.deepEqual(first.calls, [undefined]);

  const secondStarting = platform.runProcess(REQUEST);
  const failed = {};
  tasks.starts[1].resolve(failed);
  const second = record(await secondStarting);
  tasks.end(failed, 1);
  assert.deepEqual(second.calls, [1]);
});

test('several subscribers, before and after the exit, are each told once', async () => {
  const { tasks, platform } = await setup();
  const starting = platform.runProcess(REQUEST);
  const execution = {};
  tasks.starts[0].resolve(execution);
  const running = await starting;
  const calls = [];
  const listener = (exitCode) => calls.push(['shared', exitCode]);
  running.onDidExit(listener);
  running.onDidExit(listener);
  running.onDidExit((exitCode) => calls.push(['other', exitCode]));
  tasks.end(execution, 0);
  running.onDidExit((exitCode) => calls.push(['late', exitCode]));
  await settle();
  assert.deepEqual(calls, [['shared', 0], ['shared', 0], ['other', 0], ['late', 0]]);
});

test('a subscriber disposed before its exit or replay is not called', async (t) => {
  const timers = trackTimers(t);
  const { tasks, platform } = await setup();
  const starting = platform.runProcess(REQUEST);
  const execution = {};
  tasks.starts[0].resolve(execution);
  const running = await starting;
  const live = record(running);
  live.subscription.dispose();
  tasks.end(execution, 0);
  const late = record(running);
  const kept = record(running);
  late.subscription.dispose();
  assert.equal(timers.size, 1, 'only the kept replay is still scheduled');
  await settle();
  assert.deepEqual(live.calls, []);
  assert.deepEqual(late.calls, []);
  assert.deepEqual(kept.calls, [0]);
});

test('a startup that throws or rejects removes the listener and passes the error on', async () => {
  const { tasks, platform } = await setup();
  const listening = [];
  tasks.executeTask = () => {
    listening.push(tasks.native.size);
    throw new Error('no task support');
  };
  await assert.rejects(platform.runProcess(REQUEST), /no task support/);
  assert.equal(tasks.native.size, 0);

  tasks.executeTask = async () => {
    listening.push(tasks.native.size);
    throw new Error('task refused');
  };
  await assert.rejects(platform.runProcess(REQUEST), /task refused/);
  assert.equal(tasks.native.size, 0);
  assert.deepEqual(listening, [1, 1], 'exits were observed while each start was pending');
});

test('disposing the platform during startup reports an unknown result after startup resolves', async (t) => {
  const timers = trackTimers(t);
  const { tasks, platform } = await setup();
  const starting = platform.runProcess(REQUEST);
  const execution = {};
  tasks.end(execution, 0);
  platform.dispose();
  assert.equal(tasks.native.size, 0, 'the native listener was removed at disposal');
  tasks.starts[0].resolve(execution);
  const { calls } = record(await starting);
  tasks.end(execution, 0);
  await settle();
  assert.deepEqual(calls, [undefined]);
  assert.equal(tasks.native.size, 0);
  assert.equal(timers.size, 0);
});

test('disposing the platform after startup reports a lost result to attached listeners', async (t) => {
  const timers = trackTimers(t);
  const { tasks, platform } = await setup();
  const starting = platform.runProcess(REQUEST);
  const execution = {};
  tasks.starts[0].resolve(execution);
  const running = await starting;
  const { calls } = record(running);
  platform.dispose();
  assert.equal(tasks.native.size, 0);
  tasks.end(execution, 0);
  const late = record(running);
  await settle();
  assert.deepEqual(calls, [undefined]);
  assert.deepEqual(late.calls, [undefined]);
  assert.equal(timers.size, 0);
});

test('disposing the platform settles a queued replay as unknown', async (t) => {
  const timers = trackTimers(t);
  const { tasks, platform } = await setup();
  const starting = platform.runProcess(REQUEST);
  const execution = {};
  tasks.starts[0].resolve(execution);
  const running = await starting;
  tasks.end(execution, 0);
  const { calls } = record(running);
  assert.equal(timers.size, 1, 'a replay is scheduled');
  platform.dispose();
  assert.equal(timers.size, 0, 'the replay was cancelled');
  await settle();
  assert.deepEqual(calls, [undefined]);
  assert.equal(tasks.native.size, 0);
});

test('a subscriber that disposes the platform settles the remaining ones as unknown', async () => {
  const { tasks, platform } = await setup();
  const starting = platform.runProcess(REQUEST);
  const execution = {};
  tasks.starts[0].resolve(execution);
  const running = await starting;
  const calls = [];
  running.onDidExit((exitCode) => {
    calls.push(['first', exitCode]);
    platform.dispose();
  });
  running.onDidExit((exitCode) => calls.push(['second', exitCode]));
  tasks.end(execution, 0);
  await settle();
  assert.deepEqual(calls, [['first', 0], ['second', undefined]]);
});

test('a fresh subscription after disposal reports loss of observation', async (t) => {
  const timers = trackTimers(t);
  const { tasks, platform } = await setup();
  const starting = platform.runProcess(REQUEST);
  const execution = {};
  tasks.starts[0].resolve(execution);
  const running = await starting;
  tasks.end(execution, 0);
  const first = record(running);
  const second = record(running);
  first.subscription.dispose();
  second.subscription.dispose();
  assert.equal(timers.size, 0);
  platform.dispose();
  const after = record(running);
  await settle();
  assert.deepEqual([first.calls, second.calls, after.calls], [[], [], [undefined]]);
  assert.equal(timers.size, 0, 'nothing is scheduled');
  assert.equal(tasks.native.size, 0, 'nothing is observed');
});

const MANIFEST = `${JSON.stringify({ name: 'fixture', dependencies: { 'left-pad': '^1.3.0', react: '^18.0.0' } }, null, 2)}\n`;

function lockfile(includeReact) {
  const dependencies = includeReact ? { 'left-pad': '^1.3.0', react: '^18.0.0' } : { 'left-pad': '^1.3.0' };
  return `${JSON.stringify({
    name: 'fixture',
    lockfileVersion: 3,
    requires: true,
    packages: {
      '': { name: 'fixture', dependencies },
      'node_modules/left-pad': { version: '1.3.0' },
      ...(includeReact ? { 'node_modules/react': { version: '18.2.0' } } : {}),
    },
  }, null, 2)}\n`;
}

test('an install that exits before VS Code says it started still settles the change and frees the project', async (t) => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'packageawy-early-exit-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const manifestPath = path.join(root, 'package.json');
  const lockfilePath = path.join(root, 'package-lock.json');
  await writeFile(manifestPath, MANIFEST);
  await writeFile(lockfilePath, lockfile(true));

  const { tasks, platform } = await setup();
  // The package manager does its work and exits before executeTask resolves.
  let own;
  tasks.executeTask = async () => {
    await writeFile(lockfilePath, lockfile(false));
    const execution = {};
    tasks.start(execution, 101);
    own = terminal(tasks, 101);
    tasks.end(execution, 0);
    return execution;
  };
  const vsCodeRunProcess = platform.runProcess.bind(platform);
  const read = async () => ({
    root,
    manifestText: await readFile(manifestPath, 'utf8'),
    lockfileText: await readFile(lockfilePath, 'utf8'),
    lockfilePath,
    lockfileName: 'package-lock.json',
    registry: 'https://registry.npmjs.org/',
    resolvedRegistry: { defaultRegistry: 'https://registry.npmjs.org/', scopes: {} },
    packageManager: 'npm',
    importerId: '.',
    mutationTarget: resolvedTarget(root),
  });
  const messages = [];
  const coordinator = new UpgradeAssistantCoordinator({
    platform: {
      getSetting: (_key, fallback) => fallback,
      isWorkspaceTrusted: () => true,
      async updateWorkspaceSetting() {},
      showWarningMessage() {},
      showInformationMessage() {},
      showErrorMessage() {},
      runProcess: vsCodeRunProcess,
    },
    sink: { postMessage: (message) => messages.push(message) },
    httpClient: {},
    etagStore: {},
    ensureController: async () => ({
      root,
      upgradeSource: await read(),
      validateBulkRemoveRequest: () => ({ ok: true, removals: [{ packageName: 'react', classification: 'prod' }] }),
    }),
    getSelectedProject: () => ({ id: 'project', dir: '', folder: { id: `file://${root}`, name: 'fixture', path: root } }),
    isDisposed: () => false,
    reloadFinalState: async () => {},
    flushDeferredChanges: async () => {},
    smartCleanupRemovalEvidence: () => ({ isCurrent: () => true, revalidate: async () => true }),
    loadProject: read,
    changesPaused: () => false,
  });
  await coordinator.handleAnalyzeBulkRemove({ changes: [{ package: 'react' }] });
  const analysis = messages.findLast((message) => message.status === 'remove-analysis');
  assert.ok(analysis, 'the removal review was posted');

  let timer;
  const confirmed = coordinator.handleConfirmRemove({ analysisId: analysis.analysis.analysisId }).then(() => 'settled');
  const outcome = await Promise.race([
    confirmed,
    new Promise((resolve) => { timer = setTimeout(() => resolve('still waiting'), 5_000); }),
  ]);
  clearTimeout(timer);
  assert.equal(outcome, 'settled', 'the change finished instead of waiting for the install forever');
  const result = messages.findLast((message) => message.status === 'remove-result');
  assert.ok(result, `the removal finished: ${JSON.stringify(messages.at(-1))}`);
  assert.equal(result.result.outcome, 'verified');
  assert.equal(coordinator.isBusy(), false, 'the project lock was released');
  assert.equal(coordinator.isMutationBusy(), false);
  assert.equal(tasks.native.size, 0);
  await settle();
  assert.equal(own.disposed, 1, 'the recorded removal success closes its own terminal');
  platform.dispose();
});

test('VS Code drops recovery watcher events before invoking invalidation callbacks', async () => {
  const callbacks = [];
  vscode.RelativePattern = class {};
  vscode.Uri.file = fsPath => ({ fsPath });
  vscode.workspace.createFileSystemWatcher = () => ({
    onDidChange: listener => callbacks.push(listener), onDidCreate: listener => callbacks.push(listener), onDidDelete: listener => callbacks.push(listener), dispose() {},
  });
  const { platform } = await setup();
  const changed = [];
  platform.watchFiles('/work', '**/*', file => changed.push(file));
  for (const listener of callbacks) {
    listener({ fsPath: '/work/.packageawy-recovery/backups/package.json' });
    listener({ fsPath: '/work/package.json' });
  }
  assert.deepEqual(changed, ['/work/package.json', '/work/package.json', '/work/package.json']);
  platform.dispose();
});


test('disposal with an early-exit replay pending settles the real execution and owner as unknown', async t => {
  const project = await makeProject(t);
  const { tasks, platform } = await setup();
  const locks = new ProjectMutationLocks();
  tasks.executeTask = async () => { const execution = {}; tasks.end(execution, 0); return execution; };
  const f = makeCoordinator(project, { mutationLocks: locks, mutationRoot: () => project.root,
    platform: { getSetting: (_key, fallback) => fallback, isWorkspaceTrusted: () => true, showWarningMessage() {},
      runProcess: async request => {
        const run = await platform.runProcess(request);
        return { onDidExit(listener) { const subscription = run.onDidExit(listener); platform.dispose(); return subscription; } };
      } },
  });
  f.coordinator.session.invocationResolver = () => ({ executable: 'node', prefixArgs: ['npm.js'], version: '10.0.0' });
  const analysisId = await review(f);
  let timeout;
  const result = await Promise.race([f.coordinator.handleConfirmRemove({ analysisId }).then(() => 'settled'),
    new Promise(resolve => { timeout = setTimeout(() => resolve('pending'), 15_000); })]);
  clearTimeout(timeout);
  assert.equal(result, 'settled');
  const owner = locks.holderOf(canonicalProjectRoot(project.root));
  assert.equal(owner.state, 'unknown');
  assert.equal(owner.journal.data.outcome, 'unknown');
  await settle();
  assert.equal(owner.state, 'unknown');
});

for (const lateReply of ['resolve', 'reject']) test(`pending VS Code startup disposal settles the owner before a late ${lateReply}`, async t => {
  const project = await makeProject(t);
  const { tasks, platform } = await setup();
  t.after(() => platform.dispose());
  const locks = new ProjectMutationLocks();
  let reached;
  const launching = new Promise(resolve => { reached = resolve; });
  const executeTask = tasks.executeTask;
  tasks.executeTask = task => { const pending = executeTask(task); reached(); return pending; };
  const f = makeCoordinator(project, { mutationLocks: locks, mutationRoot: () => project.root,
    platform: { getSetting: (_key, fallback) => fallback, isWorkspaceTrusted: () => true, showWarningMessage() {},
      runProcess: request => platform.runProcess(request) },
  });
  f.coordinator.session.invocationResolver = () => ({ executable: 'node', prefixArgs: ['npm.js'], version: '10.0.0' });
  const analysisId = await review(f);
  const confirming = f.coordinator.handleConfirmRemove({ analysisId }).then(() => 'settled');
  await launching;
  const owner = locks.holderOf(canonicalProjectRoot(project.root));
  assert.equal(owner.state, 'mutating');
  platform.dispose();
  let timeout;
  try {
    assert.equal(await Promise.race([confirming,
      new Promise(resolve => { timeout = setTimeout(() => resolve('pending'), 15_000); })]), 'settled');
  } finally { clearTimeout(timeout); }
  assert.equal(owner.state, 'unknown');
  assert.equal(owner.journal.data.outcome, 'unknown');
  assert.equal(tasks.native.size, 0);
  const before = await readFile(project.manifestPath);
  const sequence = owner.journal.data.sequence;
  let terminated = 0;
  const execution = { terminate() { terminated += 1; } };
  if (lateReply === 'resolve') tasks.starts[0].resolve(execution);
  else tasks.starts[0].reject(new Error('late launch failure'));
  tasks.end(execution, 0);
  await settle();
  assert.equal(terminated, lateReply === 'resolve' ? 1 : 0);
  assert.equal(owner.state, 'unknown');
  assert.equal(owner.journal.data.sequence, sequence);
  assert.deepEqual(await readFile(project.manifestPath), before);
  await assert.rejects(platform.runProcess(REQUEST), /disposed/);
});

for (const paths of [path.posix, path.win32]) test(`failed task reveal uses its exact terminal with ${paths.sep === '/' ? 'POSIX' : 'Windows'} paths`, async t => {
  const { tasks, platform } = await setup(); t.after(() => platform.dispose());
  const cwd = paths.join(paths.sep === '/' ? paths.resolve('fixture') : 'C:\\work tree', 'app');
  const starting = platform.runProcess({ ...REQUEST, cwd, executable: paths.join(cwd, 'node') });
  const execution = {}; tasks.start(execution, 880); tasks.starts.at(-1).resolve(execution);
  const running = await starting;
  assert.equal(tasks.starts.at(-1).task.execution.options.cwd, cwd);
  const own = terminal(tasks, 880); let shown = 0; own.show = () => shown++;
  const unrelated = terminal(tasks, 990); unrelated.show = () => assert.fail('must not reveal another task');
  tasks.end(execution, 17); await settle();
  assert.equal(await running.reveal(), true); assert.equal(shown, 1); assert.equal(own.disposed, 0);
  tasks.close(own); assert.equal(await running.reveal(), false); assert.equal(shown, 1);
});
test('terminal reveal refuses a reused console and pending ownership changes', async t => {
  const { tasks, platform } = await setup(); t.after(() => platform.dispose());
  const { execution, running } = await launch(tasks, platform, 801);
  const own = terminal(tasks, 801); own.show = () => assert.fail('ownership changed');
  tasks.end(execution, 1); await settle();
  const other = {}; tasks.taskStart(other);
  assert.equal(await running.reveal(), false);
  tasks.processStart(other, 801);
  assert.equal(await running.reveal(), false);
});

function assertNoTaskSubscriptions(tasks) {
  for (const name of ['native', 'taskStarts', 'taskEnds', 'processStarts', 'opens', 'closes']) {
    assert.equal(tasks[name].size, 0, `${name} has no retained subscription`);
  }
}

test('completed released runs retire without accumulating task runs or subscriptions', async t => {
  const { tasks, platform } = await setup();
  t.after(() => platform.dispose());
  for (let index = 0; index < 100; index += 1) {
    const { execution, running } = await launch(tasks, platform);
    const { calls } = record(running);
    tasks.end(execution, index % 2);
    assert.equal(platform.taskRuns.size, 1, 'completion alone keeps console ownership');
    running.release();
    running.release();
    assert.deepEqual(calls, [index % 2]);
    assert.equal(platform.taskRuns.size, 0);
    assertNoTaskSubscriptions(tasks);
  }
});

for (const lateSubscription of [false, true]) test(`release before exit keeps observation with a ${lateSubscription ? 'late' : 'live'} subscription`, async t => {
  const { tasks, platform } = await setup();
  t.after(() => platform.dispose());
  const { execution, running } = await launch(tasks, platform);
  running.release();
  const observed = lateSubscription ? undefined : record(running);
  await settle();
  assert.equal(platform.taskRuns.size, 1, 'a pending run is never retired by time or release');
  assert.equal(tasks.native.size, 1);
  tasks.end(execution, 7);
  const result = observed ?? record(running);
  await settle();
  assert.deepEqual(result.calls, [7]);
  assert.equal(platform.taskRuns.size, 0);
  assertNoTaskSubscriptions(tasks);
});

test('release inside exit delivery retains the run until every listener returns', async t => {
  const { tasks, platform } = await setup();
  t.after(() => platform.dispose());
  const { execution, running } = await launch(tasks, platform);
  const calls = [];
  running.onDidExit(code => {
    calls.push(['first', code]);
    running.release();
    assert.equal(platform.taskRuns.size, 1);
  });
  running.onDidExit(code => {
    calls.push(['second', code]);
    assert.equal(platform.taskRuns.size, 1);
  });
  tasks.end(execution, 0);
  assert.deepEqual(calls, [['first', 0], ['second', 0]]);
  assert.equal(platform.taskRuns.size, 0);
  assertNoTaskSubscriptions(tasks);
});

test('release during exit delivery still lets teardown settle the remaining listener as unknown', async () => {
  const { tasks, platform } = await setup();
  const { execution, running } = await launch(tasks, platform);
  running.onDidExit(() => { running.release(); platform.dispose(); });
  const { calls } = record(running);
  tasks.end(execution, 0);
  assert.deepEqual(calls, [undefined]);
  assert.equal(platform.taskRuns.size, 0);
  assertNoTaskSubscriptions(tasks);
});

for (const teardown of [false, true]) test(`a retired run with a queued replay is tracked until ${teardown ? 'teardown' : 'delivery'}`, async t => {
  const { tasks, platform } = await setup();
  t.after(() => platform.dispose());
  const { execution, running } = await launch(tasks, platform);
  tasks.end(execution, 0);
  running.release();
  assert.equal(platform.taskRuns.size, 0);
  const { calls } = record(running);
  assert.equal(platform.taskRuns.size, 1, 'the replay restores teardown tracking');
  assert.deepEqual(calls, []);
  if (teardown) platform.dispose();
  await settle();
  assert.deepEqual(calls, [teardown ? undefined : 0]);
  assert.equal(platform.taskRuns.size, 0);
  assertNoTaskSubscriptions(tasks);
});

test('cancelling the final replay retires a released run and a later subscription observes teardown', async t => {
  const timers = trackTimers(t);
  const { tasks, platform } = await setup();
  const { execution, running } = await launch(tasks, platform);
  tasks.end(execution, 0);
  running.release();
  const cancelled = record(running);
  cancelled.subscription.dispose();
  assert.equal(platform.taskRuns.size, 0);
  assert.equal(timers.size, 0);
  platform.dispose();
  const late = record(running);
  await settle();
  assert.deepEqual(cancelled.calls, []);
  assert.deepEqual(late.calls, [undefined]);
  assert.equal(timers.size, 0);
  assertNoTaskSubscriptions(tasks);
});

test('an async success close keeps a released run tracked until the close finishes', async t => {
  const { tasks, platform } = await setup();
  t.after(() => platform.dispose());
  const { execution, running } = await launch(tasks, platform, 101);
  let resolvePid;
  const own = terminal(tasks, new Promise(resolve => { resolvePid = resolve; }));
  tasks.end(execution, 0);
  running.closeAfterSuccess();
  running.closeAfterSuccess();
  running.release();
  await settle();
  assert.equal(platform.taskRuns.size, 1, 'release does not retire a pending close');
  assertNoTaskSubscriptions(tasks);
  resolvePid(101);
  await settle();
  assert.equal(own.disposed, 0, 'release prevents the delayed close');
  assert.equal(platform.taskRuns.size, 0);
});

for (const release of ['closed console', 'unknown exit']) test(`${release} releases tracking without an explicit release call`, async t => {
  const { tasks, platform } = await setup();
  t.after(() => platform.dispose());
  const { execution, running } = await launch(tasks, platform, 101);
  const own = terminal(tasks, 101);
  await settle();
  const { calls } = record(running);
  tasks.end(execution, release === 'unknown exit' ? undefined : 1);
  if (release === 'closed console') tasks.close(own);
  assert.deepEqual(calls, [release === 'unknown exit' ? undefined : 1]);
  assert.equal(platform.taskRuns.size, 0);
  assertNoTaskSubscriptions(tasks);
});

test('rejected launches leave no retained run or subscriptions', async t => {
  const { tasks, platform } = await setup();
  t.after(() => platform.dispose());
  for (const synchronous of [false, true]) {
    tasks.executeTask = () => {
      if (synchronous) throw new Error('launch failed');
      return Promise.reject(new Error('launch failed'));
    };
    await assert.rejects(platform.runProcess(REQUEST), /launch failed/);
    assert.equal(platform.taskRuns.size, 0);
    assertNoTaskSubscriptions(tasks);
  }
});

test('successful verification records completion before closing and retiring its run', async t => {
  const { tasks, platform } = await setup();
  t.after(() => platform.dispose());
  let own;
  tasks.executeTask = async () => {
    const execution = {};
    tasks.start(execution, 101);
    own = terminal(tasks, 101);
    tasks.end(execution, 0);
    return execution;
  };
  const session = new UpgradeExecutionSession({ isWorkspaceTrusted: () => true, runProcess: request => platform.runProcess(request) },
    () => ({ executable: process.execPath, prefixArgs: [], version: '22.0.0' }));
  t.after(() => session.dispose());
  let recorded;
  const recording = new Promise(resolve => { recorded = resolve; });
  let complete;
  const completion = new Promise(resolve => { complete = resolve; });
  const phases = [];
  session.journal = { async record(_step, phase) {
    phases.push(phase);
    if (phase === 'finished') { recorded(); await completion; }
  } };
  const verifying = session.verify({ cwd: REQUEST.cwd, packageName: 'pkg', packageManager: 'npm', scripts: [{ id: 'test', scriptName: 'test' }] });
  await recording;
  assert.deepEqual(phases, ['intent', 'finished']);
  assert.equal(tasks.native.size, 0, 'the exit was observed');
  assert.equal(own.disposed, 0, 'recording must finish before the cosmetic close');
  assert.equal(platform.taskRuns.size, 1);
  complete();
  assert.equal((await verifying).status, 'passed');
  await settle();
  assert.equal(own.disposed, 1);
  assert.equal(platform.taskRuns.size, 0);
  assertNoTaskSubscriptions(tasks);
});

test('failed verification retains at most 64 task runs and releases them with the session', async t => {
  const { tasks, platform } = await setup();
  t.after(() => platform.dispose());
  let pid = 100;
  tasks.executeTask = async () => {
    const execution = {};
    tasks.start(execution, ++pid);
    const own = terminal(tasks, pid);
    own.show = () => undefined;
    tasks.end(execution, 7);
    return execution;
  };
  const session = new UpgradeExecutionSession({ isWorkspaceTrusted: () => true, runProcess: request => platform.runProcess(request) },
    () => ({ executable: process.execPath, prefixArgs: [], version: '22.0.0' }));
  t.after(() => session.dispose());
  const ids = [];
  for (let index = 0; index < 70; index += 1) {
    const result = await session.verify({ cwd: REQUEST.cwd, packageName: 'pkg', packageManager: 'npm', scripts: [{ id: 'test', scriptName: 'test' }] });
    assert.equal(result.status, 'failed');
    ids.push(result.checks[0].commandId);
    assert.equal(platform.taskRuns.size, Math.min(index + 1, 64));
    assert.equal(tasks.native.size, 0);
    for (const name of ['taskStarts', 'taskEnds', 'processStarts', 'opens', 'closes']) {
      assert.equal(tasks[name].size, Math.min(index + 1, 64));
    }
  }
  assert.equal(await session.revealCheckTerminal(ids[0]), false, 'the oldest handle was evicted');
  assert.equal(await session.revealCheckTerminal(ids.at(-1)), true, 'a retained console is still available');
  session.dispose();
  assert.equal(platform.taskRuns.size, 0);
  assertNoTaskSubscriptions(tasks);
  assert.ok(tasks.terminals.every(own => own.disposed === 0), 'releasing handles leaves failed consoles open');
});
