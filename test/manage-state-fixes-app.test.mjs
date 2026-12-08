import assert from 'node:assert/strict';
import test from 'node:test';
import { appHarness } from './helpers/app-harness.mjs';
import { selectUpgradeTargets } from '../out/core/upgrade/targets.js';
import { REQUEST_FAMILIES } from '../out/host/webviewProtocol.js';

const row = { name: 'chalk', current: '4.1.2', range: '^4.1.2', wanted: '5.0.0', latest: '5.0.0',
  dev: false, optional: false, advisories: [], worstSeverity: null, upgradeTo: '5.0.0', upgradeReason: 'update' };
const snapshot = (generatedAt, upgradeTo = '5.0.0', status = 'ready') => ({ status, data: {
  rows: [{ ...row, upgradeTo, upgradeReason: upgradeTo === null ? null : 'update' }], generatedAt,
  availability: { updates: 'complete', advisories: 'complete', unavailableUpdatePackages: [] },
  project: { id: 'project', label: 'fixture', manifestPath: 'package.json' }, canChangeProject: false,
  extensionVersion: 'test', builtAt: 'test', hygieneFindings: [],
} });
const usageContext = view => {
  const { projectId, sessionId, attemptId } = view.sent.findLast(message => ['where-used', 'reanalyze-usage'].includes(message.type));
  return { projectId, sessionId, attemptId, generation: 0 };
};
const manage = view => view.find('ManageDependencyModal').props;
function unavailable(request) {
  const context = { ...request.request, action: request.type, family: REQUEST_FAMILIES[request.type], projectId: request.projectId };
  return { status: 'display-unavailable', request: context, reason: 'Usage display unavailable.', delivery: { kind: 'reply', context } };
}
function openManage(view) {
  view.find('Dashboard').props.onOpenManage('chalk');
  view.render();
}
function loadTargets(view) {
  const request = view.sent.findLast(message => message.type === 'load-upgrade-targets');
  view.event({ status: 'upgrade-targets', package: 'chalk', requestId: request.requestId,
    targets: selectUpgradeTargets({ versions: ['4.1.2', '4.2.0', '5.0.0'], distTags: { latest: '5.0.0' } }, row.current, row.upgradeTo, row.upgradeReason) });
}

test('Manage selects the default upgrade target again after an upgrade and restore snapshot', t => {
  const view = appHarness(t);
  view.event(snapshot('before'));
  openManage(view);
  loadTargets(view);
  assert.equal(manage(view).upgrade.targetVersion, '5.0.0');
  manage(view).onChangeTab('upgrade'); view.render();
  view.event(snapshot('upgraded', null));
  assert.equal(manage(view).upgrade.targetVersion, null);
  view.event(snapshot('restored'));
  loadTargets(view);
  assert.equal(manage(view).activeTab, 'upgrade');
  assert.equal(manage(view).upgrade.targetVersion, '5.0.0');
});

test('Manage preserves an explicit upgrade target while upgrades remain offered', t => {
  const view = appHarness(t);
  view.event(snapshot('before'));
  openManage(view);
  loadTargets(view);
  manage(view).upgrade.onTargetChange('4.2.0'); view.render();
  view.event(snapshot('refreshing', '5.0.0', 'stale'));
  view.event(snapshot('refreshed'));
  loadTargets(view);
  assert.equal(manage(view).upgrade.targetVersion, '4.2.0');
});

for (const initialPhase of ['analyzing', 'done', 'error']) {
  test(`Manage requests missing usage once after a snapshot clears ${initialPhase} usage`, t => {
    const view = appHarness(t);
    const requests = () => view.sent.filter(message => message.type === 'where-used');
    view.event(snapshot('before'));
    openManage(view);
    assert.equal(requests().length, 1);
    assert.equal(manage(view).usage.phase, 'analyzing');
    if (initialPhase === 'done') view.event({ status: 'usage-result', ...usageContext(view), package: 'chalk', analysis: {
      usageId: 'usage-1', result: { packageName: 'chalk', references: [], truncated: false, scannedFileCount: 1, scannedAt: 'now' },
      cacheExpiresAt: new Date(Date.now() + 60_000).toISOString(), fromCache: false,
    } });
    if (initialPhase === 'error') view.event({ status: 'usage-error', ...usageContext(view), package: 'chalk', error: { code: 'FAILED', message: 'Scan failed.' } });
    view.render();
    assert.equal(requests().length, 1, 'progress, results and errors do not retry themselves');
    view.event(snapshot('refreshing', '5.0.0', 'stale'));
    view.render();
    assert.equal(requests().length, 1, 'a stale dashboard does not request usage');
    view.event({ status: 'loading' });
    assert.equal(requests().length, 1, 'loading does not request usage');
    view.event(snapshot('refreshed'));
    assert.equal(requests().length, 2);
    assert.equal(requests()[1].package, 'chalk');
    assert.equal(manage(view).usage.phase, 'analyzing');
    view.event({ status: 'usage-analyzing', ...usageContext(view), package: 'chalk' });
    view.event({ status: 'usage-error', ...usageContext(view), package: 'other', error: { code: 'FAILED', message: 'Scan failed.' } });
    view.render();
    assert.equal(requests().length, 2, 'unrelated updates and progress cannot duplicate the request');
    view.event(snapshot('another-refresh'));
    assert.equal(requests().length, 3, 'each later clear requests usage again');
  });
}

test('opening Manage during a stale snapshot waits for ready data before requesting usage', t => {
  const view = appHarness(t);
  view.event(snapshot('refreshing', '5.0.0', 'stale'));
  openManage(view);
  assert.equal(view.sent.filter(message => message.type === 'where-used').length, 0);
  view.event(snapshot('ready'));
  assert.equal(view.sent.filter(message => message.type === 'where-used').length, 1);
});

for (const code of ['ANALYSIS_IN_PROGRESS', 'UPGRADE_IN_PROGRESS', 'CANCELLED']) {
  test(`reopening Manage retries ${code} once without retrying errors in the same session`, t => {
    const view = appHarness(t);
    const requests = () => view.sent.filter(message => message.type === 'where-used');
    view.event(snapshot('before'));
    openManage(view);
    view.event({ status: 'usage-error', ...usageContext(view), package: 'chalk', error: { code, message: 'Try again.' } });
    view.render();
    assert.equal(requests().length, 1);
    manage(view).onClose(); view.render();
    openManage(view);
    assert.equal(requests().length, 2);
    assert.equal(manage(view).usage.phase, 'analyzing');
    view.event({ status: 'usage-analyzing', ...usageContext(view), package: 'chalk' });
    view.event({ status: 'usage-error', ...usageContext(view), package: 'chalk', error: { code, message: 'Try again.' } });
    view.render();
    assert.equal(requests().length, 2, 'an error cannot start a request loop');
  });
}

test('reopening Manage binds usage to a fresh dialog session, including completed usage', t => {
  const view = appHarness(t);
  const requests = () => view.sent.filter(message => message.type === 'where-used');
  view.event(snapshot('before'));
  openManage(view);
  manage(view).onClose(); view.render();
  openManage(view);
  assert.equal(requests().length, 2);
  view.event({ status: 'usage-result', ...usageContext(view), package: 'chalk', analysis: {
    usageId: 'usage-1', result: { packageName: 'chalk', references: [], truncated: false, scannedFileCount: 1, scannedAt: 'now' },
    cacheExpiresAt: new Date(Date.now() + 60_000).toISOString(), fromCache: false,
  } });
  manage(view).onClose(); view.render();
  openManage(view);
  assert.equal(requests().length, 3);
  assert.notEqual(requests()[1].sessionId, requests()[2].sessionId);
  assert.equal(manage(view).usage.phase, 'analyzing');
});

test('opening Manage for another package retries its unfinished usage', t => {
  const view = appHarness(t);
  const data = snapshot('before');
  data.data.rows.push({ ...row, name: 'react' });
  view.event(data);
  openManage(view);
  view.find('Dashboard').props.onOpenManage('react'); view.render();
  view.find('Dashboard').props.onOpenManage('chalk'); view.render();
  assert.deepEqual(view.sent.filter(message => message.type === 'where-used').map(message => message.package), ['chalk', 'react', 'chalk']);
});

test('a settled partial-error snapshot still requests missing Manage usage', t => {
  const view = appHarness(t);
  view.event(snapshot('before'));
  openManage(view);
  view.event(snapshot('refreshing', '5.0.0', 'stale'));
  view.event(snapshot('partially-refreshed', '5.0.0', 'partial-error'));
  assert.equal(view.sent.filter(message => message.type === 'where-used').length, 2);
  assert.equal(manage(view).usage.phase, 'analyzing');
});

function usageResult(context, usageId = 'replacement') {
  return { status: 'usage-result', package: 'chalk', ...context, analysis: {
    usageId, result: { packageName: 'chalk', references: [], truncated: false, scannedFileCount: 1, scannedAt: 'now' },
    cacheExpiresAt: new Date(Date.now() + 60_000).toISOString(), fromCache: false,
  } };
}

test('usage supersession keeps Checking usage through dashboard reloads and accepts only the latest generation', t => {
  const view = appHarness(t);
  view.event(snapshot('before')); openManage(view);
  const initial = usageContext(view);
  const first = { ...initial, generation: 1, attemptId: 'replacement-1' };
  const latest = { ...initial, generation: 2, attemptId: 'replacement-2' };
  view.event(usageResult(initial, 'initial'));
  view.event({ status: 'usage-superseded', package: 'chalk', ...first, supersededAttemptId: initial.attemptId });
  assert.equal(manage(view).usage.phase, 'analyzing');
  view.event({ status: 'usage-superseded', package: 'chalk', ...latest, supersededAttemptId: first.attemptId });
  view.event(snapshot('reloading', '5.0.0', 'stale'));
  view.event(snapshot('reloaded'));
  assert.equal(view.sent.filter(m => m.type === 'where-used').length, 1, 'host keeps sole replacement ownership');
  view.event(usageResult(first, 'stale'));
  view.event({ status: 'usage-error', package: 'chalk', ...first, error: { code: 'FAILED', message: 'Old failure.' } });
  view.event({ status: 'usage-superseded', package: 'chalk', ...first, supersededAttemptId: initial.attemptId });
  assert.equal(manage(view).usage.phase, 'analyzing');
  view.event(usageResult(latest));
  assert.equal(manage(view).usage.usageId, 'replacement');
  view.event(usageResult({ ...latest, projectId: 'old-project' }, 'wrong-project'));
  assert.equal(manage(view).usage.usageId, 'replacement');
});

for (const action of ['close', 'change package', 'change project']) {
  test(`replacement replies after ${action} cannot update a newer Manage session`, t => {
    const view = appHarness(t);
    const data = snapshot('before'); data.data.rows.push({ ...row, name: 'react' });
    view.event(data); openManage(view);
    const initial = usageContext(view);
    const replacement = { ...initial, generation: 1, attemptId: 'replacement' };
    view.event({ status: 'usage-superseded', package: 'chalk', ...replacement, supersededAttemptId: initial.attemptId });
    if (action === 'close') {
      manage(view).onClose(); view.render();
      view.event(usageResult(replacement, 'closed'));
      assert.equal(view.find('ManageDependencyModal'), undefined);
    } else if (action === 'change package') {
      view.find('Dashboard').props.onOpenManage('react'); view.render();
    } else {
      const next = snapshot('other-project'); next.data.project = { ...next.data.project, id: 'other-project' };
      view.event(next);
    }
    openManage(view);
    const current = usageContext(view);
    assert.notEqual(current.sessionId, replacement.sessionId);
    view.event({ status: 'usage-superseded', package: 'chalk', ...replacement, generation: 100, supersededAttemptId: initial.attemptId });
    view.event(usageResult(replacement, 'late'));
    view.event({ status: 'usage-error', package: 'chalk', ...replacement, error: { code: 'FAILED', message: 'Late failure.' } });
    assert.equal(manage(view).usage.phase, 'analyzing');
    view.event(usageResult(current, 'current'));
    assert.equal(manage(view).usage.usageId, 'current');
  });
}

test('a delayed supersession cannot take ownership from a fresh explicit usage attempt', t => {
  const view = appHarness(t);
  view.event(snapshot('before')); openManage(view);
  const initial = usageContext(view);
  const replacement = { ...initial, generation: 2, attemptId: 'replacement' };
  view.event({ status: 'usage-superseded', package: 'chalk', ...replacement, supersededAttemptId: initial.attemptId });
  view.event(usageResult(replacement));
  manage(view).onReanalyzeUsage('chalk'); view.render();
  const current = { ...usageContext(view), generation: 2 };
  view.event({ status: 'usage-superseded', package: 'chalk', ...replacement, supersededAttemptId: initial.attemptId });
  view.event(usageResult(replacement, 'late'));
  assert.equal(manage(view).usage.phase, 'analyzing');
  view.event(usageResult(current, 'current'));
  assert.equal(manage(view).usage.usageId, 'current');
});

test('a delayed supersession above a fresh attempt generation floor cannot steal its replies', t => {
  const view = appHarness(t);
  view.event(snapshot('before')); openManage(view);
  const initial = usageContext(view);
  view.event(usageResult(initial, 'initial'));
  const replacement = { ...initial, generation: 1, attemptId: 'delayed-replacement' };
  manage(view).onReanalyzeUsage('chalk'); view.render();
  const current = { ...usageContext(view), generation: 1 };
  view.event({ status: 'usage-superseded', package: 'chalk', ...replacement, supersededAttemptId: initial.attemptId });
  view.event(usageResult(replacement, 'late'));
  assert.equal(manage(view).usage.phase, 'analyzing');
  view.event({ status: 'usage-analyzing', package: 'chalk', ...current });
  view.event(usageResult(current, 'current'));
  assert.equal(manage(view).usage.usageId, 'current');
});

for (const progress of [false, true]) test(`usage display loss after source replacement and Reanalyze ends its live owner with progress ${progress}`, t => {
  const view = appHarness(t);
  view.event(snapshot('before')); openManage(view);
  const initial = usageContext(view);
  view.event(usageResult(initial, 'initial'));
  let previous = initial;
  for (let generation = 1; generation <= 3; generation++) {
    const replacement = { ...initial, generation, attemptId: `replacement-${generation}` };
    view.event({ status: 'usage-superseded', package: 'chalk', ...replacement, supersededAttemptId: previous.attemptId });
    previous = replacement;
  }
  view.event(usageResult(previous));
  manage(view).onReanalyzeUsage('chalk'); view.render();
  const request = view.sent.findLast(message => message.type === 'reanalyze-usage');
  if (progress) view.event({ status: 'usage-analyzing', package: 'chalk', ...usageContext(view), generation: 3 });
  assert.equal(manage(view).usage.phase, 'analyzing');
  view.event(unavailable(request));
  assert.equal(manage(view).usage.phase, 'error');
  assert.equal(manage(view).usage.message, 'Usage display unavailable.');
  assert.equal(view.find('Dashboard').props.actionsDisabled, false);
});

test('an unavailable superseded usage request cannot end its B1 replacement owner', t => {
  const view = appHarness(t);
  view.event(snapshot('before')); openManage(view);
  const request = view.sent.findLast(message => message.type === 'where-used');
  const initial = usageContext(view);
  const replacement = { ...initial, generation: 3, attemptId: 'host-replacement' };
  view.event({ status: 'usage-superseded', package: 'chalk', ...replacement, supersededAttemptId: initial.attemptId });
  view.event(unavailable(request));
  assert.equal(manage(view).usage.phase, 'analyzing');
  view.event(usageResult(replacement));
  assert.equal(manage(view).usage.phase, 'done');
});
