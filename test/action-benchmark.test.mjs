import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

test('action benchmark reports synthetic SharedPromise reuse and work execution counts', async () => {
  const script = fileURLToPath(new URL('../scripts/performance/action-benchmark.mjs', import.meta.url));
  const { stdout, stderr } = await execFileAsync(process.execPath, [script]);

  assert.equal(stderr, '');
  const lines = stdout.trim().split(/\r?\n/);
  assert.equal(lines.length, 4);
  assert.match(lines[3], /^synthetic SharedPromise reuse \(10\)  independent=\d+\.\d ms shared=\d+\.\d ms  independentWorkCalls=10 sharedWorkCalls=1$/);
});
