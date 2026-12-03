import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';
import vm from 'node:vm';
import { build } from 'esbuild';
import { createElement as h } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { JSDOM } from 'jsdom';
import { IsolatedResolverVerifier } from '../out/host/resolverVerifier.js';
import { npmManifestResolverLimitations } from '../out/host/isolatedResolverContext.js';
import { deriveUpgradeReviewDecision } from '../out/host/upgradeReviewDecision.js';

const bundle = await build({ stdin: { contents: `
  export { CompatibilityFindings } from './webview/src/components/CompatibilitySection.tsx';
`, resolveDir: process.cwd() }, bundle: true, write: false, format: 'cjs', platform: 'node', packages: 'external', jsx: 'automatic' });
const module = { exports: {} };
vm.runInThisContext(`(function(module,exports,require){${bundle.outputFiles[0].text}\n})`)(module, module.exports, createRequire(import.meta.url));
const { CompatibilityFindings } = module.exports;
const context = { package: 'alpha', currentVersion: '1.0.0' };
const failureLead = 'npm or pnpm could not finish this check.';
const omissionLead = 'npm did not include all project inputs, so a real install may differ.';
const fallbackLead = 'This check could not copy the workspace exactly.';

// These are examples of every reason site in the reviewed producer table.
const workspaceReasons = [
  ['The workspace has a setting this check cannot copy.', [
    'The workspace .npmrc sets node-linker, which the review does not stage.',
    'pnpm-workspace.yaml sets catalog, which the review does not stage.',
    'The root-only workspace has settings the review does not stage.',
    'The reviewed package.json sets pnpm.overrides, which the review does not stage.',
    'packages/shared/package.json sets pnpm.patchedDependencies, which the review does not stage.',
    'apps/web/.npmrc sets project settings the review does not stage.',
  ]],
  ['The workspace has install hooks that only a real install runs.', [
    'The workspace has .pnpmfile.cjs, whose hooks only a real install runs.',
    'The workspace has .pnpmfile.mjs, whose hooks only a real install runs.',
  ]],
  ['A file this check needs is missing, unreadable or invalid.', [
    'The workspace root could not be read.',
    'packages/shared could not be read.',
    'apps/web/package.json could not be read.',
    'The reviewed package.json is missing or could not be read.',
    'The reviewed package.json could not be parsed.',
    'packages/shared/package.json could not be parsed.',
    'pnpm-workspace.yaml could not be parsed.',
  ]],
  ['The workspace is too large for this check to copy.', [
    'The workspace has more directories than the review can stage.',
    'The workspace has more packages than the review can stage.',
    "apps/web/package.json exceeds the review's 1 MiB file limit.",
    "The workspace exceeds the review's 16 MiB total file limit.",
  ]],
  ['Part of the workspace points outside it.', [
    'packages/shared resolves outside the workspace.',
    'apps/web/package.json resolves outside the workspace.',
    'The reviewed package.json points at a local path outside the workspace.',
    'A workspace setting points at a local path outside the workspace.',
  ]],
  ['The workspace has a package pattern this check cannot copy.', [
    'A workspace package pattern points outside the workspace or uses syntax the review does not interpret.',
  ]],
  ['The workspace has a file or folder this check cannot copy.', [
    'packages/shared/package.json5 is a manifest format the review does not stage.',
    'packages/shared/package.yaml is a manifest format the review does not stage.',
    'apps/web/package.json is not a regular file inside the workspace.',
    'A workspace package pattern can select a directory inside .git, which the review does not stage.',
    'packages/shared is a second path to a directory already staged.',
  ]],
];

function render(t, resolver) {
  const before = JSON.stringify(resolver);
  const compatibility = { status: resolver.status, completeness: resolver.completeness ?? 'complete', findings: [], resolverVerification: resolver };
  const input = { compatibility, projectCompatibility: { analyzers: [], findings: [] } };
  const decision = deriveUpgradeReviewDecision(input);
  const dom = new JSDOM(renderToStaticMarkup(h(CompatibilityFindings, { compatibility, context })));
  t.after(() => dom.window.close());
  assert.equal(JSON.stringify(resolver), before, 'rendering preserves every verification field');
  assert.deepEqual(deriveUpgradeReviewDecision(input), decision, 'rendering preserves the review decision');
  const result = dom.window.document.querySelector(`.outcome-status--${resolver.status}`);
  assert.ok(result?.querySelector('svg'), 'the original status still has its icon');
  return { result, document: dom.window.document };
}

function checkDetails(result, lead, explanation) {
  assert.equal(result.querySelector('.outcome-status__detail > .finding__line').textContent, lead);
  const details = result.querySelector('details');
  assert.ok(details);
  assert.equal(details.firstElementChild.tagName, 'SUMMARY');
  assert.equal(details.querySelector('summary').textContent, 'Package manager check details');
  assert.equal(details.querySelector('p').textContent, explanation);
  assert.equal(details.open, false);
  details.querySelector('summary').click();
  assert.equal(details.open, true, 'the native disclosure makes the original explanation available');
  details.querySelector('summary').click();
  assert.equal(details.open, false);
}

function verification(explanation, extra = {}) {
  return { status: 'unknown', packageManager: 'pnpm', packageManagerVersion: '10', code: 'RESOLVER_FAILED', explanation, ...extra };
}

for (const [lead, reasons] of workspaceReasons) for (const reason of reasons) {
  test(`skipped package manager check maps the retained reason: ${reason}`, async t => {
    let runs = 0;
    const verifier = makeVerifier({ packageManager: 'pnpm', workspace: { importerId: 'apps/web', files: [], fingerprint: 'fixture', unavailableReason: reason },
      runner: { async run() { runs++; throw new Error('A skipped check cannot run.'); } } });
    const resolver = await verifier.verify(proposal);
    assert.equal(runs, 0);
    assert.equal(resolver.status, 'unknown');
    assert.equal(resolver.completeness, undefined);
    assert.equal(resolver.code, 'RESOLVER_FAILED');
    assert.equal(resolver.explanation, `Isolated resolver verification was skipped: ${reason}`);
    const { result } = render(t, resolver);
    assert.equal(result.querySelector('.outcome-status__label').textContent, 'Resolution could not be verified');
    checkDetails(result, lead, resolver.explanation);
  });
}

test('an unrecognized retained skip reason uses the workspace fallback', t => {
  const resolver = verification('Isolated resolver verification was skipped: An unsupported future setting.');
  checkDetails(render(t, resolver).result, fallbackLead, resolver.explanation);
});

test('skip mapping does not infer omitted reasons from matching text embedded in an unrecognized reason', t => {
  const resolver = verification('Isolated resolver verification was skipped: New reason. The workspace has more packages than the review can stage.');
  checkDetails(render(t, resolver).result, fallbackLead, resolver.explanation);
});

const change = { packageName: 'alpha', currentVersion: '1.0.0', targetVersion: '2.0.0', classification: 'prod' };
const proposal = { requested: change, changes: [change] };
function makeVerifier(extra = {}) {
  return new IsolatedResolverVerifier({ packageManager: 'npm', packageManagerVersion: '10',
    invocation: { executable: process.execPath, prefixArgs: [] }, manifestText: JSON.stringify({ dependencies: { alpha: '^1.0.0' } }),
    registry: 'https://registry.npmjs.org/', policy: { strictPeerDeps: true, legacyPeerDeps: false },
    runner: { async run() { return { exitCode: 0, stdout: '', stderr: '' }; } }, ...extra });
}

for (const [name, manifest, importerId] of [
  ['other packages', { workspaces: ['packages/*'] }, '.'],
  ['root settings', {}, 'packages/app'],
  ['local files', { dependencies: { shared: 'file:../shared' } }, '.'],
  ['linked packages', { dependencies: { shared: 'workspace:*' } }, '.'],
]) test(`the npm limitation producer maps ${name} to the omission lead`, t => {
  const reasons = npmManifestResolverLimitations(JSON.stringify(manifest), importerId);
  assert.equal(reasons.length, 1);
  const resolver = verification(reasons[0], { packageManager: 'npm', completeness: 'partial' });
  checkDetails(render(t, resolver).result, omissionLead, resolver.explanation);
});

for (const lockfile of [undefined, { name: 'package-lock.json', text: '{"lockfileVersion":3,"packages":{}}' }]) {
  test(`a successful partial npm result retains its status and details ${lockfile ? 'with' : 'without'} a lockfile`, async t => {
    const resolver = await makeVerifier({ importerId: 'packages/app', ...(lockfile ? { lockfile } : {}) }).verify(proposal);
    assert.equal(resolver.status, 'unknown');
    assert.equal(resolver.code, 'RESOLUTION_PARTIAL');
    assert.equal(resolver.completeness, 'partial');
    const { result } = render(t, resolver);
    assert.equal(result.querySelector('.outcome-status__label').textContent, 'Package manager check was partial');
    checkDetails(result, omissionLead, resolver.explanation);
  });
}

for (const lockfile of [undefined, { name: 'package-lock.json', text: '{"lockfileVersion":3,"packages":{}}' }]) {
  for (const [stderr, expectedStatus, expectedCode] of [
    ['Network unavailable', 'unknown', 'RESOLVER_FAILED'],
    ['ERESOLVE peer dependency conflict', 'conflict', 'RESOLUTION_CONFLICT'],
  ]) test(`a failed partial npm ${expectedStatus} result keeps the underlying presentation ${lockfile ? 'with' : 'without'} a lockfile`, async t => {
    const verifier = makeVerifier({ importerId: 'packages/app', ...(lockfile ? { lockfile } : {}),
      runner: { async run() { return { exitCode: 1, stdout: '', stderr }; } } });
    const resolver = await verifier.verify(proposal);
    assert.equal(resolver.status, expectedStatus);
    assert.equal(resolver.code, expectedCode);
    assert.equal(resolver.completeness, 'partial');
    assert.ok(resolver.explanation.includes(stderr));
    assert.ok(resolver.explanation.includes('Other packages and root package.json settings in this workspace were not included.'));
    const { result } = render(t, resolver);
    if (expectedStatus === 'unknown') checkDetails(result, failureLead, resolver.explanation);
    else {
      assert.equal(result.querySelector('.outcome-status__label').textContent, 'Package manager resolution failed');
      checkDetails(result, `Isolated resolver verification failed: ${stderr} Review the package manager findings before upgrading.`, verifier.partialCoverage);
      assert.equal(result.querySelector('details').open, false);
      assert.equal(result.querySelector('details').textContent.includes(stderr), false, 'the diagnostic stays outside the closed disclosure');
      assert.equal(result.querySelector('.finding__line').textContent.includes(omissionLead), false);
    }
  });
}

test('partial conflicts keep sanitized diagnostics visible even when they contain coverage-like text', async t => {
  const verifier = makeVerifier({ importerId: 'packages/app', runner: { async run() {
    return { exitCode: 1, stdout: '', stderr: '\u001b[31mERESOLVE\u001b[0m peer dependency conflict Checked with this package.json only.\n_authToken=private-token' };
  } } });
  const resolver = await verifier.verify(proposal);
  assert.equal(resolver.status, 'conflict');
  const { result } = render(t, resolver);
  checkDetails(result,
    'Isolated resolver verification failed: ERESOLVE peer dependency conflict Checked with this package.json only. _authToken=[redacted] Review the package manager findings before upgrading.',
    verifier.partialCoverage);
  assert.equal(result.textContent.includes('private-token'), false);
});

test('an unknown failed check takes precedence over omission text even if its code is partial', t => {
  const resolver = verification('Isolated resolver verification failed: Network unavailable. Checked with this package.json only. Other packages in this workspace were not included. A real install may differ.',
    { packageManager: 'npm', completeness: 'partial', code: 'RESOLUTION_PARTIAL' });
  checkDetails(render(t, resolver).result, failureLead, resolver.explanation);
});

test('a finished pnpm check with no resolved importer gets the unresolved workspace lead', async t => {
  const resolver = await makeVerifier({ packageManager: 'pnpm', workspace: { importerId: 'apps/web', files: [], fingerprint: 'fixture' } }).verify(proposal);
  assert.equal(resolver.status, 'unknown');
  assert.equal(resolver.code, 'RESOLVER_FAILED');
  checkDetails(render(t, resolver).result, 'npm or pnpm finished but did not resolve this workspace package.', resolver.explanation);
});

test('complete package manager failures keep their diagnostic in an accessible disclosure', async t => {
  const resolver = await makeVerifier({ runner: { async run() { return { exitCode: 1, stdout: '', stderr: 'Network unavailable' }; } } }).verify(proposal);
  assert.equal(resolver.completeness, undefined);
  checkDetails(render(t, resolver).result, failureLead, resolver.explanation);
});

test('a complete conflict keeps its existing label, diagnostic and review guidance', async t => {
  const resolver = await makeVerifier({ runner: { async run() { return { exitCode: 1, stdout: '', stderr: 'ERESOLVE peer dependency conflict' }; } } }).verify(proposal);
  assert.equal(resolver.status, 'conflict');
  assert.equal(resolver.completeness, undefined);
  const { result } = render(t, resolver);
  assert.equal(result.querySelector('.outcome-status__label').textContent, 'Package manager resolution failed');
  assert.equal(result.querySelector('.outcome-status__detail').textContent,
    `${resolver.explanation} Review the package manager findings before upgrading.`);
  assert.equal(result.querySelector('details'), null);
});

test('complete package manager success keeps the existing success presentation', async t => {
  const resolver = await makeVerifier().verify(proposal);
  assert.equal(resolver.status, 'compatible');
  assert.equal(resolver.code, 'RESOLVED');
  assert.equal(resolver.completeness, undefined);
  const { result } = render(t, resolver);
  assert.equal(result.querySelector('.outcome-status__label').textContent, 'Package manager resolution succeeded');
  assert.equal(result.querySelector('.outcome-status__detail').textContent, 'npm resolved the proposed dependency tree.');
  assert.equal(result.querySelector('details'), null);
});

test('details render the existing explanation as text without interpreting markup', t => {
  const resolver = verification('Isolated resolver verification failed: <script>throw new Error("unexpected")</script>');
  const { result } = render(t, resolver);
  checkDetails(result, failureLead, resolver.explanation);
  assert.equal(result.querySelector('script'), null);
});
