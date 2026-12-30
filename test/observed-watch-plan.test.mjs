import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, realpath, writeFile, rm, lstat, readFile } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { observedWatchPlan } from '../out/host/observedWatchPlan.js';
import { exactFileWatchMatcher } from '../out/host/platform/exactFileWatchMatcher.js';
import { conservativeWatchPlan } from './helpers/conservative-watch-plan.mjs';

test('the production planner resolves naming policy asynchronously before returning exact watches', async t => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'packageawy-case-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const project = path.join(root, 'project'); await mkdir(project);
  const file = path.join(project, 'Config.npmrc'); await writeFile(file, 'registry=https://registry.npmjs.org');
  const scope = { folderPath: root, homeDir: root, casePolicy: () => 'sensitive' };
  const plan = await observedWatchPlan([{ path: file, kind: 'file', reason: 'registry', operation: 'read', status: 'read' }], scope);
  assert.equal(plan.complete, true);
  const alternate = path.join(project, 'config.npmrc');
  const insensitive = await lstat(alternate).then(() => true, () => false);
  assert.equal(scope.casePolicy(project), insensitive ? 'insensitive' : 'sensitive');
  const request = plan.requests.find(request => request.parent === project);
  assert.equal(exactFileWatchMatcher(request)({ kind: 'change', path: alternate }), insensitive);
});

for (const state of ['empty', 'missing', 'numeric', 'dangling']) {
  test(`production planning conservatively matches a symlink's absent target in a ${state} directory`, async t => {
    const { plan, request, event, scope, parent, file } = await conservativeWatchPlan(t, state);
    assert.ok(plan.requests.some(request => exactFileWatchMatcher(request)(event)), 'no relevant creation event is lost');
    assert.equal(scope.casePolicy(parent), 'insensitive', 'unproven naming stays conservative');
    assert.equal(scope.casePolicy(path.join(parent, 'missing')), 'insensitive', 'uninspected directories stay conservative too');
    assert.equal(request.caseSensitivityBySegment.at(-1), 'insensitive');
    assert.equal(exactFileWatchMatcher(request)({ kind: 'create', path: event.path + '-unrelated' }), false);
    if (state === 'empty') {
      // On an insensitive filesystem this reproduces the missed-event case.
      await writeFile(event.path, 'strict-peer-deps=true');
      const insensitive = await lstat(path.join(parent, 'npmrc')).then(() => true, () => false);
      if (insensitive) assert.equal(await readFile(file, 'utf8'), 'strict-peer-deps=true');
    }
  });
}
