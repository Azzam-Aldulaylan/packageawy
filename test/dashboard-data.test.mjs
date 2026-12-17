/**
 * BuildPackageRowsResult -> wire shape.
 *
 * Two things matter here: which status a completed run maps to, and that a
 * live FetchError is flattened before it can reach postMessage.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';

import { FetchError } from '../out/core/registry/http.js';
import { buildPackageRows } from '../out/core/pipeline.js';
import { MemoryEtagStore } from '../out/core/registry/versions.js';
import { toDashboardData, toHostToWebviewMessage } from '../out/host/dashboardData.js';
import { isHostToWebviewMessage } from '../out/host/webviewProtocol.js';
import { INFERRED_OUTSIDE_PNPM_WORKSPACE_REASON, OUTSIDE_FOLDER_REASON } from '../out/host/mutationTarget.js';
import { DashboardObservation } from '../out/host/dashboardObservation.js';
import { projectInputs } from '../out/host/projectInputDependencies.js';
import { loadProject } from '../out/host/projectResolution.js';
import { dashboardRender } from './helpers/dashboard-render.mjs';
import { environment, files, manifest, tempDir } from './helpers/mutation-target-fixtures.mjs';
import { panelExactWatch } from './helpers/panel-exact-watch.mjs';

const ROW = {
  name: 'clean-pkg',
  current: '1.0.0',
  wanted: '1.0.1',
  latest: '1.0.1',
  dev: false,
  optional: false,
  range: '^1.0.0',
  advisories: [],
  worstSeverity: null,
  upgradeTo: null,
  upgradeReason: null,
};

const AT = '2026-08-01T12:00:00.000Z';
const PROJECT = { id: 'id:app', label: 'app', manifestPath: 'package.json' };
const CAN_CHANGE_PROJECT = false;
const BUILD_INFO = { extensionVersion: '0.0.1', builtAt: '2026-08-01T09:00:00.000Z' };
const COMPLETE_AVAILABILITY = { updates: 'complete', advisories: 'complete', unavailableUpdatePackages: [] };
const scan = (overrides = {}) => ({ rows: [ROW], availability: COMPLETE_AVAILABILITY, ...overrides });

// ------------------------------------------------------- toDashboardData

test('a clean result carries rows, project info, build info, and nothing else', () => {
  const data = toDashboardData(scan(), PROJECT, CAN_CHANGE_PROJECT, BUILD_INFO, AT);
  assert.deepEqual(data, {
    rows: [ROW],
    availability: COMPLETE_AVAILABILITY,
    generatedAt: AT,
    project: PROJECT,
    canChangeProject: CAN_CHANGE_PROJECT,
    hygieneFindings: [],
    extensionVersion: BUILD_INFO.extensionVersion,
    builtAt: BUILD_INFO.builtAt,
  });
});

test('Yarn and Bun display manifest-only dependencies with guidance for the detected manager', async t => {
  for (const [manager, label] of [['yarn', 'Yarn'], ['bun', 'Bun']]) await t.test(label, async t => {
    const render = dashboardRender(t);
    const root = await tempDir(t);
    await files(root, {
      'package.json': manifest({ dependencies: { 'clean-pkg': '^1.0.0' } }),
      [manager === 'yarn' ? 'yarn.lock' : 'bun.lock']: '',
    });
    const folder = { id: root, name: 'app', path: root };
    const project = await loadProject({
      workspaceFolders: () => [folder], getSetting: (_key, fallback) => fallback, isWorkspaceTrusted: () => true,
      findFiles: async () => [],
    }, { id: 'app', folder, dir: '', manifestPath: 'package.json' });
    assert.equal(project.otherPackageManager, manager);
    const result = await buildPackageRows({
      ...project, lockfileMissing: true, etagStore: new MemoryEtagStore(),
      httpClient: {
        async get() { assert.fail('Unresolved versions must skip update lookups'); },
        async post() { assert.fail('Unresolved versions must skip advisory lookups'); },
      },
    });
    assert.equal(result.rows[0].current, null);
    assert.equal(result.rows[0].latest, null);
    assert.deepEqual(result.rows[0].advisories, []);
    const message = toHostToWebviewMessage({ ...result, packageManager: project.packageManager, lockfileMissing: true },
      { isEmpty: false, isStale: false }, PROJECT, CAN_CHANGE_PROJECT, BUILD_INFO, AT, project);
    assert.ok(isHostToWebviewMessage(message));
    render.replay([message]);
    assert.match(render.text(), /clean-pkg/);
    const guidance = `This project uses ${label}. Packageawy shows its dependencies, and changes are available for npm and pnpm projects.`;
    assert.ok(render.text().includes(guidance));
    assert.doesNotMatch(render.text(), /Showing partial results|package-lock\.json|(?:npm|yarn|bun) install/);
    render.openUpgradeReview();
    assert.ok(render.dialogText().includes(guidance));
    assert.doesNotMatch(render.dialogText(), /No lockfile|Install dependencies|(?:npm|yarn|bun) install/);
  });
});

const lockfileNotice = 'No package-lock.json found.';
const installHint = 'Run npm install, then refresh.';
const workspaceMember = { 'packages/member/package.json': manifest({ dependencies: { 'clean-pkg': '^1.0.0' } }) };

for (const [label, rootManifest, extraFiles, expectedInstall, dir = ''] of [
  ['an empty manifest', {}, {}, false],
  ['a manifest with only a name', { name: 'app' }, {}, false],
  ['empty dependency sections', { dependencies: {}, devDependencies: {}, optionalDependencies: {}, peerDependencies: {} }, {}, false],
  ...['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies'].map(field => [
    field, { [field]: { 'clean-pkg': '^1.0.0' } }, {}, true,
  ]),
  ['an npm workspace root', { workspaces: ['packages/*'] }, workspaceMember, true],
  ['a workspace root declared in pnpm-workspace.yaml', {}, {
    ...workspaceMember,
    'pnpm-workspace.yaml': 'packages:\n  - packages/*\n',
  }, true],
  ['an empty npm workspace member', { workspaces: ['packages/*'] }, {
    'packages/member/package.json': '{}',
    'packages/sibling/package.json': manifest({ dependencies: { 'clean-pkg': '^1.0.0' } }),
  }, true, 'packages/member'],
]) {
  test(`the missing npm lockfile notice for ${label}`, async t => {
    const root = await tempDir(t);
    await files(root, { 'package.json': JSON.stringify(rootManifest), ...extraFiles });
    const folder = { id: root, name: 'app', path: root };
    const project = await loadProject({ getSetting: (_key, fallback) => fallback, isWorkspaceTrusted: () => false },
      { id: 'app', folder, dir, manifestPath: dir === '' ? 'package.json' : `${dir}/package.json` });
    const result = await buildPackageRows({
      ...project, lockfileMissing: true, etagStore: new MemoryEtagStore(),
      httpClient: {
        async get() { assert.fail('The scan must skip update lookups without a lockfile'); },
        async post() { assert.fail('The scan must skip advisory lookups without a lockfile'); },
      },
    });
    const message = toHostToWebviewMessage({ ...result, packageManager: project.packageManager, lockfileMissing: true },
      { isEmpty: result.rows.length === 0, isStale: false }, PROJECT, CAN_CHANGE_PROJECT, BUILD_INFO, AT, project);
    assert.ok(isHostToWebviewMessage(message));
    const render = dashboardRender(t);
    render.replay([message]);
    const pageText = render.text();
    assert.equal(pageText.includes(`Showing partial results: ${lockfileNotice}`), expectedInstall);
    assert.equal(pageText.includes(installHint), expectedInstall);
    if (!expectedInstall) {
      assert.doesNotMatch(pageText, /Showing partial results/);
      assert.ok(pageText.includes('No dependencies found'));
      assert.ok(pageText.includes("This project doesn't declare any dependencies yet."));
    }
  });
}

for (const [layout, workspace] of [
  ['standalone', {}],
  ['workspace member', { 'pnpm-workspace.yaml': 'packages:\n  - packages/*\n' }],
  ['uncertain membership', { 'pnpm-workspace.yaml': 'packages: [\n' }],
]) test(`the missing pnpm lockfile notice for an empty project with ${layout} and lockfile disabled`, async t => {
  const root = await tempDir(t);
  const dir = 'packages/member';
  const manifestPath = `${dir}/package.json`;
  await files(root, {
    ...workspace,
    [manifestPath]: JSON.stringify({ packageManager: 'pnpm@10.0.0' }),
    [`${dir}/.npmrc`]: 'lockfile=false\n',
  });
  const project = await loadProject({ getSetting: (_key, fallback) => fallback, isWorkspaceTrusted: () => false },
    { id: 'app', folder: { id: root, name: 'app', path: root }, dir, manifestPath }, undefined, await environment(t));
  assert.equal(project.mutationTarget.ok, false);
  assert.equal(project.mutationTarget.refusal.code, 'LOCKFILE_UNDETERMINED');
  assert.equal(project.omitLockfileInstallHint, layout === 'standalone' ? true : undefined);
  const result = await buildPackageRows({
    ...project, lockfileMissing: true, etagStore: new MemoryEtagStore(),
    httpClient: {
      async get() { assert.fail('The scan must skip update lookups without a lockfile'); },
      async post() { assert.fail('The scan must skip advisory lookups without a lockfile'); },
    },
  });
  const message = toHostToWebviewMessage({ ...result, packageManager: 'pnpm', lockfileMissing: true },
    { isEmpty: true, isStale: false }, PROJECT, CAN_CHANGE_PROJECT, BUILD_INFO, AT, project);
  const render = dashboardRender(t);
  render.replay([message]);
  if (layout === 'standalone') assert.doesNotMatch(render.text(), /Showing partial results|Run pnpm install/);
  else assert.match(render.text(), /Showing partial results: No pnpm-lock.yaml found. Run pnpm install, then refresh\./);
});

test('a FetchError is flattened to a plain code/message pair', () => {
  // A FetchError does not survive structured cloning with its prototype, and
  // its internals are not the webview's business either.
  const error = new FetchError('REGISTRY_5XX', 'server error 503: https://registry.npmjs.org', 503);
  const data = toDashboardData(
    scan({
      availability: { updates: 'complete', advisories: 'unavailable', unavailableUpdatePackages: [] },
      advisoriesError: error,
    }),
    PROJECT,
    CAN_CHANGE_PROJECT,
    BUILD_INFO,
    AT
  );

  assert.deepEqual(data.advisoriesError, {
    code: 'REGISTRY_5XX',
    message: 'Vulnerability data could not be loaded (REGISTRY_5XX).',
  });
  assert.doesNotMatch(JSON.stringify(data.advisoriesError), /https?:/, 'raw messages can carry registry URLs');
  assert.equal(data.advisoriesError instanceof Error, false, 'no Error instance crosses the boundary');
  assert.deepEqual(Object.keys(data.advisoriesError), ['code', 'message'], 'status is not leaked');
  assert.deepEqual(JSON.parse(JSON.stringify(data)), data, 'the whole payload is JSON-safe');
});

test('auditUnavailable is copied only when actually true', () => {
  assert.equal(
    toDashboardData(scan({ auditUnavailable: true }), PROJECT, CAN_CHANGE_PROJECT, BUILD_INFO, AT)
      .auditUnavailable,
    true
  );
  assert.equal(
    toDashboardData(scan(), PROJECT, CAN_CHANGE_PROJECT, BUILD_INFO, AT).auditUnavailable,
    undefined
  );
});

test('the audit reason travels with the flag, and a missing reason reads as a generic failure', () => {
  const timedOut = toDashboardData(
    scan({ auditUnavailable: true, auditUnavailableReason: 'timeout' }),
    PROJECT, CAN_CHANGE_PROJECT, BUILD_INFO, AT
  );
  assert.equal(timedOut.auditUnavailableReason, 'timeout');
  const legacy = toDashboardData(scan({ auditUnavailable: true }), PROJECT, CAN_CHANGE_PROJECT, BUILD_INFO, AT);
  assert.equal(legacy.auditUnavailableReason, 'failed');
  // A reason without the flag is not a failure to report.
  const healthy = toDashboardData(scan({ auditUnavailableReason: 'timeout' }), PROJECT, CAN_CHANGE_PROJECT, BUILD_INFO, AT);
  assert.equal(healthy.auditUnavailableReason, undefined);
});

test('package manager and lockfile evidence are carried for the banner wording', () => {
  const data = toDashboardData(
    scan({ packageManager: 'pnpm', lockfileMissing: true }),
    PROJECT, CAN_CHANGE_PROJECT, BUILD_INFO, AT
  );
  assert.equal(data.packageManager, 'pnpm');
  assert.equal(data.lockfileMissing, true);
  const present = toDashboardData(scan({ packageManager: 'npm', lockfileMissing: false }), PROJECT, CAN_CHANGE_PROJECT, BUILD_INFO, AT);
  assert.equal(present.lockfileMissing, undefined);
  assert.equal(
    isHostToWebviewMessage({ status: 'partial-error', data: { ...data, auditUnavailable: true, auditUnavailableReason: 'no-lockfile' } }),
    true
  );
});

for (const [packageManager, lockfile] of [['npm', 'package-lock.json'], ['pnpm', 'pnpm-lock.yaml']]) {
  test(`the ${packageManager} member dashboard gives one workspace instruction for partial results`, t => {
    const render = dashboardRender(t);
    const result = scan({
      rows: [{ ...ROW, current: null, unresolvable: 'no-lockfile' }],
      packageManager, lockfileMissing: true,
      availability: { ...COMPLETE_AVAILABILITY, advisories: 'partial' },
    });
    const source = { mutationTarget: { ok: false, refusal: { code: 'OUTSIDE_FOLDER', reason: OUTSIDE_FOLDER_REASON, workspacePackageManager: packageManager } } };
    const map = (snapshot, changeSource, isStale = false) =>
      toHostToWebviewMessage(snapshot, { isEmpty: false, isStale }, PROJECT, CAN_CHANGE_PROJECT, BUILD_INFO, AT, changeSource);

    const message = map(result, source);
    assert.equal(message.data.workspaceRootOutsideFolder, packageManager);
    assert.equal(isHostToWebviewMessage(message), true);
    render.replay([message]);
    const instruction = 'Open the workspace root to check installed versions and which changes are available.';
    assert.ok(render.text().includes(`No lockfile data is available in the opened folder. Dependency changes are unavailable. ${instruction}`));
    assert.equal(render.text().match(/Open the (?:npm |pnpm )?workspace root/g)?.length, 1);
    assert.doesNotMatch(render.text(), /install, then refresh/);

    const partial = map(scan({ packageManager, availability: result.availability }), source);
    render.replay([partial]);
    assert.ok(render.text().includes(`Vulnerability data is incomplete. Dependency changes are unavailable. ${instruction}`));
    assert.equal(render.text().match(/Open the (?:npm |pnpm )?workspace root/g)?.length, 1);
    assert.doesNotMatch(render.text(), /install, then refresh/);

    const present = map(scan({ packageManager }), source);
    render.replay([present]);
    assert.ok(render.text().includes(OUTSIDE_FOLDER_REASON));
    assert.equal(render.text().match(/Open the workspace root/g)?.length, 1);

    const cached = map(result, { ...source, mutationTarget: { ok: false, refusal: { code: 'PATH_ESCAPES', reason: OUTSIDE_FOLDER_REASON } } }, true);
    assert.equal(Object.hasOwn(cached.data, 'workspaceRootOutsideFolder'), false);
    assert.equal(isHostToWebviewMessage(cached), true);
    render.replay([cached]);
    assert.ok(render.text().includes(`No ${lockfile} found. Run ${packageManager} install, then refresh.`));
    assert.ok(render.text().includes(OUTSIDE_FOLDER_REASON));
  });
}

test('an undeclared pnpm member opened alone gets workspace wording and watches membership', async t => {
  const root = await tempDir(t);
  const member = path.join(root, 'packages/app');
  const workspace = path.join(root, 'pnpm-workspace.yaml');
  await files(root, {
    'package.json': manifest({ private: true }),
    'packages/app/package.json': manifest({ dependencies: { lodash: '^4.17.0', '@ws/lib': 'workspace:*' } }),
    'packages/lib/package.json': manifest({ name: '@ws/lib', dependencies: { lodash: '^4.17.0' } }),
    'pnpm-workspace.yaml': 'packages:\n  - packages/*\n',
    'pnpm-lock.yaml': await readFile(new URL('./fixtures/pnpm-lock-v9-workspace.yaml', import.meta.url), 'utf8'),
  });
  const candidate = { id: 'app', folder: { id: 'app', name: 'app', path: member }, dir: '', manifestPath: 'package.json' };
  const watches = [];
  const accepted = [];
  const platform = { getSetting: (_key, fallback) => fallback, isWorkspaceTrusted: () => false, watchExactFiles: panelExactWatch(watches) };
  const observation = new DashboardObservation({ platform, accepted: (...event) => accepted.push(event), refresh() {}, note() {},
    scope: () => ({ folderPath: member, homeDir: homedir(), casePolicy: () => 'sensitive' }) });
  t.after(() => observation.dispose());
  const load = () => observation.read(candidate, () => loadProject(platform, candidate), () => {}, () => true);
  const project = await load();
  assert.deepEqual(project, await loadProject(platform, candidate, undefined, undefined, true));
  assert.equal(project.mutationTarget.ok, false);
  assert.deepEqual(project.mutationTarget.refusal, {
    code: 'OUTSIDE_FOLDER', reason: INFERRED_OUTSIDE_PNPM_WORKSPACE_REASON, workspacePackageManager: 'pnpm',
  });
  assert.equal(project.packageManager, 'npm');
  assert.equal(project.lockfilePath, null);
  const inputs = projectInputs(project);
  assert.ok(inputs.some(input => input.path === workspace && input.status === 'read'));
  assert.ok(inputs.some(input => input.path === path.join(member, 'pnpm-workspace.yaml') && input.status === 'absent'));
  assert.ok(inputs.some(input => input.path === path.join(root, 'packages/pnpm-workspace.yaml') && input.status === 'absent'));
  assert.ok(inputs.some(input => input.path === path.join(root, 'package.json') && input.status === 'read'));
  assert.ok(inputs.some(input => input.path === root && input.reason === 'structure' &&
    input.operation === 'search' && input.status === 'present'));
  assert.deepEqual(inputs.filter(input => input.path === path.join(root, 'pnpm-lock.yaml')).map(({ operation, status }) => [operation, status]), [
    ['lstat', 'present'],
  ]);
  for (const file of [workspace, path.join(root, 'packages/pnpm-workspace.yaml'), path.join(member, 'pnpm-workspace.yaml'),
    path.join(root, 'package.json'), path.join(root, 'pnpm-lock.yaml')]) {
    assert.ok(watches.some(watch => watch.request.files.includes(file)), `${file} is watched`);
  }

  const render = dashboardRender(t);
  const display = loaded => render.replay([toHostToWebviewMessage(scan({
    rows: [{ ...ROW, name: 'lodash', current: null, wanted: null, latest: null, unresolvable: 'no-lockfile' }],
    packageManager: loaded.packageManager, lockfileMissing: loaded.lockfilePath === null,
    availability: { ...COMPLETE_AVAILABILITY, advisories: 'partial' },
  }), { isEmpty: false, isStale: false }, PROJECT, CAN_CHANGE_PROJECT, BUILD_INFO, AT, loaded)]);
  display(project);
  assert.match(render.text(), /No lockfile data is available in the opened folder\. Dependency changes are unavailable\. Open the workspace root to check installed versions and which changes are available\./);
  assert.doesNotMatch(render.text(), /install, then refresh/i);
  render.openUpgradeReview();
  assert.match(render.dialogText(), /The installed version is unknown\. Open the workspace root to check installed versions and which changes are available\./);
  assert.doesNotMatch(render.dialogText(), /Install dependencies/);

  await writeFile(workspace, 'packages:\n  - packages/lib\n');
  for (const watch of watches) watch.listener(workspace);
  assert.deepEqual(accepted, [['app', 'configuration', false]]);
  const excluded = await load();
  assert.equal(excluded.packageManager, 'npm');
  assert.equal(excluded.mutationTarget.identity, JSON.stringify(['target', 'npm', member, path.join(member, 'package-lock.json'), '.']));
  display(excluded);
  assert.match(render.text(), /Run npm install, then refresh/);
});

test('generatedAt defaults to now when not supplied', () => {
  const before = Date.now();
  const { generatedAt } = toDashboardData(scan({ rows: [] }), PROJECT, CAN_CHANGE_PROJECT, BUILD_INFO);
  assert.ok(Date.parse(generatedAt) >= before, 'a fresh timestamp is stamped on');
});

test('project, canChangeProject, and buildInfo are carried through exactly as given', () => {
  const multiProject = { id: 'id:api: packages/api', label: 'api: packages/api', manifestPath: 'packages/api/package.json' };
  const data = toDashboardData(scan(), multiProject, true, BUILD_INFO, AT);
  assert.deepEqual(data.project, multiProject);
  assert.equal(data.canChangeProject, true);
  assert.equal(data.extensionVersion, BUILD_INFO.extensionVersion);
  assert.equal(data.builtAt, BUILD_INFO.builtAt);
});

// -------------------------------------------------- toHostToWebviewMessage

const map = (result, options) => toHostToWebviewMessage(result, options, PROJECT, CAN_CHANGE_PROJECT, BUILD_INFO, AT);

test('a complete result is ready', () => {
  const message = map(scan(), { isEmpty: false, isStale: false });
  assert.equal(message.status, 'ready');
  assert.deepEqual(message.data.rows, [ROW]);
});

test('zero rows is empty, ahead of every other signal', () => {
  // An empty table has no degraded column to warn about.
  const message = map(
    scan({
      rows: [],
      availability: { updates: 'complete', advisories: 'unavailable', unavailableUpdatePackages: [] },
      advisoriesError: new FetchError('NETWORK', 'offline'),
      auditUnavailable: true,
    }),
    { isEmpty: true, isStale: true }
  );
  assert.equal(message.status, 'empty');
});

test('a stale replay outranks a partial-error banner', () => {
  // "This is old" changes how every column should be read, not just one.
  const message = map(
    scan({ auditUnavailable: true }),
    { isEmpty: false, isStale: true }
  );
  assert.equal(message.status, 'stale');
  assert.equal(message.data.auditUnavailable, true, 'the degraded flag still travels');
});

test('a failed advisory fetch is a partial error', () => {
  const message = map(
    scan({
      availability: { updates: 'complete', advisories: 'unavailable', unavailableUpdatePackages: [] },
      advisoriesError: new FetchError('RATE_LIMITED', 'rate limited', 429),
    }),
    { isEmpty: false, isStale: false }
  );
  assert.equal(message.status, 'partial-error');
  assert.equal(message.data.advisoriesError.code, 'RATE_LIMITED');
});

test('an unavailable audit is a partial error on its own', () => {
  const message = map(scan({ auditUnavailable: true }), { isEmpty: false, isStale: false });
  assert.equal(message.status, 'partial-error');
});

test('partial update resolution is a partial error even when advisories are complete', () => {
  const message = map(
    scan({
      availability: {
        updates: 'partial',
        advisories: 'complete',
        unavailableUpdatePackages: ['clean-pkg'],
      },
    }),
    { isEmpty: false, isStale: false }
  );
  assert.equal(message.status, 'partial-error');
  assert.deepEqual(message.data.availability.unavailableUpdatePackages, ['clean-pkg']);
});

test('every mapped message passes the guard the webview applies', () => {
  const results = [
    [scan(), { isEmpty: false, isStale: false }],
    [scan({ rows: [] }), { isEmpty: true, isStale: false }],
    [scan(), { isEmpty: false, isStale: true }],
    [scan({ auditUnavailable: true }), { isEmpty: false, isStale: false }],
    [
      scan({
        availability: { updates: 'complete', advisories: 'unavailable', unavailableUpdatePackages: [] },
        advisoriesError: new FetchError('NETWORK', 'offline'),
      }),
      { isEmpty: false, isStale: false },
    ],
  ];
  for (const [result, options] of results) {
    assert.equal(isHostToWebviewMessage(map(result, options)), true);
  }
});
