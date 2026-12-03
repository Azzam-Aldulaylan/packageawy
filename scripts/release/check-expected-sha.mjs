// Run: EXPECTED_SHA=<approved commit> RELEASE_SHA=<dispatched commit> node scripts/release/check-expected-sha.mjs
const expectedSha = process.env['EXPECTED_SHA'];
const releaseSha = process.env['RELEASE_SHA'];

if (!expectedSha) {
  console.error('::error::expected_sha is required for dry runs and real releases.');
  process.exitCode = 1;
} else if (expectedSha.length !== 40 || !/^[0-9a-f]{40}$/.test(expectedSha)) {
  console.error('::error::expected_sha must be a full 40-character lowercase hex commit SHA.');
  process.exitCode = 1;
} else if (expectedSha !== releaseSha) {
  console.error('::error::expected_sha does not match github.sha. Dispatch the approved candidate or test and approve a new candidate.');
  process.exitCode = 1;
} else {
  console.log(`Release candidate SHA verified: ${expectedSha}`);
}
