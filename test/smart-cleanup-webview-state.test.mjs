import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import ts from 'typescript';

const stateSource = readFileSync(join(process.cwd(), 'webview/src/smartCleanupState.ts'), 'utf8');
const stateJavaScript = ts.transpileModule(stateSource, {
  compilerOptions: {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ES2022,
  },
}).outputText;
const state = await import(`data:text/javascript;base64,${Buffer.from(stateJavaScript).toString('base64')}`);

function recommendation(index, confidence) {
  return {
    id: `action-${index}`,
    kind: 'remove-direct-dependency',
    packageName: `package-${index}`,
    dependencyType: 'production',
    confidence,
    rationale: 'Test evidence.',
    evidence: ['No project usage found.'],
  };
}

function plan(requestId, recommendations) {
  return {
    planId: `plan-${requestId}`,
    requestId,
    projectName: 'fixture',
    generatedAt: '2026-08-29T00:00:00.000Z',
    recommendations,
    deprecated: [],
    duplicates: [],
    security: [],
  };
}

function analyzing(requestId = 'request-1') {
  return state.smartCleanupReducer(state.createSmartCleanupState('fixture'), {
    type: 'analysis-started',
    projectName: 'fixture',
    requestId,
    steps: [],
  });
}

test('Smart Cleanup starts with every evidence category collapsed', () => {
  const initial = state.createSmartCleanupState('fixture');
  assert.equal(initial.expandedCategories.size, 0);
});

test('ready plans select only the first 150 safe direct-removal actions', () => {
  const recommendations = [
    ...Array.from({ length: 151 }, (_, index) => recommendation(index, 'safe')),
    recommendation(151, 'review'),
    recommendation(152, 'blocked'),
    recommendation(153, 'unknown'),
  ];
  const ready = state.smartCleanupReducer(analyzing(), {
    type: 'analysis-ready',
    requestId: 'request-1',
    plan: plan('request-1', recommendations),
  });

  assert.equal(ready.phase, 'ready');
  assert.equal(ready.selectedActionIds.size, state.SMART_CLEANUP_MAX_ACTIONS);
  assert.equal(ready.selectedActionIds.has('action-149'), true);
  assert.equal(ready.selectedActionIds.has('action-150'), false);
  assert.equal(ready.selectedActionIds.has('action-151'), false);
});

test('review-required actions are explicit opt-ins while blocked and unknown actions stay unselectable', () => {
  const ready = state.smartCleanupReducer(analyzing(), {
    type: 'analysis-ready',
    requestId: 'request-1',
    plan: plan('request-1', [
      recommendation(0, 'safe'),
      recommendation(1, 'review'),
      recommendation(2, 'blocked'),
      recommendation(3, 'unknown'),
    ]),
  });

  const blockedBeforeReview = state.smartCleanupReducer(ready, { type: 'toggle-reviewed-action', actionId: 'action-1' });
  assert.equal(blockedBeforeReview.selectedActionIds.has('action-1'), false);

  const reviewed = state.smartCleanupReducer(ready, { type: 'review-action', actionId: 'action-1' });
  assert.equal(reviewed.selectedActionIds.has('action-1'), false);
  assert.equal(reviewed.reviewedActionIds.has('action-1'), true);

  const included = state.smartCleanupReducer(reviewed, { type: 'toggle-reviewed-action', actionId: 'action-1' });
  assert.equal(included.selectedActionIds.has('action-1'), true);

  const blocked = state.smartCleanupReducer(included, { type: 'toggle-safe-action', actionId: 'action-2' });
  const unknown = state.smartCleanupReducer(blocked, { type: 'toggle-safe-action', actionId: 'action-3' });
  assert.deepEqual([...unknown.selectedActionIds], [...included.selectedActionIds]);
});

test('late results are ignored and stale evidence clears mutation authority', () => {
  const current = analyzing('current-request');
  const afterLateResult = state.smartCleanupReducer(current, {
    type: 'analysis-ready',
    requestId: 'old-request',
    plan: plan('old-request', [recommendation(0, 'safe')]),
  });
  assert.equal(afterLateResult, current);

  const ready = state.smartCleanupReducer(current, {
    type: 'analysis-ready',
    requestId: 'current-request',
    plan: plan('current-request', [recommendation(0, 'safe')]),
  });
  const stale = state.smartCleanupReducer(ready, { type: 'source-stale', message: 'Analyze again.' });
  assert.equal(stale.phase, 'stale');
  assert.equal(stale.selectedActionIds.size, 0);
});

test('confirmation and protected execution states preserve the close safety boundary', () => {
  const ready = state.smartCleanupReducer(analyzing(), {
    type: 'analysis-ready',
    requestId: 'request-1',
    plan: plan('request-1', [recommendation(0, 'safe')]),
  });
  const confirming = state.smartCleanupReducer(ready, { type: 'show-confirmation' });
  const executing = state.smartCleanupReducer(confirming, {
    type: 'execution-started',
    currentLabel: 'Removing package-0',
  });
  const rollingBack = state.smartCleanupReducer(executing, {
    type: 'rollback-started',
    message: 'Restoring files.',
  });

  assert.equal(confirming.phase, 'confirming');
  assert.equal(state.canCloseSmartCleanup(confirming), true);
  assert.equal(state.canCloseSmartCleanup(executing), false);
  assert.equal(state.canCloseSmartCleanup(rollingBack), false);
});

test('a final-check warning can keep one dependency and requires a new checked plan', () => {
  const ready = state.smartCleanupReducer(analyzing(), {
    type: 'analysis-ready',
    requestId: 'request-1',
    plan: plan('request-1', [recommendation(0, 'safe'), recommendation(1, 'safe')]),
  });
  const confirming = state.smartCleanupReducer(ready, { type: 'show-confirmation' });
  const revised = state.smartCleanupReducer(confirming, { type: 'keep-dependency', actionId: 'action-0' });

  assert.equal(revised.phase, 'confirming');
  assert.equal(revised.selectedActionIds.has('action-0'), false);
  assert.equal(revised.selectedActionIds.has('action-1'), true);

  const empty = state.smartCleanupReducer(revised, { type: 'keep-dependency', actionId: 'action-1' });
  assert.equal(empty.phase, 'ready');
  assert.equal(empty.selectedActionIds.size, 0);
});

test('a pre-mutation rejection returns to review without inventing rollback work', () => {
  const ready = state.smartCleanupReducer(analyzing(), {
    type: 'analysis-ready',
    requestId: 'request-1',
    plan: plan('request-1', [recommendation(0, 'safe')]),
  });
  const confirming = state.smartCleanupReducer(ready, { type: 'show-confirmation' });
  const rejected = state.smartCleanupReducer(confirming, {
    type: 'operation-rejected',
    message: 'The dependency is required as a peer. No cleanup changes were made.',
  });

  assert.equal(rejected.phase, 'ready');
  assert.equal(rejected.result, null);
  assert.equal(rejected.selectedActionIds.has('action-0'), true);
  assert.match(rejected.message, /No cleanup changes were made/);
});

test('reopening a completed review starts a new analysis with fresh evidence', () => {
  const ready = state.smartCleanupReducer(analyzing(), {
    type: 'analysis-ready',
    requestId: 'request-1',
    plan: plan('request-1', [recommendation(0, 'safe')]),
  });
  const reopened = state.smartCleanupReducer(ready, {
    type: 'analysis-started', projectName: 'fixture', requestId: 'request-2', steps: [],
  });
  assert.equal(reopened.phase, 'analyzing');
  assert.equal(reopened.requestId, 'request-2');
  assert.equal(reopened.plan, null);
  assert.equal(reopened.selectedActionIds.size, 0);
  assert.equal(state.smartCleanupReducer(reopened, {
    type: 'analysis-ready', requestId: 'request-1', plan: ready.plan,
  }), reopened, 'old evidence cannot satisfy a new review');
});

test('passive source changes still invalidate every unexecuted cleanup review', () => {
  const ready = state.smartCleanupReducer(analyzing(), {
    type: 'analysis-ready', requestId: 'request-1', plan: plan('request-1', [recommendation(0, 'safe')]),
  });
  for (const phase of ['analyzing', 'partial', 'ready', 'confirming', 'empty', 'unsupported', 'cancelled', 'failed', 'stale']) {
    const stale = state.smartCleanupReducer({ ...ready, phase }, { type: 'source-invalidated', message: 'Source changed.' });
    assert.equal(stale.phase, 'stale', phase);
    assert.equal(stale.selectedActionIds.size, 0, phase);
    assert.equal(stale.message, 'Source changed.', phase);
  }
});

test('passive source changes preserve cleanup execution, outcomes and recovery screens', () => {
  const stale = { type: 'source-invalidated', message: 'Source changed.' };
  for (const phase of ['executing', 'rolling-back', 'complete', 'incomplete', 'cancelled-rolled-back', 'unknown']) {
    const current = { ...analyzing(), phase };
    assert.equal(state.smartCleanupReducer(current, stale), current, phase);
  }
  for (const restore of [
    { status: 'available', analysisId: 'cleanup-1' }, { status: 'restoring', analysisId: 'cleanup-1' },
    { status: 'changed', analysisId: 'cleanup-1' }, { status: 'restored' }, { status: 'resolved' },
    { status: 'refused', message: 'Restore refused.' },
  ]) {
    const current = { ...analyzing(), phase: restore.status === 'changed' ? 'stale' : 'complete', restore };
    assert.equal(state.smartCleanupReducer(current, stale), current, restore.status);
    assert.equal(state.smartCleanupReducer(current, {
      type: 'backup-updated', analysisId: 'other-cleanup', outcome: 'changed',
    }), current, 'unrelated backup updates still have no effect');
  }
  const complete = { ...analyzing(), phase: 'complete', result: { analysisId: 'cleanup-1' },
    restore: { status: 'available', analysisId: 'cleanup-1' } };
  assert.equal(state.smartCleanupReducer(complete, { type: 'restore-started', analysisId: 'other-cleanup' }), complete);
  const changed = state.smartCleanupReducer(complete, { type: 'backup-updated', analysisId: 'cleanup-1', outcome: 'changed' });
  assert.equal(changed.phase, 'stale', 'matching recovery updates can still invalidate the outcome');
  assert.equal(changed.restore.status, 'changed');
});
