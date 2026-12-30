const TERMINAL_STATUSES = new Set(['empty', 'ready', 'partial-error']);
const POLL_MS = 50;
const HOST_TIMEOUT_MS = 90_000;

function wait(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

async function waitFor(predicate, message, timeoutMs = HOST_TIMEOUT_MS) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    last = await predicate();
    if (last) return last;
    await wait(POLL_MS);
  }
  throw new Error(`${message}. Last observed value: ${JSON.stringify(last)}`);
}

function terminalEvents(snapshot, afterSequence = 0) {
  return snapshot.messages
    .filter((event) => event.sequence > afterSequence)
    .filter((event) => TERMINAL_STATUSES.has(event.message.status));
}

function fatalEvents(snapshot, afterSequence = 0) {
  return snapshot.messages
    .filter((event) => event.sequence > afterSequence)
    .filter((event) => event.message.status === 'fatal-error');
}

function lastSequence(snapshot) {
  return snapshot.messages.at(-1)?.sequence ?? 0;
}

function eventsAfter(snapshot, sequence) {
  return snapshot.messages.filter((event) => event.sequence > sequence);
}

async function assertSnapshotRendered(api, snapshotEvent) {
  const generatedAt = snapshotEvent.message.data?.generatedAt;
  if (snapshotEvent.direction !== 'outbound' || !generatedAt) throw new Error('Expected a dated outbound snapshot');
  let snapshot = api.dashboard.snapshot();
  const panelId = snapshot.panelId;
  let firstSequence;
  try {
    await waitFor(() => {
      snapshot = api.dashboard.snapshot();
      // Each panel has its own log and sequence counter, including after a reopen.
      if (snapshot.panelId !== panelId) throw new Error('Dashboard panel changed while waiting for rendering');
      // The webview acknowledges each generatedAt once, even if later statuses reuse it.
      firstSequence ??= snapshot.messages.find(event => event.direction === 'outbound' &&
        event.sequence <= snapshotEvent.sequence && event.message.data?.generatedAt === generatedAt)?.sequence;
      return firstSequence !== undefined && snapshot.messages.find(event =>
        event.direction === 'inbound' && event.sequence > firstSequence &&
        event.message.type === 'rendered' && event.message.generatedAt === generatedAt);
    }, `Webview did not acknowledge rendering snapshot ${generatedAt}`);
  } catch (error) {
    const messages = snapshot.messages.slice(-40).map(({ sequence, direction, message }) =>
      [sequence, direction, message.type ?? null, message.status ?? null, message.data?.generatedAt ?? message.generatedAt ?? null]);
    error.message += `. Last dashboard messages (sequence, direction, type, status, generatedAt): ${JSON.stringify(messages)}`;
    throw error;
  }
}

async function bounded(promise, message, timeoutMs = HOST_TIMEOUT_MS) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(message)), timeoutMs);
    })]);
  } finally {
    clearTimeout(timer);
  }
}

async function dispatchAfterRevalidation(api, message, completed) {
  let observed = [];
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    const beforeAction = lastSequence(api.dashboard.snapshot());
    await bounded(api.dashboard.dispatch(message), 'Dashboard dispatch timed out');
    observed = eventsAfter(api.dashboard.snapshot(), beforeAction);
    const result = observed.findLast((event) => completed(event.message));
    if (result) return { result, observed };

    const revalidating = observed.findLast(
      (event) => event.message.error?.code === 'REVALIDATING'
    );
    if (!revalidating || attempt === 3) return { result: undefined, observed };
    // Revalidation can finish without another presentation of identical data.
    await waitFor(
      () => api.dashboard.snapshot().hasCurrentResult,
      'Dashboard did not finish revalidating before the action retry'
    );
  }
  return { result: undefined, observed };
}


module.exports = { wait, waitFor, terminalEvents, fatalEvents, lastSequence, eventsAfter, assertSnapshotRendered, dispatchAfterRevalidation, bounded };
