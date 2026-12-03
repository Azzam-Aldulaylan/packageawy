import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

import yaml from 'js-yaml';

const release = yaml.load(readFileSync('.github/workflows/release.yml', 'utf8'));
const verify = release.jobs.verify;
const checkIndex = verify.steps.findIndex((step) => step.name === 'Verify the release candidate SHA');
const check = verify.steps[checkIndex];
const candidate = '0123456789abcdef0123456789abcdef01234567';

function runCheck(expectedSha, releaseSha, dryRun) {
  const context = {
    '${{ inputs.expected_sha }}': expectedSha,
    '${{ inputs.dry_run }}': String(dryRun),
    '${{ github.sha }}': releaseSha,
  };
  const env = { ...process.env };
  for (const [key, value] of Object.entries(check.env)) {
    assert.ok(Object.hasOwn(context, value), `Known workflow context: ${value}`);
    if (context[value] === undefined) delete env[key];
    else env[key] = context[value];
  }
  return spawnSync('bash', ['-e', '-c', check.run], { env, encoding: 'utf8' });
}

test('release dispatch requires an explicit string candidate SHA', () => {
  const input = release.on.workflow_dispatch.inputs.expected_sha;
  assert.equal(input.type, 'string');
  assert.equal(input.required, true);
  assert.equal(input.default, undefined);
});

test('candidate verification always stops on failure and runs before installation or release checks', () => {
  assert.ok(checkIndex >= 0);
  assert.equal(verify.if, undefined);
  assert.equal(verify['continue-on-error'], undefined);
  assert.equal(check.if, undefined);
  assert.equal(check['continue-on-error'], undefined);
  for (const name of ['Install', 'Read the version', 'Release checks', 'Typecheck', 'Test']) {
    assert.ok(verify.steps.findIndex((step) => step.name === name) > checkIndex, `${name} follows candidate verification`);
  }
});

for (const dryRun of [true, false]) {
  const mode = dryRun ? 'dry run' : 'real release';

  test(`${mode} accepts a matching full lowercase SHA`, () => {
    const result = runCheck(candidate, candidate, dryRun);
    assert.equal(result.error, undefined);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Release candidate SHA verified/);
  });

  test(`${mode} rejects a missing candidate SHA`, () => {
    for (const expectedSha of [undefined, '']) {
      const result = runCheck(expectedSha, candidate, dryRun);
      assert.equal(result.status, 1, result.stderr);
      assert.match(result.stderr, /::error::expected_sha is required/);
    }
  });

  test(`${mode} rejects a different candidate SHA`, () => {
    const result = runCheck('a'.repeat(40), candidate, dryRun);
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /::error::expected_sha does not match github.sha/);
  });

  test(`${mode} rejects malformed candidate SHAs even when they match the dispatched value`, () => {
    for (const expectedSha of [
      candidate.slice(0, 7),
      candidate.slice(0, 39),
      `${candidate}0`,
      candidate.toUpperCase(),
      'g'.repeat(40),
      ` ${candidate}`,
      `${candidate} `,
      `${candidate}\n`,
      ' '.repeat(40),
    ]) {
      const result = runCheck(expectedSha, expectedSha, dryRun);
      assert.equal(result.status, 1, JSON.stringify(expectedSha));
      assert.match(result.stderr, /::error::expected_sha must be a full 40-character lowercase hex commit SHA/);
    }
  });

  test(`${mode} rejects a missing dispatched SHA`, () => {
    const result = runCheck(candidate, undefined, dryRun);
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /::error::expected_sha does not match github.sha/);
  });
}
