import assert from 'node:assert/strict';
import test from 'node:test';
import { dispatchAfterRevalidation } from '../scripts/integration/extension-host-helpers.cjs';

test('action retry uses current host evidence without waiting for a repeated terminal presentation', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const messages = [{ sequence: 1, message: { status: 'ready' } }];
  let dispatches = 0;
  let hasCurrentResult = false;
  const api = { dashboard: {
    snapshot: () => ({ messages, hasCurrentResult }),
    dispatch: async () => {
      dispatches++;
      messages.push({ sequence: messages.length + 1, message: dispatches === 1
        ? { status: 'upgrade-error', error: { code: 'REVALIDATING' } }
        : { status: 'upgrade-analysis' } });
    },
  } };
  let outcome;
  const running = dispatchAfterRevalidation(api, { type: 'upgrade' }, message => message.status === 'upgrade-analysis')
    .then(result => { outcome = result; });
  for (let i = 0; i < 20; i++) await Promise.resolve();
  assert.equal(dispatches, 1);
  assert.equal(outcome, undefined);
  hasCurrentResult = true;
  t.mock.timers.tick(50);
  for (let i = 0; i < 20; i++) await Promise.resolve();
  assert.equal(dispatches, 2);
  assert.equal(outcome?.result.message.status, 'upgrade-analysis');
  await running;
});
