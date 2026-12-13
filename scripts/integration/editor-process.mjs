import { execFile, fork } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const execute = promisify(execFile);

async function killProcessTree(pid) {
  if (process.platform === 'win32') {
    const taskkill = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'taskkill.exe');
    await execute(taskkill, ['/F', '/T', '/PID', String(pid)], { timeout: 10_000, windowsHide: true });
    return;
  }
  try {
    const { stdout } = await execute('ps', ['-axo', 'pid=,ppid='], { timeout: 5000 });
    const processes = stdout.trim().split('\n').map(line => line.trim().split(/\s+/).map(Number));
    const descendants = [pid];
    for (let index = 0; index < descendants.length; index += 1) {
      descendants.push(...processes.filter(([, parent]) => parent === descendants[index]).map(([child]) => child));
    }
    for (const child of descendants.reverse()) {
      try { process.kill(child, 'SIGKILL'); } catch (error) { if (error.code !== 'ESRCH' && error.code !== 'EPERM') throw error; }
    }
  } finally {
    try { process.kill(-pid, 'SIGKILL'); } catch (error) { if (error.code !== 'ESRCH' && error.code !== 'EPERM') throw error; }
  }
}

export async function runEditorTests(options, {
  timeoutMs = 10 * 60_000,
  runner = new URL('./outside-editor-runner.mjs', import.meta.url),
} = {}) {
  const child = fork(fileURLToPath(runner), [], {
    detached: process.platform !== 'win32', stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
  });
  let timer;
  let testError;
  const exited = new Promise(resolve => child.once('exit', resolve));
  try {
    await new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(new Error(`Editor tests exceeded ${timeoutMs} ms`)), timeoutMs);
      child.once('error', reject);
      child.once('exit', (code, signal) => reject(new Error(`Editor runner exited before reporting: ${code ?? signal}`)));
      child.once('message', result => result.ok ? resolve() : reject(new Error(result.error)));
      child.send(options);
    });
  } catch (error) {
    testError = error;
    throw error;
  } finally {
    clearTimeout(timer);
    try {
      try {
        if (!child.pid) {
          child.kill();
        } else {
          await killProcessTree(child.pid);
        }
      } catch (error) {
        if (error.code !== 'ESRCH' && child.exitCode === null && child.signalCode === null) throw error;
      } finally {
        let exitTimer;
        try {
          await Promise.race([exited, new Promise((_, reject) => {
            exitTimer = setTimeout(() => reject(new Error('Editor process tree did not exit')), 10_000);
          })]);
        } finally {
          clearTimeout(exitTimer);
          if (child.connected) child.disconnect();
        }
      }
    } catch (error) {
      if (!testError) throw error;
      testError.cause = error;
    }
  }
}
