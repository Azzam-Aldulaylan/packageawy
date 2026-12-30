import assert from 'node:assert/strict';
import { mkdtemp, mkdir, realpath, symlink, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { observedWatchPlan } from '../../out/host/observedWatchPlan.js';

/** A user npmrc symlink whose target cannot supply case-policy evidence yet. */
export async function conservativeWatchPlan(t, state = 'empty') {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'packageawy-unknown-case-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const home = path.join(root, 'home'), parent = path.join(root, 'empty');
  await mkdir(home); await mkdir(parent);
  if (state === 'numeric') await writeFile(path.join(parent, '123'), '');
  if (state === 'dangling') await symlink(path.join(root, 'absent'), path.join(parent, 'Broken'));
  const target = path.join(parent, ...(state === 'missing' ? ['missing'] : []), 'npmrc');
  const file = path.join(home, '.npmrc');
  await symlink(target, file);
  const scope = { folderPath: home, homeDir: home, casePolicy: () => 'sensitive' };
  const plan = await observedWatchPlan([{ path: file, kind: 'file', reason: 'registry', operation: 'read', status: 'absent' }], scope);
  assert.equal(plan.complete, true);
  const request = plan.requests.find(request => request.parent === parent);
  assert.ok(request, 'the production planner watches the missing target frontier');
  const event = { kind: 'create', path: path.join(parent, state === 'missing' ? 'MISSING' : 'NPMRC') };
  return { plan, request, event, scope, parent, file };
}
