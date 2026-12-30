const assert = require('node:assert/strict');
const { mkdir, readFile, rename, rm, symlink, writeFile } = require('node:fs/promises');
const { homedir } = require('node:os');
const path = require('node:path');
const { globalAgent } = require('node:https');
const { rootCertificates } = require('node:tls');
const vscode = require('vscode');
const { waitFor, terminalEvents, fatalEvents, lastSequence, assertSnapshotRendered, dispatchAfterRevalidation, bounded } = require('./extension-host-helpers.cjs');
const { lockText, names } = require('./outside-fixture.cjs');

async function atomic(file, text) {
  const temp = `${file}.replacement`;
  await writeFile(temp, text);
  await rename(temp, file);
}

function knownGeneratedAt(snapshot, sequence) {
  return new Set(snapshot.messages.filter(event => event.sequence <= sequence)
    .map(event => event.message.data?.generatedAt).filter(value => value !== undefined));
}

function reloadEvents(snapshot, sequence) {
  const seen = knownGeneratedAt(snapshot, sequence);
  // Count each new timestamp once and ignore terminal or stale copies seen before the boundary.
  return terminalEvents(snapshot, sequence).filter(event => {
    const generatedAt = event.message.data?.generatedAt;
    if (generatedAt === undefined || seen.has(generatedAt)) return false;
    seen.add(generatedAt);
    return true;
  });
}

function describeDashboard(error, snapshot) {
  const { messages, ...state } = snapshot;
  error.message += ` Dashboard state: ${JSON.stringify(state)}. Recent messages: ${JSON.stringify(messages.slice(-25).map(({ direction, message }) =>
    [direction, message.type ?? message.status, message.pending ?? null]))}`;
  return error;
}

async function run() {
  const fixture = JSON.parse(await readFile(process.env.PACKAGEAWY_OUTSIDE_FIXTURE, 'utf8'));
  // Older Electron hosts ignore NODE_EXTRA_CA_CERTS. Trust the fixture CA in this test process.
  globalAgent.options.ca = [...rootCertificates, await readFile(fixture.certificatePath, 'utf8')];
  process.env.HOME = fixture.home;
  process.env.USERPROFILE = fixture.home;
  // VS Code can replace the inherited PATH with the login shell's PATH during launch.
  process.env.PATH = [fixture.bin, ...(process.env.PATH ?? '').split(path.delimiter).filter(dir => dir && dir !== fixture.bin)].join(path.delimiter);
  const { manager, workspace, project, home, defaultRegistry, scopedRegistry } = fixture;
  assert.equal(path.resolve(homedir()), path.resolve(home), 'The host must read the fake home');
  console.log(`${manager}: VS Code ${vscode.version} extension host now has HOME and USERPROFILE pointing to the fake home`);
  const extension = vscode.extensions.all.find(candidate => candidate.packageJSON.name === 'packageawy');
  assert.ok(extension, 'Packageawy was not loaded');
  assert.equal(extension.isActive, false, 'Packageawy must not activate before the host home is set');
  // The fresh profile has no restored webview and the suite has not invoked commands or views.
  // --disable-extensions keeps the development extension enabled, so defer its workspaceContains event.
  await rename(path.join(workspace, 'package.json.fixture'), path.join(workspace, 'package.json'));
  await rename(path.join(project, 'package.json.fixture'), path.join(project, 'package.json'));
  const api = await bounded(extension.activate(), 'Extension activation timed out');
  assert.ok(api?.dashboard);
  const manifest = vscode.Uri.file(path.join(project, 'package.json'));
  await bounded(vscode.commands.executeCommand('packageawy.openPackageJson', manifest), 'Opening the fixture dashboard timed out');
  const initial = await waitFor(() => {
    const snapshot = api.dashboard.snapshot();
    assert.deepEqual(fatalEvents(snapshot), [], 'Initial outside fixture scan reported a fatal error');
    return terminalEvents(snapshot).at(-1);
  }, 'Initial outside fixture scan').catch(error => { throw describeDashboard(error, api.dashboard.snapshot()); });
  await assertSnapshotRendered(api, initial);
  assert.equal(api.dashboard.snapshot().selectedManifestPath, 'workspace/members/app/package.json');
  const row = (data, name = names[0]) => data.rows.find(candidate => candidate.name === name);
  function versions(data, regular, scoped = regular) {
    assert.equal(row(data)?.latest, regular);
    assert.equal(row(data, names[1])?.latest, scoped);
  }
  versions(initial.message.data, '2.0.0');
  assert.equal(row(initial.message.data).current, '1.0.0');
  assert.equal(initial.message.data.readOnlyReason, undefined);

  function hostIdle(snapshot) {
    const outbound = snapshot.messages.filter(event => event.direction === 'outbound');
    const display = outbound.findLast(event => ['loading', 'stale', 'scan-progress',
      'ready', 'empty', 'partial-error', 'fatal-error', 'refresh-failed'].includes(event.message.status));
    return !snapshot.observationPending &&
      ['ready', 'empty', 'partial-error'].includes(display?.message.status);
  }

  async function settle(description, sequence = lastSequence(api.dashboard.snapshot())) {
    let cursor = sequence;
    let idleSince;
    return waitFor(() => {
      const snapshot = api.dashboard.snapshot();
      assert.equal(fatalEvents(snapshot, sequence).length, 0, `${description} emitted a fatal error`);
      const activity = snapshot.messages.some(event => event.sequence > cursor && event.direction === 'outbound' &&
        ['loading', 'stale', 'scan-progress', 'watch-observation', 'ready', 'empty', 'partial-error'].includes(event.message.status));
      cursor = lastSequence(snapshot);
      if (!hostIdle(snapshot)) idleSince = undefined;
      else if (activity || idleSince === undefined) idleSince = Date.now();
      // Observe idle across native debounce and more than one host observation interval.
      return idleSince !== undefined && Date.now() - idleSince >= 2500 && snapshot;
    }, description, 90_000).catch(error => { throw describeDashboard(error, api.dashboard.snapshot()); });
  }

  async function quiet(sequence, expected, description) {
    const snapshot = await settle(description, sequence);
    const messages = snapshot.messages.filter(event => event.sequence > sequence);
    const detail = `${description}. Dashboard messages (sequence, direction, type, status, generatedAt): ${JSON.stringify(
      messages.map(({ sequence, direction, message }) =>
        [sequence, direction, message.type ?? null, message.status ?? null, message.data?.generatedAt ?? message.generatedAt ?? null]))}`;
    assert.equal(reloadEvents(snapshot, sequence).length, expected, detail);
  }

  await settle('Initial outside fixture must settle');

  async function change(description, write, accepted) {
    const before = lastSequence(api.dashboard.snapshot());
    const previous = terminalEvents(api.dashboard.snapshot()).at(-1)?.message.data.generatedAt;
    const started = performance.now();
    await write();
    let lastData;
    const event = await waitFor(() => {
      const snapshot = api.dashboard.snapshot();
      assert.equal(fatalEvents(snapshot, before).length, 0, `${description} emitted a fatal error`);
      return terminalEvents(snapshot, before).findLast(candidate => {
        lastData = candidate.message.data;
        return lastData.generatedAt !== previous && accepted(lastData);
      });
    }, `${description} did not reach its visible outcome`);
    console.log(`${manager}: ${description}: ${(performance.now() - started).toFixed(0)} ms from write to accepted reload`);
    assert.ok(event.message.data, JSON.stringify(lastData));
    await assertSnapshotRendered(api, event);
    const settled = await settle(`${description} must settle`, before);
    const final = terminalEvents(settled).at(-1);
    assert.ok(accepted(final.message.data), `${description} lost its visible outcome`);
    await assertSnapshotRendered(api, final);
    return final.message.data;
  }

  const peerKey = manager === 'pnpm' ? 'strict-peer-dependencies' : 'strict-peer-deps';
  const homeRc = path.join(home, '.npmrc');
  const rootRc = path.join(workspace, '.npmrc');
  const registryIs = (regular, scoped = regular) => data => row(data)?.latest === regular && row(data, names[1])?.latest === scoped;
  await change('home registry atomic replacement', () => atomic(homeRc, `registry=${scopedRegistry}\n`), registryIs('3.0.0'));
  await change('scoped registry added at lock root', () => writeFile(rootRc, `@outside:registry=${defaultRegistry}\n`), registryIs('3.0.0', '2.0.0'));
  await change('scoped registry removed at lock root', () => writeFile(rootRc, ''), registryIs('3.0.0'));

  let request = 0;
  async function analysis() {
    const requestId = `outside-upgrade-${++request}`;
    const outcome = await dispatchAfterRevalidation(api,
      { type: 'upgrade', package: names[0], target: '2.0.0', requestId },
      message => message.status === 'upgrade-analysis' && message.requestId === requestId);
    assert.ok(outcome.result, `Upgrade analysis missing: ${JSON.stringify(outcome.observed)}`);
    return outcome.result.message.analysis;
  }
  async function peerAdvice(expected) {
    const result = await analysis();
    try {
      const finding = result.compatibility.findings.find(item => item.kind === 'peer-missing' && item.requirement?.name === 'outside-peer');
      assert.ok(finding, `Missing fixture peer advice: ${JSON.stringify(result.compatibility)}`);
      assert.equal(finding.status, expected);
    } finally {
      await bounded(api.dashboard.dispatch({ type: 'cancel-upgrade', analysisId: result.analysisId }), 'Cancelling the fixture review timed out');
    }
  }
  await peerAdvice('warning');
  async function changePeerPolicy(enabled, expected) {
    const open = await analysis();
    const before = lastSequence(api.dashboard.snapshot());
    try {
      await change(`strict peer advice ${enabled ? 'enabled' : 'disabled'}`,
        () => writeFile(rootRc, enabled ? `${peerKey}=true\n` : ''), registryIs('3.0.0'));
      await waitFor(() => api.dashboard.snapshot().messages.find(event => event.sequence > before &&
        event.message.status === 'upgrade-analysis-stale' && event.message.analysisId === open.analysisId),
      'The policy edit did not automatically invalidate the displayed peer advice');
    } finally {
      await bounded(api.dashboard.dispatch({ type: 'cancel-upgrade', analysisId: open.analysisId }), 'Cancelling outdated peer advice timed out');
    }
    await peerAdvice(expected);
  }
  await changePeerPolicy(true, 'conflict');
  await changePeerPolicy(false, 'warning');

  const membership = path.join(workspace, manager === 'npm' ? 'package.json' : 'pnpm-workspace.yaml');
  const membershipText = await readFile(membership, 'utf8');
  const excluded = manager === 'npm'
    ? JSON.stringify({ ...JSON.parse(membershipText), workspaces: ['other/*'] })
    : "packages:\n  - 'other/*'\n";
  await change('ancestor membership removed atomically', () => atomic(membership, excluded), data => manager === 'npm'
    ? row(data)?.current === null && row(data)?.unresolvable === 'no-lockfile' && data.lockfileMissing === true
    : /lockfile/i.test(data.readOnlyReason ?? ''));
  await change('ancestor membership restored atomically', () => atomic(membership, membershipText), data =>
    row(data)?.current === '1.0.0' && data.readOnlyReason === undefined);

  if (manager === 'pnpm') {
    const yml = path.join(workspace, 'pnpm-workspace.yml');
    await change('workspace yml appears', () => writeFile(yml, "packages:\n  - 'members/*'\n"), data => /lockfile/i.test(data.readOnlyReason ?? ''));
    await change('workspace yml disappears', () => rm(yml), data => data.readOnlyReason === undefined);
    const pnpmfile = path.join(workspace, '.pnpmfile.cjs');
    await change('pnpmfile appears', () => writeFile(pnpmfile, 'module.exports = {};\n'), data => /pnpmfile/i.test(data.readOnlyReason ?? ''));
    await change('pnpmfile disappears', () => rm(pnpmfile), data => data.readOnlyReason === undefined);
  }

  const lock = path.join(workspace, manager === 'npm' ? 'package-lock.json' : 'pnpm-lock.yaml');
  const manifests = [
    ['', JSON.parse(await readFile(path.join(workspace, 'package.json'), 'utf8'))],
    ['members/app', JSON.parse(await readFile(path.join(project, 'package.json'), 'utf8'))],
  ];
  await change('shared ancestor lockfile replaced atomically', () => atomic(lock, lockText(manager, manifests, '1.1.0')), data => row(data)?.current === '1.1.0');
  await change('shared ancestor lockfile restored', () => writeFile(lock, lockText(manager, manifests, '1.0.0')), data => row(data)?.current === '1.0.0');

  const first = path.join(fixture.root, 'registry first.npmrc');
  const second = path.join(fixture.root, 'registry second.npmrc');
  await writeFile(first, `registry=${defaultRegistry}\n`);
  await writeFile(second, `registry=${scopedRegistry}\n`);
  let symlinksAvailable = true;
  const probeLink = path.join(fixture.root, 'symlink privilege probe');
  try {
    await symlink(first, probeLink, 'file');
    await rm(probeLink);
  } catch (error) {
    if (process.platform !== 'win32' || !['EPERM', 'EACCES', 'ENOTSUP'].includes(error.code)) throw error;
    symlinksAvailable = false;
    console.log(`${manager}: SKIP linked config parents and symlink retarget because Windows file symlinks need privileges (${error.code})`);
  }
  if (symlinksAvailable) {
    await change('home registry restored before linked config', () => atomic(homeRc, `registry=${defaultRegistry}\n`), registryIs('2.0.0'));
    const parents = path.join(fixture.root, 'outside config parents');
    const nested = path.join(parents, 'nested');
    const deepest = path.join(nested, 'deepest');
    const outsideRc = path.join(deepest, 'registry.npmrc');
    await mkdir(deepest, { recursive: true });
    await writeFile(outsideRc, `registry=${scopedRegistry}\n`);
    await change('lock root config links to an outside file', async () => {
      await symlink(outsideRc, `${rootRc}.link`, 'file');
      await rename(`${rootRc}.link`, rootRc);
    }, registryIs('3.0.0'));
    // These folders are neither boundaries nor ancestors of the opened folder or home.
    await change('outside config parents disappear', () => rename(parents, `${parents} away`), registryIs('2.0.0'));
    await change('outside config first parent returns', () => mkdir(parents), registryIs('2.0.0'));
    await change('outside config nested parent returns', () => mkdir(nested), registryIs('2.0.0'));
    await change('outside config deepest parent returns', () => mkdir(deepest), registryIs('2.0.0'));
    await change('outside config registry returns', () => writeFile(outsideRc, `registry=${scopedRegistry}\n`), registryIs('3.0.0'));
    await change('linked lock root config removed', () => rm(rootRc), registryIs('2.0.0'));
    await change('home registry changed before symlink replacement', () => atomic(homeRc, `registry=${scopedRegistry}\n`), registryIs('3.0.0'));
    await change('home npmrc becomes a symlink', async () => {
      await symlink(first, `${homeRc}.link`, 'file');
      await rename(`${homeRc}.link`, homeRc);
    }, registryIs('2.0.0'));
    await change('home npmrc symlink retargeted', async () => {
      await symlink(second, `${homeRc}.link`, 'file');
      await rename(`${homeRc}.link`, homeRc);
    }, registryIs('3.0.0'));
  }

  await change('literal spaces and glob characters in watched path', () => writeFile(rootRc, `@outside:registry=${defaultRegistry}\n`), data => row(data, names[1])?.latest === '2.0.0');
  const beforeChurn = lastSequence(api.dashboard.snapshot());
  const churnStarted = performance.now();
  for (let index = 0; index < 2000; index += 1) {
    const directory = index % 2 ? home : workspace;
    await writeFile(path.join(directory, `unrelated ${index}.txt`), `${index}`);
  }
  await quiet(beforeChurn, 0, '2000 unrelated sibling writes must cause zero reloads');
  console.log(`${manager}: 2000 unrelated writes: ${(performance.now() - churnStarted).toFixed(0)} ms, zero reloads`);
  const beforeSave = lastSequence(api.dashboard.snapshot());
  await change('unchanged content save', async () => writeFile(rootRc, await readFile(rootRc)), data => row(data, names[1])?.latest === '2.0.0');
  const saved = await settle('An unchanged content save must stop reloading', beforeSave);
  assert.ok(reloadEvents(saved, beforeSave).length >= 1, 'An unchanged content save must produce a new accepted result');
  assert.equal(row(terminalEvents(saved).at(-1).message.data, names[1])?.latest, '2.0.0');

  // Use a real dashboard mutation and the resolver-selected fixture toolchain.
  await change('mutation registry restored', () => writeFile(rootRc, `registry=${defaultRegistry}\n`), registryIs('2.0.0'));
  const reviewed = await analysis();
  assert.notEqual(reviewed.compatibility.status, 'conflict', `The fixture upgrade must be executable. ${JSON.stringify(
    reviewed.compatibility.resolverVerification ?? reviewed.compatibility.findings)}`);
  await writeFile(fixture.gate, 'hold the install');
  const beforeUpgrade = api.dashboard.snapshot();
  const beforeMutation = lastSequence(beforeUpgrade);
  const upgrading = bounded(api.dashboard.dispatch({ type: 'confirm-upgrade', analysisId: reviewed.analysisId }), 'Mutation dispatch timed out');
  upgrading.catch(() => {});
  try {
    await waitFor(async () => readFile(fixture.entered).then(() => true, () => false), 'Fixture install did not enter the active mutation');
    await waitFor(() => api.dashboard.snapshot().messages.find(event => event.sequence > beforeMutation &&
      event.message.status === 'stale'), 'The upgrade manifest event did not reach the dashboard');
    let cursor = beforeMutation;
    let settledSince = Date.now();
    await waitFor(() => {
      const snapshot = api.dashboard.snapshot();
      const reloads = reloadEvents(snapshot, cursor);
      const activity = snapshot.messages.filter(event => event.sequence > cursor &&
        (['stale', 'loading', 'watch-observation'].includes(event.message.status) ||
          reloads.includes(event)));
      if (activity.length > 0) settledSince = Date.now();
      cursor = lastSequence(snapshot);
      return !snapshot.observationPending && Date.now() - settledSince >= 2500;
    }, 'Earlier mutation events did not drain before the config edit');
    assert.equal(JSON.parse(await readFile(path.join(project, 'package.json'), 'utf8')).dependencies[names[0]], '2.0.0');
    const started = performance.now();
    const beforeConfig = api.dashboard.snapshot().sourceEventGeneration;
    // The installer remains held and writes nothing between this baseline and the config acknowledgement.
    await writeFile(rootRc, `registry=${scopedRegistry}\n`);
    await waitFor(() => api.dashboard.snapshot().sourceEventGeneration > beforeConfig,
      'The config edit did not reach the dashboard while install was held');
    assert.equal(await readFile(fixture.release, 'utf8').catch(() => null), null, 'The install must still be held');
    await writeFile(fixture.release, 'finish install');
    const result = await waitFor(() => api.dashboard.snapshot().messages.find(event =>
      event.sequence > beforeMutation && event.message.status === 'upgrade-result'), 'Mutation did not finish');
    assert.equal(result.message.result.install, 'succeeded');
    assert.equal(result.message.result.application, 'applied');
    const restored = await waitFor(() => terminalEvents(api.dashboard.snapshot(), result.sequence).findLast(event =>
      row(event.message.data)?.latest === '3.0.0' && row(event.message.data)?.current === '2.0.0'), 'Config change during mutation was lost');
    await assertSnapshotRendered(api, restored);
    console.log(`${manager}: config during active mutation: ${(performance.now() - started).toFixed(0)} ms from write to accepted reload`);
    await upgrading;
    const settled = await settle('The dashboard must settle after the upgrade', beforeMutation);
    await assertSnapshotRendered(api, terminalEvents(settled).at(-1));
    const initial = terminalEvents(beforeUpgrade).at(-1);
    const messages = [initial, ...settled.messages.filter(event => event.direction === 'outbound' && event.sequence > beforeMutation)];
    const replay = messages.map(({ message: { delivery, sessionEpoch, ...message } }) => message);
    await writeFile(fixture.replayPath, JSON.stringify(replay));
  } finally {
    await writeFile(fixture.release, 'release on failure');
    await upgrading;
  }
  await bounded(vscode.commands.executeCommand('workbench.action.closeActiveEditor'), 'Closing the fixture dashboard timed out');
}

module.exports = { run };
