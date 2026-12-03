import assert from 'node:assert/strict';
import test from 'node:test';
import path from 'node:path';
import * as fs from 'node:fs/promises';
import { proofProject } from './helpers/outside-config.mjs';
import { makeCoordinator, MANIFEST, lockfile, review, blocker } from './helpers/removal-project.mjs';
import { UsageAnalysisCoordinator, USAGE_CACHE_TTL_MS } from '../out/host/usage/usageCoordinator.js';
import { OutsideConfigProof, retainOutsideConfigProof, outsideConfigProofs } from '../out/host/usage/outsideConfigProof.js';
import { RpcPlatform } from '../out/host/platform/rpc/rpcPlatform.js';
import { RpcWebviewChannel } from '../out/host/platform/rpc/rpcWebviewChannel.js';

async function fixture(t, hostKind = 'vscode') {
  const f = await proofProject(t); if (!f) return null;
  const project = { root: f.root, manifestPath: path.join(f.root, 'package.json'), lockfilePath: path.join(f.root, 'package-lock.json') };
  await f.put(project.manifestPath, MANIFEST); await f.put(project.lockfilePath, lockfile(true));
  let usage;
  const change = makeCoordinator(project, { smartCleanupRemovalEvidence: (id, names) => usage.smartCleanupRemovalEvidence(id, names) });
  change.coordinator.session.invocationResolver = () => ({ executable: 'node', prefixArgs: ['npm.js'], version: '10.0.0' });
  const controller = { root: f.root, upgradeSource: await change.read(), lastResultRows: () => [{ name: 'left-pad' }, { name: 'react' }] };
  const messages = [], requests = [], listeners = new Map();
  const state = { selected: change.coordinator.options.getSelectedProject(), disposed: false, lookup: undefined };
  const client = {
    onNotification: (method, callback) => listeners.set(method, callback),
    sendNotification: (method, params) => { if (method === 'webview/postMessage') messages.push(params.message); },
    sendRequest: async (method, params) => {
      requests.push({ method, params });
      if (method === 'files/find') return f.platform.findFiles(params);
      if (method === 'process/start') { assert.fail('stale cleanup must not dispatch install through RPC'); }
      return null;
    },
  };
  const rpc = hostKind === 'jetbrains' ? new RpcPlatform(client, {
    workspaceFolders: [state.selected.folder], isWorkspaceTrusted: true, settings: {}, workspaceState: {}, globalState: {},
  }) : undefined;
  const channel = rpc ? new RpcWebviewChannel(client) : { postMessage: message => messages.push(message) };
  usage = new UsageAnalysisCoordinator({ platform: rpc ?? f.platform, sink: channel,
    ensureController: () => state.lookup?.() ?? Promise.resolve(controller),
    getSelectedProject: () => state.selected, isDisposed: () => state.disposed,
  });
  if (rpc) {
    change.coordinator.options.platform = rpc;
    change.coordinator.options.sink = { postMessage: message => { change.messages.push(message); channel.postMessage(message); } };
  }
  t.after(() => { usage.dispose(); rpc?.dispose(); });
  const impact = async (id = 'impact') => usage.handleAnalyzeRemovalImpact({ requestId: id, packages: ['react'] });
  return { ...f, discoveryState: f.state, change, usage, controller, messages, requests, state, project, impact };
}

for (const host of ['vscode', 'jetbrains']) {
  test(`${host} confirmation rejects a no-event outside edit before dependency writes`, async t => {
    const f = await fixture(t, host); if (!f) return;
    await f.impact();
    const analysisId = await review(f.change);
    await f.put(f.config, '{"compilerOptions":[]}');
    await f.change.coordinator.handleConfirmRemove({ analysisId });
    assert.equal(f.change.messages.at(-1).error.code, 'STALE_ANALYSIS');
    assert.deepEqual(f.change.commands, []);
    assert.equal(await fs.readFile(f.project.manifestPath, 'utf8'), MANIFEST);
    assert.equal(await fs.readFile(f.project.lockfilePath, 'utf8'), lockfile(true));
    assert.equal(f.change.coordinator.isBusy(), false);
    assert.equal(f.requests.some(r => r.method === 'process/start'), false);
  });

  for (const boundary of ['journal preparation', 'journal save', 'snapshotting']) test(`${host} no-event edit during ${boundary} settles as not-started with no recovery block`, async t => {
    const f = await fixture(t, host); if (!f) return;
    await f.impact(); const analysisId = await review(f.change);
    const original = f.change.coordinator.reserveMutation.bind(f.change.coordinator);
    let handle, edited = false;
    f.change.coordinator.reserveMutation = (...args) => {
      handle = original(...args);
      const begin = handle.beginMutation.bind(handle);
      handle.beginMutation = async target => {
        const preparing = begin(target);
        if (boundary === 'journal preparation') {
          await f.put(f.config, '{"compilerOptions":[]}'); edited = true;
        }
        const ok = await preparing;
        if (boundary === 'journal save') {
          const save = handle.journal.save.bind(handle.journal);
          handle.journal.save = async (...args) => {
            await save(...args);
            if (!edited) { await f.put(f.config, '{"compilerOptions":[]}'); edited = true; }
          };
        }
        if (boundary === 'snapshotting') {
          const adapter = handle.journal.adapter.bind(handle.journal);
          handle.journal.adapter = () => {
            const files = adapter(), read = files.read.bind(files);
            return { ...files, read: async file => {
              const bytes = await read(file);
              if (!edited) { await f.put(f.config, '{"compilerOptions":[]}'); edited = true; }
              return bytes;
            } };
          };
        }
        return ok;
      };
      return handle;
    };
    await f.change.coordinator.handleConfirmRemove({ analysisId });
    assert.equal(edited, true);
    assert.equal(f.change.messages.at(-1).error.code, 'STALE_ANALYSIS');
    assert.equal(handle.result, 'not-started');
    assert.equal(handle.state, 'completed');
    assert.equal(f.change.coordinator.isBusy(), false);
    assert.deepEqual(f.change.commands, []);
    assert.equal(f.requests.some(r => r.method === 'process/start'), false);
    assert.equal(await fs.readFile(f.project.manifestPath, 'utf8'), MANIFEST);
    assert.equal(await fs.readFile(f.project.lockfilePath, 'utf8'), lockfile(true));
    await assert.rejects(fs.stat(handle.journal.storage.folder), { code: 'ENOENT' });
    const retry = makeCoordinator(f.project);
    assert.ok(await review(retry), 'a later review is not blocked by recovery or reservation ownership');
  });

  test(`${host} selection independently refuses a no-event outside edit`, async t => {
    const f = await fixture(t, host); if (!f) return;
    await f.impact();
    await f.put(f.config, '{"compilerOptions":[]}');
    await f.change.coordinator.handleAnalyzeSmartCleanupRemove({ requestId: 'cleanup', removalRequestId: 'impact', packages: ['react'] });
    assert.equal(f.change.messages.at(-1).error.code, 'STALE_ANALYSIS');
    assert.equal(f.change.messages.some(m => m.status === 'remove-analysis'), false);
  });

  test(`${host} warm cleanup reuses usage with its original analysis time and earliest expiry`, async t => {
    const f = await fixture(t, host); if (!f) return;
    assert.equal(await f.usage.handleAnalyzeCleanup(), true);
    const before = f.messages.at(-1);
    const count = f.discoveryState.discoveries;
    const scanCount = f.usage.analysisState.getComplete('project', ['left-pad', 'react'], f.usage.identityFor(f.controller, f.state.selected));
    const timestamps = [...scanCount].map(([name, entry]) => [name, entry.cachedAt]);
    assert.equal(await f.usage.handleAnalyzeCleanup(), true);
    const after = f.messages.at(-1);
    assert.equal(after.status, 'cleanup-result');
    assert.equal(after.analyzedAt, before.analyzedAt);
    assert.equal(after.cacheExpiresAt, before.cacheExpiresAt);
    const reused = f.usage.analysisState.getComplete('project', ['left-pad', 'react'], f.usage.identityFor(f.controller, f.state.selected));
    assert.deepEqual([...reused].map(([name, entry]) => [name, entry.cachedAt]), timestamps);
    assert.equal(f.discoveryState.discoveries, count);
    assert.equal(f.messages.filter(m => m.status === 'cleanup-result').length, 2);
  });

  test(`${host} reopening recomputes outside changes even when there were zero unused candidates`, async t => {
    const f = await fixture(t, host); if (!f) return;
    await f.put(path.join(f.root, 'src/main.js'), 'import "react"; import "left-pad";');
    assert.equal(await f.usage.handleAnalyzeCleanup(), true);
    assert.deepEqual(f.messages.at(-1).findings, []);
    const before = f.usage.analysisState.generation('project');
    await f.put(f.config, '{"compilerOptions":[]}');
    assert.equal(await f.usage.handleAnalyzeCleanup(), true);
    assert.equal(f.usage.analysisState.generation('project'), before + 1);
    assert.deepEqual(f.messages.at(-1).findings, []);
  });
}

for (const boundary of ['cleanup', 'impact']) for (const change of ['cancel', 'project', 'dispose', 'generation']) {
  test(`${change} while ${boundary} validates a cached proof cannot publish the cached result`, async t => {
    const f = await fixture(t); if (!f) return;
    await f.usage.handleAnalyzeCleanup();
    const identity = f.usage.identityFor(f.controller, f.state.selected);
    const cached = f.usage.analysisState.getComplete('project', ['left-pad', 'react'], identity);
    const gate = blocker();
    const proof = new OutsideConfigProof(async () => { await gate.wait(); return true; });
    for (const entry of cached.values()) retainOutsideConfigProof(entry.result, proof);
    const before = f.messages.length;
    const pending = boundary === 'cleanup' ? f.usage.handleAnalyzeCleanup() : f.impact();
    await gate.arrived;
    if (change === 'cancel') boundary === 'cleanup' ? f.usage.handleCancel() : f.usage.handleCancelRemovalImpact({ requestId: 'impact' });
    if (change === 'project') f.state.selected = { ...f.state.selected, id: 'other' };
    if (change === 'dispose') f.usage.dispose();
    if (change === 'generation') f.usage.invalidateProjectSource('project');
    gate.release(); await pending;
    const published = f.messages.slice(before).filter(m => m.status === 'removal-impact-result' ||
      (m.status === 'cleanup-result' && Date.parse(m.cacheExpiresAt) > Date.now()));
    assert.deepEqual(published, []);
  });
}

test('mixed cached scans validate every exact retained proof and never substitute the latest proof', async t => {
  const f = await fixture(t); if (!f) return;
  await f.usage.handleWhereUsed({ package: 'react' });
  const old = f.usage.analysisState.get('project', 'react', f.usage.identityFor(f.controller, f.state.selected));
  await f.usage.handleWhereUsed({ package: 'left-pad' });
  const newer = f.usage.analysisState.get('project', 'left-pad', f.usage.identityFor(f.controller, f.state.selected));
  assert.notEqual(outsideConfigProofs([old.result])[0], outsideConfigProofs([newer.result])[0]);
  const validated = [];
  retainOutsideConfigProof(old.result, new OutsideConfigProof(async () => { validated.push('old'); return true; }));
  retainOutsideConfigProof(newer.result, new OutsideConfigProof(async () => { validated.push('new'); return true; }));
  await f.usage.handleAnalyzeCleanup();
  assert.deepEqual(validated.sort(), ['new', 'old']);
  await f.usage.handleAnalyzeRemovalImpact({ requestId: 'mixed', packages: ['left-pad', 'react'] });
  const guard = f.usage.smartCleanupRemovalEvidence('mixed', ['react']);
  validated.length = 0;
  assert.equal(await guard.revalidate(), true);
  assert.deepEqual(validated.sort(), ['new', 'old']);
});

test('expired usage is scanned again, while forced background refresh still bypasses reuse', async t => {
  const f = await fixture(t); if (!f) return;
  await f.usage.handleAnalyzeCleanup();
  const identity = f.usage.identityFor(f.controller, f.state.selected);
  const cached = f.usage.analysisState.getComplete('project', ['left-pad', 'react'], identity);
  const oldProof = outsideConfigProofs([...cached.values()].map(entry => entry.result))[0];
  for (const entry of cached.values()) entry.cachedAt -= USAGE_CACHE_TTL_MS;
  await f.usage.handleAnalyzeCleanup();
  const fresh = f.usage.analysisState.getComplete('project', ['left-pad', 'react'], identity);
  assert.notEqual(outsideConfigProofs([...fresh.values()].map(entry => entry.result))[0], oldProof);
  const freshTime = fresh.get('react').cachedAt;
  await f.usage.requestBackgroundUsageRefresh({ force: true });
  assert.ok(f.usage.analysisState.get('project', 'react', identity).cachedAt >= freshTime);
  assert.notEqual(outsideConfigProofs([f.usage.analysisState.get('project', 'react', identity).result])[0], outsideConfigProofs([fresh.get('react').result])[0]);
});

test('persistent injected scan uncertainty publishes visible incomplete findings without an automatic rescan', async t => {
  const f = await fixture(t); if (!f) return;
  await f.put(path.join(f.root, 'src/main.js'), 'import "react";');
  f.usage.options.outsideConfigFileSystem = { ...fs, open: async (file, ...args) => {
    if (file === f.config) throw Object.assign(new Error('injected'), { code: 'EIO' });
    return fs.open(file, ...args);
  } };
  assert.equal(await f.usage.handleAnalyzeCleanup(), true);
  const finding = f.messages.at(-1).findings.find(finding => finding.packageName === 'left-pad');
  assert.equal(finding.confidence, 'low');
  assert.equal(finding.evidence.truncated, true);
  assert.match(finding.evidence.reason, /linked.*outside/);
  const discoveries = f.discoveryState.discoveries;
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.discoveryState.discoveries, discoveries, 'no automatic scan follows incomplete coverage');
  assert.equal(f.messages.some(m => m.error?.code === 'STALE_ANALYSIS'), false);
  await f.impact();
  const result = f.messages.at(-1);
  assert.equal(result.status, 'removal-impact-result');
  assert.equal(result.assessments[0].assessment.status, 'review', 'known references still permit deliberate review');
  const retained = f.usage.analysisState.get('project', 'react', f.usage.identityFor(f.controller, f.state.selected));
  assert.match(retained.result.coverageReasons.join(' '), /linked.*outside/);
  const guard = f.usage.smartCleanupRemovalEvidence('impact', ['react']);
  assert.ok(guard);
  assert.equal(await guard.revalidate(), true, 'persistent uncertainty does not ask for repeated analysis');
});

test('a joined removal scan and background cleanup retain the same exact proof', async t => {
  const f = await fixture(t); if (!f) return;
  const gate = blocker(), read = f.platform.readFile;
  f.platform.readFile = async file => {
    if (file.endsWith('main.js')) await gate.wait();
    return read(file);
  };
  const background = f.usage.handleAnalyzeCleanup({ background: true });
  await gate.arrived;
  const scan = f.usage.activeScan;
  const removal = f.impact();
  while (!f.usage.foregroundOperations.isClaimed()) await new Promise(resolve => setImmediate(resolve));
  gate.release();
  await Promise.all([background, removal]);
  const results = await scan.promise;
  assert.deepEqual(f.usage.visibleRemovalImpact.proofs, outsideConfigProofs(results.values()));
  const cached = f.usage.analysisState.get('project', 'react', scan.identity);
  assert.equal(cached.result, results.get('react'));
});

for (const boundary of ['selection', 'confirmation']) for (const change of ['cancel', 'project', 'dispose', 'generation']) {
  test(`${change} while ${boundary} awaits proof validation cannot start a removal`, async t => {
    const f = await fixture(t); if (!f) return;
    await f.impact();
    const analysisId = boundary === 'confirmation' ? await review(f.change) : null;
    const gate = blocker();
    f.usage.visibleRemovalImpact.proofs = [new OutsideConfigProof(async () => { await gate.wait(); return true; })];
    const pending = boundary === 'selection'
      ? f.change.coordinator.handleAnalyzeSmartCleanupRemove({ requestId: 'cleanup', removalRequestId: 'impact', packages: ['react'] })
      : f.change.coordinator.handleConfirmRemove({ analysisId });
    await gate.arrived;
    const before = f.change.messages.length;
    if (change === 'cancel') await f.change.coordinator.handleCancelRemove({ analysisId, requestId: 'cleanup' });
    if (change === 'project') f.state.selected = { ...f.state.selected, id: 'other' };
    if (change === 'dispose') { f.state.disposed = true; f.change.coordinator.options.isDisposed = () => true; }
    if (change === 'generation') f.usage.invalidateProjectSource('project');
    gate.release(); await pending;
    assert.deepEqual(f.change.commands, []);
    assert.equal(await fs.readFile(f.project.manifestPath, 'utf8'), MANIFEST);
    assert.equal(f.change.messages.slice(before).some(m => m.status === 'remove-analysis'), false);
    assert.equal(f.change.coordinator.isBusy(), false);
  });
}

for (const request of ['cleanup', 'impact']) for (const change of ['project', 'generation', 'dispose']) {
  test(`${request} ignores a ${change} change during controller lookup`, async t => {
    const f = await fixture(t); if (!f) return;
    const gate = blocker();
    f.state.lookup = async () => { await gate.wait(); return f.controller; };
    const pending = request === 'cleanup' ? f.usage.handleAnalyzeCleanup() : f.impact();
    await gate.arrived;
    if (change === 'project') f.state.selected = { ...f.state.selected, id: 'other' };
    if (change === 'generation') f.usage.invalidateProjectSource('project');
    if (change === 'dispose') f.usage.dispose();
    gate.release(); await pending;
    assert.equal(f.discoveryState.discoveries, 0);
    assert.equal(f.messages.some(m => m.status === 'cleanup-result' || m.status === 'removal-impact-result'), false);
  });
}

test('VS Code changing capped config subsets publish incomplete cleanup without scheduling stale retries', async t => {
  const f = await fixture(t); if (!f) return;
  const find = f.platform.findFiles;
  const all = Array.from({ length: 600 }, (_, i) => path.join(f.root, `tsconfig.${i}.json`));
  let discoveries = 0;
  f.platform.findFiles = async (query, token) => {
    if (query.include !== '**/{tsconfig,jsconfig}*.json') return find(query, token);
    const offset = 103 * discoveries++;
    return Array.from({ length: 501 }, (_, i) => all[(197 * i + offset) % 600]);
  };
  assert.equal(await f.usage.handleAnalyzeCleanup({ requestId: 'review' }), true);
  const result = f.messages.at(-1);
  assert.equal(result.status, 'cleanup-result');
  assert.equal(result.requestId, 'review');
  assert.ok(result.findings.length > 0);
  assert.ok(result.findings.every(finding => finding.confidence === 'low' && finding.evidence.truncated));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(discoveries, 2, 'one capture and one validation; no automatic stale retry');
  assert.equal(f.messages.some(m => m.error?.code === 'STALE_ANALYSIS'), false);
});
