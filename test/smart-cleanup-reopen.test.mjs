import assert from 'node:assert/strict';
import test from 'node:test';
import { appHarness } from './helpers/app-harness.mjs';

function fixture(t, unused = true) {
  const view = appHarness(t);
  view.event({ status: 'ready', data: {
    rows: ['react'].map(name => ({ name, current: '1.0.0', range: '^1.0.0', wanted: '1.0.0', latest: '1.0.0',
      dev: false, optional: false, advisories: [], worstSeverity: null, upgradeTo: null, upgradeReason: null })),
    generatedAt: 'before', availability: { updates: 'complete', advisories: 'complete', unavailableUpdatePackages: [] },
    project: { id: 'project', label: 'fixture', manifestPath: 'package.json' }, canChangeProject: false,
    extensionVersion: 'test', builtAt: 'test', hygieneFindings: [],
  } });
  const workspace = () => view.find('SmartCleanupWorkspace')?.props;
  const usage = () => view.event({ status: 'cleanup-result', requestId: view.sent.findLast(m => m.type === 'analyze-cleanup').requestId, analyzedAt: new Date().toISOString(), cacheExpiresAt: new Date(Date.now() + 60000).toISOString(),
    findings: unused ? [{ packageName: 'react', kind: 'likely-unused', confidence: 'high', severity: 'info',
      summary: 'No usage found.', evidence: { kind: 'likely-unused', reason: 'No usage found.', scannedFileCount: 1, truncated: false } }] : [],
  });
  const metadata = () => view.event({ status: 'smart-cleanup-metadata-result',
    requestId: view.sent.findLast(m => m.type === 'analyze-smart-cleanup-metadata').requestId,
    findings: [], unavailablePackages: [], capability: { executionSupported: true },
  });
  const finish = () => {
    usage(); metadata();
    if (unused) {
      const impact = view.sent.findLast(m => m.type === 'analyze-removal-impact');
      view.event({ status: 'removal-impact-result', requestId: impact.requestId, packages: ['react'], generatedAt: new Date().toISOString(),
        assessments: [{ packageName: 'react', usageId: 'usage', assessment: { status: 'low-risk', evidence: [] } }],
      });
    }
  };
  const open = () => { view.find('Dashboard').props.onOpenSmartCleanup(); view.render(); };
  return { view, workspace, usage, metadata, finish, open };
}

for (const unused of [true, false]) test(`every reopen waits for host usage even with unused candidates ${unused}`, t => {
  const f = fixture(t, unused);
  f.open(); f.finish();
  assert.equal(f.workspace().state.phase, unused ? 'ready' : 'empty');
  f.workspace().onClose(); f.view.render();
  const before = f.view.sent.length;
  f.open();
  const messages = f.view.sent.slice(before);
  assert.equal(messages.filter(m => m.type === 'analyze-cleanup').length, 1);
  assert.equal(messages.filter(m => m.type === 'analyze-smart-cleanup-metadata').length, 1);
  assert.equal(messages.some(m => m.type === 'analyze-removal-impact'), false);
  assert.equal(f.workspace().state.phase, 'analyzing');
  f.metadata();
  assert.equal(f.workspace().state.phase, 'analyzing', 'previous usage cannot complete a new review');
  assert.equal(f.view.sent.slice(before).some(m => m.type === 'analyze-removal-impact'), false);
  f.finish();
  assert.equal(f.workspace().state.phase, unused ? 'ready' : 'empty');
});

test('Back to Smart Cleanup starts through the host and ignores the previous review findings', t => {
  const f = fixture(t);
  f.open(); f.finish();
  f.workspace().onOpenDependencyReview('react', 'overview'); f.view.render();
  assert.equal(f.workspace(), undefined);
  const manage = f.view.find('ManageDependencyModal').props;
  assert.equal(manage.closeLabel, 'Back to Smart Cleanup');
  const before = f.view.sent.length;
  manage.onClose(); f.view.render();
  assert.equal(f.workspace().state.phase, 'analyzing');
  assert.equal(f.view.sent.slice(before).filter(m => m.type === 'analyze-cleanup').length, 1);
  assert.equal(f.view.sent.slice(before).some(m => m.type === 'analyze-removal-impact'), false);
  f.metadata();
  assert.equal(f.workspace().state.phase, 'analyzing');
  f.view.event({ status: 'cleanup-result', requestId: f.view.sent.findLast(m => m.type === 'analyze-cleanup').requestId, analyzedAt: new Date().toISOString(), cacheExpiresAt: new Date(Date.now() + 60000).toISOString(), findings: [] });
  assert.equal(f.workspace().state.phase, 'empty', 'the new host findings replace the earlier recommendation');
});

for (const route of ['dashboard', 'back']) test(`a late previous removal-impact reply cannot complete a ${route} reopen`, t => {
  const f = fixture(t);
  f.open(); f.finish();
  const old = f.view.sent.findLast(m => m.type === 'analyze-removal-impact');
  if (route === 'dashboard') {
    f.workspace().onClose(); f.view.render(); f.open();
  } else {
    f.workspace().onOpenDependencyReview('react', 'overview'); f.view.render();
    f.view.find('ManageDependencyModal').props.onClose(); f.view.render();
  }
  f.view.event({ status: 'removal-impact-result', requestId: old.requestId, packages: ['react'], generatedAt: new Date().toISOString(),
    assessments: [{ packageName: 'react', usageId: 'old-usage', assessment: { status: 'low-risk', evidence: [] } }],
  });
  f.metadata(); f.usage();
  const current = f.view.sent.findLast(m => m.type === 'analyze-removal-impact');
  assert.notEqual(current.requestId, old.requestId, 'the host must produce new removal impact for the new review');
  assert.equal(f.workspace().state.phase, 'analyzing');
  f.view.event({ status: 'removal-impact-result', requestId: current.requestId, packages: ['react'], generatedAt: new Date().toISOString(),
    assessments: [{ packageName: 'react', usageId: 'new-usage', assessment: { status: 'low-risk', evidence: [] } }],
  });
  assert.equal(f.workspace().state.phase, 'ready');
});

for (const route of ['dashboard', 'back']) for (const currentUnused of [true, false]) {
  test(`delayed previous usage cannot complete a ${route} reopen with current unused ${currentUnused}`, t => {
    const f = fixture(t, currentUnused);
    f.open();
    if (route === 'back') f.finish();
    // Dashboard close can race a host reply already in transit. The back route
    // also has to reject older replies after returning from dependency review.
    const oldId = f.view.sent.findLast(m => m.type === 'analyze-cleanup').requestId;
    if (route === 'dashboard') {
      f.workspace().onClose(); f.view.render(); f.open();
    } else {
      f.workspace().onOpenDependencyReview('react', 'overview'); f.view.render();
      f.view.find('ManageDependencyModal').props.onClose(); f.view.render();
    }
    const currentId = f.view.sent.findLast(m => m.type === 'analyze-cleanup').requestId;
    assert.notEqual(currentId, oldId);
    const before = f.view.sent.length;
    const oldFindings = currentUnused ? [] : [{ packageName: 'react', kind: 'likely-unused', confidence: 'high', severity: 'info',
      summary: 'Old unused finding.', evidence: { kind: 'likely-unused', reason: 'Old unused finding.', scannedFileCount: 1, truncated: false } }];
    for (const requestId of [oldId, undefined]) {
      f.view.event({ status: 'cleanup-analyzing', requestId, scanned: 99, total: 99 });
      f.view.event({ status: 'cleanup-result', requestId, analyzedAt: new Date().toISOString(),
        cacheExpiresAt: new Date(Date.now() + 60000).toISOString(), findings: oldFindings });
      f.view.event({ status: 'cleanup-error', requestId, error: { code: 'CANCELLED', message: 'Old cancellation' } });
    }
    f.view.event({ status: 'cleanup-result', requestId: oldId, analyzedAt: new Date(0).toISOString(),
      cacheExpiresAt: new Date(0).toISOString(), findings: [] });
    f.metadata();
    assert.equal(f.workspace().state.phase, 'analyzing');
    assert.equal(f.workspace().state.analysisSteps.find(s => s.id === 'usage').status, 'running');
    assert.equal(f.view.sent.slice(before).some(m => m.type === 'analyze-removal-impact'), false);
    f.finish();
    assert.equal(f.workspace().state.phase, currentUnused ? 'ready' : 'empty');
    assert.equal(f.view.sent.slice(before).some(m => m.type === 'analyze-removal-impact'), currentUnused);
  });
}
