import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { runEditorTests } from '../scripts/integration/editor-process.mjs';

for (const { outcome, code, target } of [
  ...['success', 'failure', 'timeout'].map(outcome => ({ outcome })),
  ...['descendant', 'group'].map(target => ({ outcome: 'success', code: 'EPERM', target })),
  ...['success', 'failure', 'timeout'].map(outcome => ({ outcome, code: 'EIO', target: 'group' })),
]) {
  test(`editor runner cleans its process tree after ${outcome}${code ? ` with ${target} ${code}` : ''}`, {
    skip: Boolean(code) && process.platform === 'win32',
  }, async t => {
    const root = await mkdtemp(path.join(tmpdir(), 'paw-editor-'));
    const runner = path.join(root, 'runner.mjs');
    const pidFile = path.join(root, 'children.json');
    const cleanupError = Object.assign(new Error('fixture cleanup failure'), { code });
    const signals = [];
    let injected = false;
    if (code) {
      const kill = process.kill.bind(process);
      t.mock.method(process, 'kill', (pid, signal) => {
        if (signal !== 'SIGKILL') return kill(pid, signal);
        signals.push(pid);
        const result = kill(pid, signal);
        if (!injected && (target === 'group' ? pid < 0 : pid > 0)) {
          injected = true;
          throw cleanupError;
        }
        return result;
      });
    }
    try {
      await writeFile(runner, `
        import { spawn } from 'node:child_process';
        import { writeFileSync } from 'node:fs';
        process.on('message', options => {
          const descendant = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
            stdio: 'ignore', detached: process.platform !== 'win32',
          });
          writeFileSync(options.pidFile, JSON.stringify([process.pid, descendant.pid]));
          if (options.outcome !== 'timeout') process.send({ ok: options.outcome === 'success', error: 'fixture failure' });
        });
      `);
      const running = runEditorTests({ pidFile, outcome }, { runner: pathToFileURL(runner), timeoutMs: 3000 });
      if (outcome === 'success' && code !== 'EIO') await running;
      else await assert.rejects(running, error => {
        if (outcome === 'success') assert.equal(error, cleanupError);
        else {
          assert.equal(error.message, outcome === 'timeout' ? 'Editor tests exceeded 3000 ms' : 'fixture failure');
          if (code === 'EIO') assert.equal(error.cause, cleanupError);
        }
        return true;
      });
      const pids = JSON.parse(await readFile(pidFile, 'utf8'));
      if (code) {
        assert.ok(injected);
        assert.deepEqual(signals, [pids[1], pids[0], -pids[0]]);
      }
      const deadline = Date.now() + 5000;
      for (const pid of pids) {
        while (true) {
          try { process.kill(pid, 0); } catch (error) {
            assert.equal(error.code, 'ESRCH');
            break;
          }
          assert.ok(Date.now() < deadline, `Process ${pid} survived editor cleanup`);
          await new Promise(resolve => setTimeout(resolve, 25));
        }
      }
    } finally {
      t.mock.restoreAll();
      const pids = JSON.parse(await readFile(pidFile, 'utf8').catch(() => '[]'));
      for (const pid of pids) {
        try { process.kill(pid, 'SIGKILL'); } catch (error) { if (error.code !== 'ESRCH') throw error; }
      }
      await rm(root, { recursive: true, force: true });
    }
  });
}
