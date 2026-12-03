import assert from 'node:assert/strict';
import { test } from 'node:test';

import { RestoreFileError, runUpgradeTransaction } from '../out/host/upgradeTransaction.js';

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function present(text) {
  return { exists: true, contents: encoder.encode(text) };
}

const missing = () => ({ exists: false });

function clone(state) {
  return state.exists
    ? { exists: true, contents: Uint8Array.from(state.contents) }
    : { exists: false };
}

function statesEqual(left, right) {
  if (left.exists !== right.exists) return false;
  if (!left.exists || !right.exists) return true;
  return Buffer.from(left.contents).equals(Buffer.from(right.contents));
}

class MemoryFiles {
  constructor(entries) {
    this.states = new Map(Object.entries(entries).map(([path, state]) => [path, clone(state)]));
    this.readFailures = new Map();
    this.casFailures = new Map();
    this.casCalls = [];
    this.onRead = undefined;
    this.onCompareAndSwap = undefined;
    this.onCompareAndSwapSuccess = undefined;
  }

  async read(path) {
    this.onRead?.(path);
    const failure = this.readFailures.get(path);
    if (failure !== undefined) throw failure;
    return clone(this.states.get(path) ?? missing());
  }

  async compareAndSwap(path, expected, replacement) {
    this.casCalls.push({ path, expected: clone(expected), replacement: clone(replacement) });
    this.onCompareAndSwap?.(path, expected, replacement);
    const failure = this.casFailures.get(path);
    if (failure !== undefined) throw failure;
    const current = this.states.get(path) ?? missing();
    if (!statesEqual(current, expected)) return 'conflict';
    this.states.set(path, clone(replacement));
    this.onCompareAndSwapSuccess?.(path, expected, replacement);
    return 'restored';
  }

  set(path, state) {
    this.states.set(path, clone(state));
  }

  text(path) {
    const state = this.states.get(path) ?? missing();
    return state.exists ? decoder.decode(state.contents) : null;
  }
}

function successfulInstall(run) {
  return {
    execute: async () => {
      await run();
      return { status: 'succeeded', exitCode: 0 };
    },
  };
}

function passedVerification(run = () => {}) {
  return {
    verify: async () => {
      await run();
      return { status: 'passed', checks: [{ id: 'typecheck', status: 'passed' }] };
    },
  };
}

function failedVerification(run = () => {}) {
  return {
    verify: async () => {
      await run();
      return {
        status: 'failed',
        checks: [{ id: 'test', status: 'failed', message: 'tests failed' }],
        message: 'One verification check failed.',
      };
    },
  };
}

const manifestPath = '/workspace/package.json';
const lockfilePath = '/workspace/package-lock.json';

for (const installStatus of ['succeeded', 'failed']) {
  for (const [edit, state] of [
    ['valid edit', present('{"name":"edited"}\n')],
    ['malformed JSON', present('{"name":')],
    ['deleted manifest', missing()],
  ]) test(`unchanged manifest preserves ${edit} during a ${installStatus} install and blocks all restores`, async () => {
    const files = new MemoryFiles({ [manifestPath]: present('{}\n'), [lockfilePath]: present('lock-before') });
    let verified = false;
    let guarded = false;
    const result = await runUpgradeTransaction({
      allowlistedPaths: [manifestPath, lockfilePath],
      unchangedPaths: [manifestPath],
      files,
      fileStages: [{ path: lockfilePath, expectedContents: encoder.encode('lock-before'), contents: encoder.encode('lock-staged') }],
      install: { async execute() {
        files.set(manifestPath, state);
        files.set(lockfilePath, present('lock-current'));
        return installStatus === 'succeeded' ? { status: 'succeeded' } : { status: 'failed', code: 'INSTALL_FAILED', message: 'Install failed.' };
      } },
      verifier: failedVerification(() => { verified = true; }),
      beforeRestore: async () => { guarded = true; return null; },
    });
    assert.equal(result.completion, 'incomplete');
    assert.equal(result.rollback.status, 'conflict');
    assert.deepEqual(result.rollback.files.map(({ path, status }) => ({ path, status })), [{ path: manifestPath, status: 'conflict' }]);
    assert.ok(statesEqual(await files.read(manifestPath), state));
    assert.equal(files.text(lockfilePath), 'lock-current');
    assert.deepEqual(files.casCalls.map(({ path }) => path), [lockfilePath], 'only the initial lockfile stage wrote a file');
    assert.equal(verified, installStatus === 'succeeded');
    assert.equal(guarded, false);
  });
}

test('unchanged manifest without an edit and a failed exact-lock install restores both snapshots', async () => {
  const files = new MemoryFiles({ [manifestPath]: present('{}\n'), [lockfilePath]: present('lock-before') });
  const result = await runUpgradeTransaction({
    allowlistedPaths: [manifestPath, lockfilePath], unchangedPaths: [manifestPath], files,
    fileStages: [{ path: lockfilePath, expectedContents: encoder.encode('lock-before'), contents: encoder.encode('lock-staged') }],
    install: { async execute() {
      files.set(lockfilePath, present('lock-current'));
      return { status: 'failed', code: 'INSTALL_FAILED', message: 'Install failed.' };
    } },
  });
  assert.equal(result.completion, 'rolled-back');
  assert.equal(result.rollback.status, 'succeeded');
  assert.equal(files.text(manifestPath), '{}\n');
  assert.equal(files.text(lockfilePath), 'lock-before');
  assert.deepEqual(files.casCalls.map(({ path }) => path), [lockfilePath, manifestPath, lockfilePath]);
  assert.ok(statesEqual(files.casCalls[1].expected, files.casCalls[1].replacement), 'manifest restoration is byte-identical');
});

test('cancellation after exact staging restores only staged files even with unchanged paths', async () => {
  const files = new MemoryFiles({ [manifestPath]: present('{}\n'), [lockfilePath]: present('lock-before') });
  const abort = new AbortController();
  files.onCompareAndSwapSuccess = () => {
    files.onCompareAndSwapSuccess = undefined;
    files.set(manifestPath, present('user edit'));
    abort.abort();
  };
  const result = await runUpgradeTransaction({
    allowlistedPaths: [manifestPath, lockfilePath], unchangedPaths: [manifestPath], files, signal: abort.signal,
    fileStages: [{ path: lockfilePath, expectedContents: encoder.encode('lock-before'), contents: encoder.encode('lock-staged') }],
    install: { execute: () => assert.fail('install must not start') },
  });
  assert.equal(result.completion, 'rolled-back');
  assert.equal(result.reason, 'cancelled');
  assert.equal(result.install.status, 'not-run');
  assert.deepEqual(result.rollback.files, [{ path: lockfilePath, status: 'restored' }]);
  assert.equal(files.text(manifestPath), 'user edit');
  assert.equal(files.text(lockfilePath), 'lock-before');
  assert.deepEqual(files.casCalls.map(({ path }) => path), [lockfilePath, lockfilePath]);
});

for (const invalid of ['not allowlisted', 'manifest stage', 'exact file stage']) {
  test(`unchanged path that is ${invalid} refuses the transaction before any reads or writes`, async () => {
    const files = new MemoryFiles({ [manifestPath]: present('before') });
    files.onRead = () => assert.fail('invalid options must be refused before snapshot');
    const stage = { path: manifestPath, expectedContents: encoder.encode('before'), contents: encoder.encode('staged') };
    const result = await runUpgradeTransaction({
      allowlistedPaths: invalid === 'not allowlisted' ? [lockfilePath] : [manifestPath],
      unchangedPaths: [manifestPath], files,
      ...(invalid === 'manifest stage' ? { manifestStage: stage } : {}),
      ...(invalid === 'exact file stage' ? { fileStages: [stage] } : {}),
      install: { execute: () => assert.fail('install must not start') },
    });
    assert.equal(result.completion, 'not-started');
    assert.equal(result.snapshot.status, 'failed');
    assert.equal(result.snapshot.path, manifestPath);
    assert.match(result.snapshot.message, invalid === 'not allowlisted' ? /not allowlisted/ : /must not be staged/);
    assert.equal(result.install.status, 'not-run');
    assert.equal(result.rollback.status, 'not-needed');
    assert.equal(files.casCalls.length, 0);
  });
}

test('ordinary manifest upgrade still captures and restores an unstaged lockfile without unchanged paths', async () => {
  const files = new MemoryFiles({ [manifestPath]: present('manifest-before'), [lockfilePath]: present('lock-before') });
  const result = await runUpgradeTransaction({
    allowlistedPaths: [manifestPath, lockfilePath], files,
    manifestStage: { path: manifestPath, expectedContents: encoder.encode('manifest-before'), contents: encoder.encode('manifest-staged') },
    install: { async execute() {
      files.set(lockfilePath, present('lock-current'));
      return { status: 'failed', code: 'INSTALL_FAILED', message: 'Install failed.' };
    } },
  });
  assert.equal(result.completion, 'rolled-back');
  assert.equal(files.text(manifestPath), 'manifest-before');
  assert.equal(files.text(lockfilePath), 'lock-before');
  assert.equal(decoder.decode(files.casCalls.at(-1).expected.contents), 'lock-current');
});

for (const refusal of [null, 'Topology changed.']) {
  test(`early rollback conflict skips the guard with ${refusal === null ? 'no refusal' : 'a refusal'} and writes nothing`, async () => {
    const files = new MemoryFiles({ [manifestPath]: present('before'), [lockfilePath]: present('lock-before') });
    let guards = 0;
    const result = await runUpgradeTransaction({
      allowlistedPaths: [manifestPath, lockfilePath], files,
      install: successfulInstall(() => {
        files.set(manifestPath, present('installed'));
        files.set(lockfilePath, present('lock-current'));
      }),
      verifier: failedVerification(() => files.set(manifestPath, present('user edit'))),
      beforeRestore: async () => { guards++; return refusal; },
    });
    assert.equal(result.rollback.status, 'conflict');
    assert.equal(guards, 0);
    assert.equal(files.casCalls.length, 0);
    assert.equal(files.text(manifestPath), 'user edit');
    assert.equal(files.text(lockfilePath), 'lock-current');
  });

  test(`rollback without a conflict calls the guard before writes with ${refusal === null ? 'no refusal' : 'a refusal'}`, async () => {
    const files = new MemoryFiles({ [manifestPath]: present('before'), [lockfilePath]: present('lock-before') });
    let guards = 0;
    const result = await runUpgradeTransaction({
      allowlistedPaths: [manifestPath, lockfilePath], files,
      install: successfulInstall(() => {
        files.set(manifestPath, present('installed'));
        files.set(lockfilePath, present('lock-current'));
      }),
      verifier: failedVerification(),
      beforeRestore: async () => {
        guards++;
        assert.equal(files.casCalls.length, 0);
        assert.equal(files.text(manifestPath), 'installed');
        assert.equal(files.text(lockfilePath), 'lock-current');
        return refusal;
      },
    });
    assert.equal(guards, 1);
    assert.equal(result.rollback.status, refusal === null ? 'succeeded' : 'failed');
    assert.equal(files.casCalls.length, refusal === null ? 2 : 0);
    if (refusal !== null) {
      assert.deepEqual(result.rollback.files.map(({ message }) => message), [refusal, refusal]);
    }
  });
}

test('host-generated manifest bytes are staged by CAS after snapshot and before one reconciliation install', async () => {
  const before = '{\n  "dependencies": { "react": "^18" },\n  "devDependencies": { "types": "^18" }\n}\n';
  const staged = '{\n  "dependencies": { "react": "^19" },\n  "devDependencies": { "types": "^19" }\n}\n';
  const files = new MemoryFiles({
    [manifestPath]: present(before),
    [lockfilePath]: present('lock-before'),
  });
  let installCalls = 0;

  const result = await runUpgradeTransaction({
    allowlistedPaths: [manifestPath, lockfilePath],
    files,
    manifestStage: {
      path: manifestPath,
      expectedContents: encoder.encode(before),
      contents: encoder.encode(staged),
    },
    install: successfulInstall(() => {
      installCalls += 1;
      assert.equal(files.text(manifestPath), staged, 'the reconciler sees the complete staged manifest');
      files.set(lockfilePath, present('lock-after'));
    }),
    verifier: passedVerification(),
  });

  assert.equal(installCalls, 1);
  assert.deepEqual(result.manifestStage, { status: 'succeeded', path: manifestPath });
  assert.equal(result.completion, 'kept');
  assert.equal(files.text(manifestPath), staged);
  assert.equal(files.text(lockfilePath), 'lock-after');
  assert.deepEqual(
    files.casCalls.map(({ path }) => path),
    [manifestPath],
    'the stage is one allowlisted CAS and a kept transaction needs no rollback CAS'
  );
});

test('host-generated lockfile bytes are staged exactly without changing package.json', async () => {
  const manifestBefore = '{"dependencies":{"sockjs-client":"^1.6.1"}}\n';
  const lockBefore = '{"lockfileVersion":3,"packages":{"node_modules/websocket-driver":{"version":"0.7.3"}}}\n';
  const lockStaged = '{"lockfileVersion":3,"packages":{"node_modules/websocket-driver":{"version":"0.7.5"}}}\n';
  const files = new MemoryFiles({
    [manifestPath]: present(manifestBefore),
    [lockfilePath]: present(lockBefore),
  });
  let installCalls = 0;

  const result = await runUpgradeTransaction({
    allowlistedPaths: [manifestPath, lockfilePath],
    files,
    fileStages: [{
      path: lockfilePath,
      expectedContents: encoder.encode(lockBefore),
      contents: encoder.encode(lockStaged),
    }],
    install: successfulInstall(() => {
      installCalls += 1;
      assert.equal(files.text(manifestPath), manifestBefore, 'the exact-lock reconciler sees an unchanged manifest');
      assert.equal(files.text(lockfilePath), lockStaged, 'the exact staged lockfile is visible before reconciliation');
    }),
    verifier: passedVerification(),
  });

  assert.equal(installCalls, 1);
  assert.equal(result.completion, 'kept');
  assert.deepEqual(result.manifestStage, { status: 'not-run' });
  assert.deepEqual(result.fileStages, [{ status: 'succeeded', path: lockfilePath }]);
  assert.equal(files.text(manifestPath), manifestBefore);
  assert.equal(files.text(lockfilePath), lockStaged);
  assert.deepEqual(files.casCalls.map(({ path }) => path), [lockfilePath]);
});

test('stale exact lockfile bytes fail before mutation or reconciliation', async () => {
  const files = new MemoryFiles({
    [manifestPath]: present('manifest-before'),
    [lockfilePath]: present('developer-lock-edit'),
  });
  let installCalls = 0;

  const result = await runUpgradeTransaction({
    allowlistedPaths: [manifestPath, lockfilePath],
    files,
    fileStages: [{
      path: lockfilePath,
      expectedContents: encoder.encode('lock-used-by-analysis'),
      contents: encoder.encode('reviewed-lock'),
    }],
    install: successfulInstall(() => {
      installCalls += 1;
    }),
  });

  assert.equal(result.completion, 'not-started');
  assert.equal(result.reason, 'file-stage-failed');
  assert.deepEqual(result.fileStages, [{
    status: 'failed',
    path: lockfilePath,
    code: 'CONFLICT',
    message: 'The file changed after the exact staged contents were prepared.',
  }]);
  assert.deepEqual(result.verification, { status: 'not-run', reason: 'file-stage-failed' });
  assert.deepEqual(result.rollback, { status: 'not-needed' });
  assert.equal(files.text(lockfilePath), 'developer-lock-edit');
  assert.equal(files.casCalls.length, 0);
  assert.equal(installCalls, 0);
});

test('a later exact-file stage conflict rolls back earlier staged files and preserves the concurrent edit', async () => {
  const secondaryPath = '/workspace/secondary-lock.yaml';
  const files = new MemoryFiles({
    [lockfilePath]: present('lock-before'),
    [secondaryPath]: present('secondary-before'),
  });
  files.onCompareAndSwap = (path) => {
    if (path !== secondaryPath) return;
    files.onCompareAndSwap = undefined;
    files.set(secondaryPath, present('developer concurrent edit'));
  };

  const result = await runUpgradeTransaction({
    allowlistedPaths: [lockfilePath, secondaryPath],
    files,
    fileStages: [
      {
        path: lockfilePath,
        expectedContents: encoder.encode('lock-before'),
        contents: encoder.encode('lock-staged'),
      },
      {
        path: secondaryPath,
        expectedContents: encoder.encode('secondary-before'),
        contents: encoder.encode('secondary-staged'),
      },
    ],
    install: successfulInstall(() => assert.fail('install must not run after a staging conflict')),
  });

  assert.equal(result.completion, 'rolled-back');
  assert.equal(result.reason, 'file-stage-failed');
  assert.deepEqual(result.fileStages.map(({ path, status }) => ({ path, status })), [
    { path: lockfilePath, status: 'succeeded' },
    { path: secondaryPath, status: 'failed' },
  ]);
  assert.equal(result.rollback.status, 'succeeded');
  assert.equal(files.text(lockfilePath), 'lock-before');
  assert.equal(files.text(secondaryPath), 'developer concurrent edit');
});

test('exact-lockfile reconciliation failure restores the lockfile and any allowlisted manifest mutation', async () => {
  const files = new MemoryFiles({
    [manifestPath]: present('manifest-before'),
    [lockfilePath]: present('lock-before'),
  });

  const result = await runUpgradeTransaction({
    allowlistedPaths: [manifestPath, lockfilePath],
    files,
    fileStages: [{
      path: lockfilePath,
      expectedContents: encoder.encode('lock-before'),
      contents: encoder.encode('lock-staged'),
    }],
    install: {
      execute: async () => {
        files.set(manifestPath, present('unexpected manifest mutation'));
        files.set(lockfilePath, present('partial lock write'));
        return { status: 'failed', code: 'TASK_FAILED', message: 'npm ci failed', exitCode: 1 };
      },
    },
  });

  assert.equal(result.completion, 'rolled-back');
  assert.equal(result.reason, 'install-failed');
  assert.equal(files.text(manifestPath), 'manifest-before');
  assert.equal(files.text(lockfilePath), 'lock-before');
  assert.deepEqual(result.rollback.files.map(({ path, status }) => ({ path, status })), [
    { path: manifestPath, status: 'restored' },
    { path: lockfilePath, status: 'restored' },
  ]);
});

test('manifest staging rejects a path outside the transaction allowlist before install', async () => {
  const files = new MemoryFiles({ [manifestPath]: present('before') });
  let installCalls = 0;

  const result = await runUpgradeTransaction({
    allowlistedPaths: [manifestPath],
    files,
    manifestStage: {
      path: '/workspace/other-package.json',
      expectedContents: encoder.encode('before'),
      contents: encoder.encode('staged'),
    },
    install: successfulInstall(() => {
      installCalls += 1;
    }),
  });

  assert.equal(result.completion, 'not-started');
  assert.equal(result.reason, 'manifest-stage-failed');
  assert.equal(result.manifestStage.status, 'failed');
  assert.equal(result.manifestStage.code, 'PATH_NOT_ALLOWLISTED');
  assert.deepEqual(result.verification, { status: 'not-run', reason: 'manifest-stage-failed' });
  assert.deepEqual(result.rollback, { status: 'not-needed' });
  assert.equal(files.text(manifestPath), 'before');
  assert.equal(files.casCalls.length, 0);
  assert.equal(installCalls, 0);
});

test('manifest staging requires the allowlisted package manifest to exist', async () => {
  const files = new MemoryFiles({ [manifestPath]: missing() });
  let installCalls = 0;

  const result = await runUpgradeTransaction({
    allowlistedPaths: [manifestPath],
    files,
    manifestStage: {
      path: manifestPath,
      expectedContents: encoder.encode('before'),
      contents: encoder.encode('staged'),
    },
    install: successfulInstall(() => {
      installCalls += 1;
    }),
  });

  assert.equal(result.reason, 'manifest-stage-failed');
  assert.equal(result.manifestStage.status, 'failed');
  assert.equal(result.manifestStage.code, 'MANIFEST_NOT_FOUND');
  assert.equal(files.casCalls.length, 0);
  assert.equal(installCalls, 0);
});

test('a user edit before transaction snapshot is never overwritten by stale host-generated bytes', async () => {
  const sourceUsedToBuildStage = '{"dependencies":{"react":"^18"}}';
  const developerEditBeforeSnapshot = '{"name":"edited","dependencies":{"react":"^18"}}';
  const files = new MemoryFiles({
    [manifestPath]: present(developerEditBeforeSnapshot),
  });
  let installCalls = 0;

  const result = await runUpgradeTransaction({
    allowlistedPaths: [manifestPath],
    files,
    manifestStage: {
      path: manifestPath,
      expectedContents: encoder.encode(sourceUsedToBuildStage),
      contents: encoder.encode('{"dependencies":{"react":"^19"}}'),
    },
    install: successfulInstall(() => {
      installCalls += 1;
    }),
  });

  assert.equal(result.completion, 'not-started');
  assert.equal(result.reason, 'manifest-stage-failed');
  assert.equal(result.manifestStage.status, 'failed');
  assert.equal(result.manifestStage.code, 'CONFLICT');
  assert.deepEqual(result.rollback, { status: 'not-needed' });
  assert.equal(files.text(manifestPath), developerEditBeforeSnapshot);
  assert.equal(files.casCalls.length, 0, 'source mismatch is rejected before any write is attempted');
  assert.equal(installCalls, 0);
});

test('a concurrent manifest edit between snapshot and stage is preserved without rollback', async () => {
  const files = new MemoryFiles({ [manifestPath]: present('before') });
  let installCalls = 0;
  files.onCompareAndSwap = () => {
    files.onCompareAndSwap = undefined;
    files.set(manifestPath, present('developer concurrent edit'));
  };

  const result = await runUpgradeTransaction({
    allowlistedPaths: [manifestPath],
    files,
    manifestStage: {
      path: manifestPath,
      expectedContents: encoder.encode('before'),
      contents: encoder.encode('staged'),
    },
    install: successfulInstall(() => {
      installCalls += 1;
    }),
  });

  assert.equal(result.completion, 'not-started');
  assert.equal(result.reason, 'manifest-stage-failed');
  assert.equal(result.manifestStage.status, 'failed');
  assert.equal(result.manifestStage.code, 'CONFLICT');
  assert.deepEqual(result.rollback, { status: 'not-needed' });
  assert.equal(files.text(manifestPath), 'developer concurrent edit');
  assert.equal(files.casCalls.length, 1, 'a stage conflict must not attempt rollback against concurrent bytes');
  assert.equal(installCalls, 0);
});

test('a thrown manifest stage write is structured and never starts install or rollback', async () => {
  const files = new MemoryFiles({ [manifestPath]: present('before') });
  files.casFailures.set(manifestPath, Object.assign(new Error('write denied'), { code: 'EACCES' }));
  let installCalls = 0;

  const result = await runUpgradeTransaction({
    allowlistedPaths: [manifestPath],
    files,
    manifestStage: {
      path: manifestPath,
      expectedContents: encoder.encode('before'),
      contents: encoder.encode('staged'),
    },
    install: successfulInstall(() => {
      installCalls += 1;
    }),
  });

  assert.equal(result.completion, 'not-started');
  assert.equal(result.manifestStage.status, 'failed');
  assert.equal(result.manifestStage.code, 'WRITE_FAILED');
  assert.equal(result.manifestStage.message, 'write denied');
  assert.deepEqual(result.rollback, { status: 'not-needed' });
  assert.equal(files.text(manifestPath), 'before');
  assert.equal(files.casCalls.length, 1);
  assert.equal(installCalls, 0);
});

test('cancellation after a successful manifest stage restores the exact snapshot before install', async () => {
  const abort = new AbortController();
  const original = '{\n  "custom": true,\n  "dependencies": { "react": "^18" }\n}\n';
  const files = new MemoryFiles({
    [manifestPath]: present(original),
    [lockfilePath]: present('lock-before'),
  });
  let installCalls = 0;
  files.onCompareAndSwapSuccess = () => {
    files.onCompareAndSwapSuccess = undefined;
    abort.abort();
  };

  const result = await runUpgradeTransaction({
    allowlistedPaths: [manifestPath, lockfilePath],
    files,
    manifestStage: {
      path: manifestPath,
      expectedContents: encoder.encode(original),
      contents: encoder.encode('{"dependencies":{"react":"^19"}}'),
    },
    install: successfulInstall(() => {
      installCalls += 1;
    }),
    signal: abort.signal,
  });

  assert.equal(result.completion, 'rolled-back');
  assert.equal(result.reason, 'cancelled');
  assert.equal(result.manifestStage.status, 'succeeded');
  assert.equal(result.rollback.status, 'succeeded');
  assert.equal(files.text(manifestPath), original);
  assert.equal(files.text(lockfilePath), 'lock-before');
  assert.deepEqual(
    files.casCalls.map(({ path }) => path),
    [manifestPath, manifestPath],
    'pre-install cancellation rolls back only the manifest mutation owned by staging'
  );
  assert.equal(installCalls, 0);
});

test('cancellation after staging does not overwrite a later concurrent manifest edit', async () => {
  const abort = new AbortController();
  const files = new MemoryFiles({ [manifestPath]: present('before') });
  files.onCompareAndSwapSuccess = () => {
    files.onCompareAndSwapSuccess = undefined;
    files.set(manifestPath, present('developer concurrent edit'));
    abort.abort();
  };

  const result = await runUpgradeTransaction({
    allowlistedPaths: [manifestPath],
    files,
    manifestStage: {
      path: manifestPath,
      expectedContents: encoder.encode('before'),
      contents: encoder.encode('staged'),
    },
    install: successfulInstall(() => {
      assert.fail('install must not run after cancellation');
    }),
    signal: abort.signal,
  });

  assert.equal(result.completion, 'incomplete');
  assert.equal(result.reason, 'cancelled');
  assert.equal(result.rollback.status, 'conflict');
  assert.equal(files.text(manifestPath), 'developer concurrent edit');
});

test('installer failure after staging restores exact manifest and lockfile snapshot bytes', async () => {
  const manifestBefore = '{\n  "custom": "preserve whitespace",\n  "dependencies": { "react": "^18" }\n}\n';
  const lockBefore = Uint8Array.from([0, 1, 2, 255]);
  const files = new MemoryFiles({
    [manifestPath]: present(manifestBefore),
    [lockfilePath]: { exists: true, contents: lockBefore },
  });

  const result = await runUpgradeTransaction({
    allowlistedPaths: [manifestPath, lockfilePath],
    files,
    manifestStage: {
      path: manifestPath,
      expectedContents: encoder.encode(manifestBefore),
      contents: encoder.encode('{"dependencies":{"react":"^19"}}\n'),
    },
    install: {
      execute: async () => {
        files.set(lockfilePath, present('partial lock'));
        return { status: 'failed', code: 'INSTALL_FAILED', message: 'exit 1', exitCode: 1 };
      },
    },
  });

  assert.equal(result.completion, 'rolled-back');
  assert.equal(result.reason, 'install-failed');
  assert.equal(result.manifestStage.status, 'succeeded');
  assert.equal(files.text(manifestPath), manifestBefore);
  assert.deepEqual(files.states.get(lockfilePath).contents, lockBefore);
});

test('a staged manifest rewritten by anyone but the transaction is kept as a rollback conflict', async () => {
  // The bare reconciliation install never writes package.json, so bytes
  // other than the staged ones there are someone else's edit. Rollback
  // compares against what the transaction wrote and keeps that edit.
  const manifestBefore = '{\n  "dependencies": { "react": "^18" }\n}\n';
  const foreign = '{"dependencies":{"react":"^19.1.0"}}';
  const files = new MemoryFiles({
    [manifestPath]: present(manifestBefore),
    [lockfilePath]: present('lock-before'),
  });

  const result = await runUpgradeTransaction({
    allowlistedPaths: [manifestPath, lockfilePath],
    files,
    manifestStage: {
      path: manifestPath,
      expectedContents: encoder.encode(manifestBefore),
      contents: encoder.encode('{"dependencies":{"react":"^19"}}\n'),
    },
    install: {
      execute: async () => {
        files.set(manifestPath, present(foreign));
        files.set(lockfilePath, present('partial lock'));
        return { status: 'failed', code: 'INSTALL_FAILED', message: 'exit 1', exitCode: 1 };
      },
    },
  });

  assert.equal(result.completion, 'incomplete');
  assert.equal(result.rollback.files.find((file) => file.path === manifestPath).status, 'conflict');
  assert.equal(files.text(manifestPath), foreign);
  assert.equal(files.text(lockfilePath), 'partial lock', 'the conflicting manifest stops all swaps');
});

test('install steps may only write through the transaction to a file it staged', async () => {
  const files = new MemoryFiles({
    [manifestPath]: present('{"dependencies":{"react":"^18"}}'),
    [lockfilePath]: present('lock-before'),
  });
  const result = await runUpgradeTransaction({
    allowlistedPaths: [manifestPath, lockfilePath],
    files,
    manifestStage: {
      path: manifestPath,
      expectedContents: encoder.encode('{"dependencies":{"react":"^18"}}'),
      contents: encoder.encode('{"dependencies":{"react":"19.0.0"}}'),
    },
    install: {
      execute: async (context) => {
        await context.compareAndSwap(lockfilePath, present('lock-before'), present('forged'));
        return { status: 'succeeded' };
      },
    },
  });
  assert.equal(result.install.status, 'unknown');
  assert.equal(result.rollback.status, 'not-needed');
  assert.equal(files.text(lockfilePath), 'lock-before');
  assert.equal(files.text(manifestPath), '{"dependencies":{"react":"19.0.0"}}');
});

test('successful install and successful verification keep upgraded files and report verified separately', async () => {
  const files = new MemoryFiles({
    [manifestPath]: present('{"dependencies":{"react":"^18.0.0"}}'),
    [lockfilePath]: present('lock-before'),
  });

  const result = await runUpgradeTransaction({
    allowlistedPaths: [manifestPath, lockfilePath],
    files,
    install: successfulInstall(() => {
      files.set(manifestPath, present('{"dependencies":{"react":"^19.0.0"}}'));
      files.set(lockfilePath, present('lock-after'));
    }),
    verifier: passedVerification(),
  });

  assert.equal(result.completion, 'kept');
  assert.equal(result.reason, 'verified');
  assert.equal(result.install.status, 'succeeded');
  assert.equal(result.verification.status, 'passed');
  assert.deepEqual(result.rollback, { status: 'not-needed' });
  assert.equal(files.text(manifestPath), '{"dependencies":{"react":"^19.0.0"}}');
  assert.equal(files.text(lockfilePath), 'lock-after');
  assert.equal(files.casCalls.length, 0);
});

test('install success without a verifier is kept but is explicitly not reported as verified', async () => {
  const files = new MemoryFiles({ [manifestPath]: present('before') });

  const result = await runUpgradeTransaction({
    allowlistedPaths: [manifestPath],
    files,
    install: successfulInstall(() => files.set(manifestPath, present('after'))),
  });

  assert.equal(result.completion, 'kept');
  assert.equal(result.reason, 'verification-not-configured');
  assert.deepEqual(result.verification, { status: 'not-run', reason: 'not-configured' });
});

test('a failed verification can be explicitly kept without rollback', async () => {
  const files = new MemoryFiles({ [manifestPath]: present('before') });

  const result = await runUpgradeTransaction({
    allowlistedPaths: [manifestPath],
    files,
    install: successfulInstall(() => files.set(manifestPath, present('after'))),
    verifier: failedVerification(),
    verificationFailureDecider: {
      decide: async () => 'keep',
    },
  });

  assert.equal(result.completion, 'kept');
  assert.equal(result.reason, 'verification-failed');
  assert.equal(result.retentionDecision, 'keep');
  assert.equal(result.verification.status, 'failed');
  assert.equal(files.text(manifestPath), 'after');
  assert.equal(files.casCalls.length, 0);
});

test('failed verification rolls back exact pre-existing bytes and removes a transaction-created lockfile', async () => {
  // Whitespace and the unrelated custom field are deliberate: rollback is an
  // exact byte restoration, not a package.json reconstruction.
  const originalManifest = '{\n  "custom": true,\n  "dependencies": { "react": "^18" }\n}\n';
  const files = new MemoryFiles({
    [manifestPath]: present(originalManifest),
    [lockfilePath]: missing(),
  });

  const result = await runUpgradeTransaction({
    // A duplicate allowlisted path is harmless and snapshots/restores once.
    allowlistedPaths: [manifestPath, lockfilePath, manifestPath],
    files,
    install: successfulInstall(() => {
      files.set(manifestPath, present('{"dependencies":{"react":"^19"}}\n'));
      files.set(lockfilePath, present('new lockfile'));
    }),
    verifier: failedVerification(),
  });

  assert.equal(result.completion, 'rolled-back');
  assert.equal(result.reason, 'verification-failed');
  assert.equal(result.rollback.status, 'succeeded');
  assert.deepEqual(result.snapshot, {
    status: 'succeeded',
    paths: [manifestPath, lockfilePath],
  });
  assert.equal(files.text(manifestPath), originalManifest, 'pre-existing user content is restored byte-for-byte');
  assert.equal(files.text(lockfilePath), null, 'a lockfile created by this transaction is removed');
  assert.equal(files.casCalls.length, 2);
});

test('rollback restores allowlisted dependency files but never restores node_modules state', async () => {
  const nodeModulesMarker = '/workspace/node_modules/.packageawy-state';
  const files = new MemoryFiles({
    [manifestPath]: present('manifest-before'),
    [lockfilePath]: present('lock-before'),
    [nodeModulesMarker]: present('installed-before'),
  });

  const result = await runUpgradeTransaction({
    allowlistedPaths: [manifestPath, lockfilePath],
    files,
    install: successfulInstall(() => {
      files.set(manifestPath, present('manifest-after'));
      files.set(lockfilePath, present('lock-after'));
      files.set(nodeModulesMarker, present('installed-after'));
    }),
    verifier: failedVerification(),
  });

  assert.equal(result.completion, 'rolled-back');
  assert.equal(files.text(manifestPath), 'manifest-before');
  assert.equal(files.text(lockfilePath), 'lock-before');
  assert.equal(files.text(nodeModulesMarker), 'installed-after');
  assert.equal(
    files.casCalls.some(({ path }) => path === nodeModulesMarker),
    false,
    'node_modules is outside the transaction allowlist and must never be a rollback target'
  );
});

test('a failed install is assumed potentially mutating and is rolled back', async () => {
  const files = new MemoryFiles({ [manifestPath]: present('before') });
  const install = {
    execute: async () => {
      files.set(manifestPath, present('partially-written'));
      return { status: 'failed', code: 'INSTALL_FAILED', message: 'exit 1', exitCode: 1 };
    },
  };

  const result = await runUpgradeTransaction({
    allowlistedPaths: [manifestPath],
    files,
    install,
    verifier: passedVerification(),
  });

  assert.equal(result.completion, 'rolled-back');
  assert.equal(result.reason, 'install-failed');
  assert.equal(result.install.status, 'failed');
  assert.deepEqual(result.verification, { status: 'not-run', reason: 'install-failed' });
  assert.equal(result.rollback.status, 'succeeded');
  assert.equal(files.text(manifestPath), 'before');
});

test('rollback failures are structured per file and leave completion incomplete', async () => {
  const files = new MemoryFiles({
    [manifestPath]: present('manifest-before'),
    [lockfilePath]: present('lock-before'),
  });
  files.casFailures.set(lockfilePath, new RestoreFileError(new Error('permission denied')));

  const result = await runUpgradeTransaction({
    allowlistedPaths: [manifestPath, lockfilePath],
    files,
    install: successfulInstall(() => {
      files.set(manifestPath, present('manifest-after'));
      files.set(lockfilePath, present('lock-after'));
    }),
    verifier: failedVerification(),
  });

  assert.equal(result.completion, 'incomplete');
  assert.equal(result.rollback.status, 'failed');
  assert.deepEqual(
    result.rollback.files.map(({ path, status }) => ({ path, status })),
    [
      { path: manifestPath, status: 'restored' },
      { path: lockfilePath, status: 'failed' },
    ]
  );
  assert.equal(files.text(manifestPath), 'manifest-before');
  assert.equal(files.text(lockfilePath), 'lock-after');
});

test('compare-and-swap rollback preserves a concurrent edit made after install', async () => {
  const files = new MemoryFiles({
    [manifestPath]: present('before'),
    [lockfilePath]: present('lock-before'),
  });

  const result = await runUpgradeTransaction({
    allowlistedPaths: [manifestPath, lockfilePath],
    files,
    install: successfulInstall(() => {
      files.set(manifestPath, present('installed'));
      files.set(lockfilePath, present('lock-installed'));
    }),
    verifier: failedVerification(() => {
      // Expected post-install state has already been captured. This edit is
      // not owned by the install and must never be overwritten by rollback.
      files.set(manifestPath, present('developer concurrent edit'));
    }),
  });

  assert.equal(result.completion, 'incomplete');
  assert.equal(result.rollback.status, 'conflict');
  assert.deepEqual(
    result.rollback.files.map(({ path, status }) => ({ path, status })),
    [
      { path: manifestPath, status: 'conflict' },
    ]
  );
  assert.equal(files.text(manifestPath), 'developer concurrent edit');
  assert.equal(files.text(lockfilePath), 'lock-installed');
});

test('snapshot failure stops before execution and reports the exact failing allowlisted path', async () => {
  const files = new MemoryFiles({ [manifestPath]: present('before') });
  files.readFailures.set(lockfilePath, Object.assign(new Error('read denied'), { code: 'EACCES' }));
  let executed = false;

  const result = await runUpgradeTransaction({
    allowlistedPaths: [manifestPath, lockfilePath],
    files,
    install: successfulInstall(() => {
      executed = true;
    }),
  });

  assert.equal(result.completion, 'not-started');
  assert.equal(result.reason, 'snapshot-failed');
  assert.deepEqual(result.snapshot, { status: 'failed', path: lockfilePath, message: 'read denied' });
  assert.equal(result.install.status, 'not-run');
  assert.equal(executed, false);
});

test('cancellation before snapshot performs no filesystem or executor work', async () => {
  const abort = new AbortController();
  abort.abort();
  const files = new MemoryFiles({ [manifestPath]: present('before') });
  let reads = 0;
  let executes = 0;
  files.onRead = () => {
    reads += 1;
  };

  const result = await runUpgradeTransaction({
    allowlistedPaths: [manifestPath],
    files,
    install: successfulInstall(() => {
      executes += 1;
    }),
    signal: abort.signal,
  });

  assert.equal(result.completion, 'not-started');
  assert.equal(result.reason, 'cancelled');
  assert.equal(result.snapshot.status, 'not-run');
  assert.equal(reads, 0);
  assert.equal(executes, 0);
});

test('cancellation while snapshotting waits for the read boundary and never starts install', async () => {
  const abort = new AbortController();
  const files = new MemoryFiles({ [manifestPath]: present('before') });
  let executes = 0;
  files.onRead = () => abort.abort();

  const result = await runUpgradeTransaction({
    allowlistedPaths: [manifestPath],
    files,
    install: successfulInstall(() => {
      executes += 1;
    }),
    signal: abort.signal,
  });

  assert.equal(result.completion, 'not-started');
  assert.equal(result.reason, 'cancelled');
  assert.equal(result.snapshot.status, 'succeeded');
  assert.equal(executes, 0);
  assert.equal(files.casCalls.length, 0);
});

test('cancellation during install does not interrupt mutation; it waits, then rolls back', async () => {
  const abort = new AbortController();
  const files = new MemoryFiles({ [manifestPath]: present('before') });
  let finishInstall;
  let installStarted = false;
  const heldInstall = new Promise((resolve) => {
    finishInstall = resolve;
  });
  const install = {
    execute: async () => {
      installStarted = true;
      files.set(manifestPath, present('after'));
      await heldInstall;
      return { status: 'succeeded', exitCode: 0 };
    },
  };

  const pending = runUpgradeTransaction({
    allowlistedPaths: [manifestPath],
    files,
    install,
    verifier: passedVerification(),
    signal: abort.signal,
  });

  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(installStarted, true);
  abort.abort();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(files.casCalls.length, 0, 'rollback cannot race the still-running installer');

  finishInstall();
  const result = await pending;
  assert.equal(result.completion, 'rolled-back');
  assert.equal(result.reason, 'cancelled');
  assert.deepEqual(result.verification, { status: 'not-run', reason: 'cancelled' });
  assert.equal(files.text(manifestPath), 'before');
});

test('cancellation during verification waits for verification before rollback', async () => {
  const abort = new AbortController();
  const files = new MemoryFiles({ [manifestPath]: present('before') });
  let finishVerification;
  const heldVerification = new Promise((resolve) => {
    finishVerification = resolve;
  });
  const verifier = {
    verify: async () => {
      await heldVerification;
      return { status: 'passed', checks: [{ id: 'build', status: 'passed' }] };
    },
  };

  const pending = runUpgradeTransaction({
    allowlistedPaths: [manifestPath],
    files,
    install: successfulInstall(() => files.set(manifestPath, present('after'))),
    verifier,
    signal: abort.signal,
  });

  await new Promise((resolve) => setImmediate(resolve));
  abort.abort();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(files.casCalls.length, 0, 'rollback cannot race the still-running verifier');

  finishVerification();
  const result = await pending;
  assert.equal(result.completion, 'rolled-back');
  assert.equal(result.reason, 'cancelled');
  assert.equal(result.verification.status, 'passed');
  assert.equal(files.text(manifestPath), 'before');
});

for (const fault of ['EIO', 'TypeError']) test(`rollback post-precheck ${fault} is unknown even without a journal adapter`, async () => {
  const files = new MemoryFiles({ [manifestPath]: present('manifest-before'), [lockfilePath]: present('lock-before') });
  files.casFailures.set(lockfilePath, fault === 'TypeError' ? new TypeError('restore bug') : Object.assign(new Error('restore EIO'), { code: 'EIO' }));
  const result = await runUpgradeTransaction({
    allowlistedPaths: [manifestPath, lockfilePath], files,
    install: successfulInstall(() => {
      files.set(manifestPath, present('manifest-after'));
      files.set(lockfilePath, present('lock-after'));
    }),
    verifier: failedVerification(),
  });
  assert.equal(result.completion, 'unknown');
  assert.equal(result.rollback.status, 'not-needed');
  assert.equal(files.text(manifestPath), 'manifest-before');
  assert.equal(files.text(lockfilePath), 'lock-after');
});

for (const journaled of [false, true]) test(`awaited pre-mutation refusal after snapshotting is clean with journal ${journaled}`, async () => {
  const files = new MemoryFiles({ '/package.json': present('before'), '/package-lock.json': present('lock') });
  const reads = [], events = [];
  files.onRead = file => reads.push(file);
  let release, entered;
  const gate = new Promise(resolve => { release = resolve; });
  const arrived = new Promise(resolve => { entered = resolve; });
  const result = runUpgradeTransaction({
    allowlistedPaths: ['/package.json', '/package-lock.json'], files,
    ...(journaled ? { journal: { record: async step => { events.push(step); } } } : {}),
    manifestStage: { path: '/package.json', expectedContents: encoder.encode('before'), contents: encoder.encode('after') },
    beforeMutation: async () => {
      assert.deepEqual(reads, ['/package.json', '/package-lock.json']);
      entered(); await gate;
      return { code: 'STALE_ANALYSIS', message: 'Analyze again.' };
    },
    install: { execute: async () => { assert.fail('install must not run'); } },
  });
  await arrived;
  assert.deepEqual(files.casCalls, [], 'snapshot completion waits for the hook');
  release();
  const completed = await result;
  assert.equal(completed.completion, 'not-started');
  assert.equal(completed.reason, 'pre-mutation-refused');
  assert.equal(completed.refusal.code, 'STALE_ANALYSIS');
  assert.equal(completed.install.status, 'not-run');
  assert.equal(completed.manifestStage.status, 'not-run');
  assert.equal(completed.rollback.status, 'not-needed');
  assert.equal(files.text('/package.json'), 'before');
  assert.deepEqual(events, []);
});

test('a successful awaited pre-mutation hook permits the existing transaction', async () => {
  const files = new MemoryFiles({ '/package.json': present('before') });
  let checked = false;
  const result = await runUpgradeTransaction({ allowlistedPaths: ['/package.json'], files,
    beforeMutation: async () => { await Promise.resolve(); checked = true; return null; },
    install: successfulInstall(() => { assert.equal(checked, true); }), verifier: passedVerification(),
  });
  assert.equal(result.completion, 'kept');
});
