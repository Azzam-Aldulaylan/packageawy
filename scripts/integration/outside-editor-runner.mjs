import { runTests } from '@vscode/test-electron';

process.on('message', async options => {
  try {
    await runTests(options);
    process.send({ ok: true });
  } catch (error) {
    process.send({ ok: false, error: error.stack ?? String(error) });
  }
  // Keep the runner alive so its parent can terminate the entire editor tree.
});
