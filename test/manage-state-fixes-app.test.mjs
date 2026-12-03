import assert from 'node:assert/strict';
import test from 'node:test';
import { appHarness } from './helpers/app-harness.mjs';
import { selectUpgradeTargets } from '../out/core/upgrade/targets.js';

const row = { name: 'chalk', current: '4.1.2', range: '^4.1.2', wanted: '5.0.0', latest: '5.0.0',
  dev: false, optional: false, advisories: [], worstSeverity: null, upgradeTo: '5.0.0', upgradeReason: 'update' };
const snapshot = (generatedAt, upgradeTo = '5.0.0', status = 'ready') => ({ status, data: {
  rows: [{ ...row, upgradeTo, upgradeReason: upgradeTo === null ? null : 'update' }], generatedAt,
  availability: { updates: 'complete', advisories: 'complete', unavailableUpdatePackages: [] },
  project: { id: 'project', label: 'fixture', manifestPath: 'package.json' }, canChangeProject: false,
  extensionVersion: 'test', builtAt: 'test', hygieneFindings: [],
} });
const manage = view => view.find('ManageDependencyModal').props;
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
    if (initialPhase === 'done') view.event({ status: 'usage-result', package: 'chalk', analysis: {
      usageId: 'usage-1', result: { packageName: 'chalk', references: [], truncated: false, scannedFileCount: 1, scannedAt: 'now' },
      cacheExpiresAt: new Date(Date.now() + 60_000).toISOString(), fromCache: false,
    } });
    if (initialPhase === 'error') view.event({ status: 'usage-error', package: 'chalk', error: { code: 'FAILED', message: 'Scan failed.' } });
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
    view.event({ status: 'usage-analyzing', package: 'chalk' });
    view.event({ status: 'usage-error', package: 'other', error: { code: 'FAILED', message: 'Scan failed.' } });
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
    view.event({ status: 'usage-error', package: 'chalk', error: { code, message: 'Try again.' } });
    view.render();
    assert.equal(requests().length, 1);
    manage(view).onClose(); view.render();
    openManage(view);
    assert.equal(requests().length, 2);
    assert.equal(manage(view).usage.phase, 'analyzing');
    view.event({ status: 'usage-analyzing', package: 'chalk' });
    view.event({ status: 'usage-error', package: 'chalk', error: { code, message: 'Try again.' } });
    view.render();
    assert.equal(requests().length, 2, 'an error cannot start a request loop');
  });
}

test('reopening Manage retries leftover analyzing usage but reuses done usage', t => {
  const view = appHarness(t);
  const requests = () => view.sent.filter(message => message.type === 'where-used');
  view.event(snapshot('before'));
  openManage(view);
  manage(view).onClose(); view.render();
  openManage(view);
  assert.equal(requests().length, 2);
  view.event({ status: 'usage-result', package: 'chalk', analysis: {
    usageId: 'usage-1', result: { packageName: 'chalk', references: [], truncated: false, scannedFileCount: 1, scannedAt: 'now' },
    cacheExpiresAt: new Date(Date.now() + 60_000).toISOString(), fromCache: false,
  } });
  manage(view).onClose(); view.render();
  openManage(view);
  assert.equal(requests().length, 2);
  assert.equal(manage(view).usage.phase, 'done');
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
