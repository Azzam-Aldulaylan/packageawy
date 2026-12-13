import test from 'node:test';
import assert from 'node:assert/strict';
import { isRequestTrace, requestTraceLine } from '../out/host/requestTrace.js';
import { isWebviewToHostMessage } from '../out/host/webviewProtocol.js';
import { RequestDelivery } from '../out/host/requestContext.js';

test('request trace transport accepts only bounded identity and known stage and reason', () => {
  const trace = { id: 'request-1', stage: 'unavailable', reason: 'silence' };
  assert.equal(requestTraceLine(trace), 'request id=request-1 stage=unavailable reason=silence');
  assert.equal(isWebviewToHostMessage({ type: 'request-trace', trace }), true);
  for (const invalid of [{ ...trace, id: 'x'.repeat(257) }, { ...trace, id: 'line\nbreak' },
    { ...trace, reason: 'private' }, { ...trace, stage: 'private' }, { ...trace, payload: 'private' }]) {
    assert.equal(isRequestTrace(invalid), false);
    assert.equal(isWebviewToHostMessage({ type: 'request-trace', trace: invalid }), false);
  }
});

test('a failed request logger cannot fail a dispatch', async () => {
  const delivery = new RequestDelivery(() => 'project', () => 'allowed', undefined, undefined, () => { throw Error('log'); });
  const context = delivery.context({ type: 'ready' });
  await delivery.run(context, async () => delivery.trace(context, 'host-receipt', 'received'));
});
