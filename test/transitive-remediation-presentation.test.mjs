import assert from 'node:assert/strict';
import test from 'node:test';
import { build } from 'esbuild';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import { createTransitiveRemediationPlan } from '../out/core/advisories/transitiveRemediationPlan.js';
import { matchKevAdvisories } from '../out/core/advisories/kevMatch.js';
import { buildTransitiveRemediationPresentation } from '../out/host/transitiveRemediationPresentation.js';
import { isHostToWebviewMessage } from '../out/host/webviewProtocol.js';

function edge(name, targetNodeId) {
  return { name, requestedRange: '*', kind: 'runtime', targetNodeId, optional: false };
}

function node(name, path, { version, direct = false, edges = [] }) {
  return { name, version, range: direct ? '*' : '', dev: false, direct, path, deps: edges.map((entry) => entry.name), edges };
}

function pnpmGraph(nodes) {
  return { root: '/project', packageManager: 'pnpm', lockfileVersion: '9.0', nodes: new Map(nodes.map((entry) => [entry.path, entry])) };
}

const minimistIssue = {
  id: 'GHSA-XVCH-5GV4-984H',
  severity: 'critical',
  title: 'Prototype Pollution in minimist',
  url: 'https://github.com/advisories/GHSA-xvch-5gv4-984h',
  vulnerableVersions: '>=1.0.0 <1.2.6',
  identifiers: [{ type: 'GHSA', value: 'GHSA-XVCH-5GV4-984H' }],
};

// pnpm keys packages by version. rc moves to the minimist 1.2.8 that mkdirp
// already uses, so the only lockfile change is the 1.2.5 entry going away.
// optimist keeps an unrelated old copy that must not be named as the fix.
const before = pnpmGraph([
  node('rc', 'rc@1.2.8', { version: '1.2.8', direct: true, edges: [edge('minimist', 'minimist@1.2.5')] }),
  node('mkdirp', 'mkdirp@0.5.6', { version: '0.5.6', direct: true, edges: [edge('minimist', 'minimist@1.2.8')] }),
  node('minimist', 'minimist@1.2.5', { version: '1.2.5' }),
  node('minimist', 'minimist@1.2.8', { version: '1.2.8' }),
  node('optimist', 'optimist@0.6.1', { version: '0.6.1', direct: true, edges: [edge('minimist', 'minimist@0.0.10')] }),
  node('minimist', 'minimist@0.0.10', { version: '0.0.10' }),
]);
const after = pnpmGraph([
  node('rc', 'rc@1.2.8', { version: '1.2.8', direct: true, edges: [edge('minimist', 'minimist@1.2.8')] }),
  node('mkdirp', 'mkdirp@0.5.6', { version: '0.5.6', direct: true, edges: [edge('minimist', 'minimist@1.2.8')] }),
  node('minimist', 'minimist@1.2.8', { version: '1.2.8' }),
  node('optimist', 'optimist@0.6.1', { version: '0.6.1', direct: true, edges: [edge('minimist', 'minimist@0.0.10')] }),
  node('minimist', 'minimist@0.0.10', { version: '0.0.10' }),
]);

const snapshot = (graph, entries) => ({ graph, advisoriesByName: new Map([['minimist', entries]]), advisories: 'complete' });
const target = advisory => ({
  advisory, flaggedPackage: 'minimist', path: ['rc', 'minimist'], flaggedVersion: '1.2.5',
  patchedVersion: { status: 'known', version: '1.2.6' },
});
const presentationOptions = {
  analysisId: '0123456789abcdef0123456789abcdef',
  generatedAt: '2026-10-29T08:00:00.000Z',
  expiresAt: '2026-10-29T09:00:00.000Z',
  rootPackage: 'rc',
  currentVersion: '1.2.8',
  packageManager: 'pnpm',
  packageManagerVersion: '9.15.1',
  lifecycleScriptsEnabled: false,
  manifestPath: 'package.json',
  lockfilePath: 'pnpm-lock.yaml',
  targetedPackages: new Set(['minimist']),
  verification: { configured: false, suggestedScriptNames: [] },
};

test('a pnpm fix that reuses an installed version names that version and reaches the webview', () => {
  const installed = snapshot(before, [minimistIssue]);
  const proposed = snapshot(after, [minimistIssue]);
  const plan = createTransitiveRemediationPlan({
    rootPackageName: 'rc', targetAdvisories: [target(minimistIssue)],
    manifestUnchanged: true, before: installed, after: proposed,
  });
  assert.equal(plan.classification, 'full');
  const presentation = buildTransitiveRemediationPresentation({
    ...presentationOptions, plan, before: installed, after: proposed,
  });

  const minimist = presentation.changes.find((change) => change.packageName === 'minimist');
  assert.deepEqual(minimist.fromVersions, ['1.2.5']);
  assert.deepEqual(minimist.toVersions, ['1.2.8']);
  assert.equal(isHostToWebviewMessage({ status: 'remediation-plan', package: 'rc', plan: presentation }), true);
});

test('resolved, remaining and introduced transitive findings show tagged entries first', async () => {
  const ranges = [['Fixed', '<1.2.6'], ['Remaining', '*'], ['Introduced', '>=1.2.8']];
  const entries = ranges.flatMap(([label, vulnerableVersions], position) => [
    { id: position * 2 + 1, title: `${label} untagged critical`, severity: 'critical', vulnerableVersions,
      url: 'https://example.com/advisory' },
    { id: position * 2 + 2, title: `${label} tagged low`, severity: 'low', vulnerableVersions,
      url: 'https://example.com/advisory', identifiers: [{ type: 'CVE', value: `CVE-2026-${10001 + position}` }] },
  ]);
  const focused = (graph, version) => pnpmGraph([...graph.nodes.values()].filter(entry =>
    entry.name === 'rc' || entry.path === `minimist@${version}`));
  const installed = snapshot(focused(before, '1.2.5'), entries);
  const proposed = snapshot(focused(after, '1.2.8'), entries);
  const plan = createTransitiveRemediationPlan({
    rootPackageName: 'rc', targetAdvisories: entries.slice(0, 4).map(target),
    manifestUnchanged: true, before: installed, after: proposed,
  });
  const dates = Object.fromEntries(ranges.map((_, position) => [`CVE-2026-${10001 + position}`, '2026-12-01']));
  const index = { dates, aliases: {}, releasedAt: '2026-12-01T00:00:00Z' };
  const options = { ...presentationOptions, plan, before: installed, after: proposed };
  const presentation = buildTransitiveRemediationPresentation({ ...options,
    matchKev: advisories => matchKevAdvisories(advisories, new Map(), index) });
  const plain = buildTransitiveRemediationPresentation(options);
  assert.equal(presentation.outcome, plain.outcome);
  const message = { status: 'remediation-plan', package: 'rc', plan: presentation };
  assert.equal(isHostToWebviewMessage(message), true);
  for (const [position, list] of ['resolvedAdvisories', 'remainingAdvisories', 'introducedAdvisories'].entries()) {
    assert.equal(presentation[list].length, 2);
    assert.equal(presentation[list].find(entry => entry.severity === 'low').kevMatch.cve, `CVE-2026-${10001 + position}`);
    assert.deepEqual(presentation[list].map(({ kevMatch, ...entry }) => entry), plain[list]);
  }
  const invalid = structuredClone(message);
  invalid.plan.introducedAdvisories[0].kevMatch = { cve: 'invalid', dateAdded: '2026-12-01', relation: 'own' };
  assert.equal(isHostToWebviewMessage(invalid), false);

  const bundle = await build({ entryPoints: ['webview/src/components/TransitiveFixReview.tsx'], bundle: true, write: false,
    format: 'esm', platform: 'node', define: { 'process.env.NODE_ENV': '"production"' }, plugins: [{
      name: 'shared-react', setup(plugin) {
        plugin.onResolve({ filter: /^react(?:-dom)?(?:\/.*)?$/ }, args => ({ path: import.meta.resolve(args.path), external: true }));
      },
    }] });
  const { TransitiveFixReview } = await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`);
  const html = renderToStaticMarkup(createElement(TransitiveFixReview, { rootPackage: 'rc', subject: 'minimist',
    dependencyPath: ['rc', 'minimist'], state: { phase: 'plan', plan: presentation, reviewed: true } }));
  for (const [label] of ranges) {
    assert.match(html, new RegExp(`${label} tagged low[\\s\\S]*${label} untagged critical`));
  }
  assert.equal(html.match(/severity--kev/g)?.length, 3);
  assert.doesNotMatch(html, /View CISA entry|Dec 1, 2026/);
});
