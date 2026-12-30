import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import assert from 'node:assert/strict';
import { deferred } from './dashboard-startup.mjs';

/** Observe the next real invocation and its completion without scheduling a timer. */
export function checkpoint(object, method) {
  const entered = deferred(), settled = deferred(), original = object[method];
  object[method] = function (...args) {
    object[method] = original;
    entered.resolve(args);
    try {
      const result = original.apply(this, args);
      Promise.resolve(result).then(settled.resolve, settled.resolve);
      return result;
    } catch (error) { settled.resolve(); throw error; }
  };
  return { entered: entered.promise, settled: settled.promise };
}

/** Only the disposable test workspace has a Git repository or HEAD changed. */
export async function gitTransition(root) {
  const run = promisify(execFile);
  const git = async (...args) => (await run('git', ['-C', root, ...args], {
    env: { ...process.env, GIT_AUTHOR_NAME: 'Packageawy test', GIT_AUTHOR_EMAIL: 'test@example.invalid',
      GIT_COMMITTER_NAME: 'Packageawy test', GIT_COMMITTER_EMAIL: 'test@example.invalid' },
  })).stdout.trim();
  await git('init', '-q');
  await git('-c', 'core.hooksPath=/dev/null', 'commit', '-qm', 'First HEAD', '--allow-empty');
  const first = await git('rev-parse', 'HEAD');
  await git('-c', 'core.hooksPath=/dev/null', 'commit', '-qm', 'Second HEAD', '--allow-empty');
  const second = await git('rev-parse', 'HEAD');
  await git('checkout', '-q', '--detach', first);
  return async notify => {
    assert.equal(await git('rev-parse', 'HEAD'), first);
    await git('checkout', '-q', '--detach', second);
    assert.equal(await git('rev-parse', 'HEAD'), second);
    assert.notEqual(first, second);
    notify();
  };
}
