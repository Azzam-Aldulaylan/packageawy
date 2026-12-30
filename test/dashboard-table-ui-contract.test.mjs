import { readFileSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import assert from 'node:assert/strict';
import test from 'node:test';
import { build } from 'esbuild';
import { browserSkip } from './helpers/browser.mjs';

const read = (path) => readFileSync(join(process.cwd(), path), 'utf8');
const app = read('webview/src/App.tsx');
const packageTable = read('webview/src/components/PackageTable.tsx');
const summaryCards = read('webview/src/components/SummaryCards.tsx');
const styles = read('webview/src/styles.css');

test('dependency type All stays project-wide while narrowed results are reported separately', () => {
  assert.match(app, /return \{ \.\.\.contextualCounts, all: data\.rows\.length \};/);
  assert.match(app, /`\$\{filteredRows\.length\} of \$\{dependencyCountLabel\(data\.rows\.length\)\} match the current filters`/);
  assert.match(app, /className="dashboard__matching-results" aria-live="polite"/);
});

test('the dashboard groups health signals and inventory in named theme-aware surfaces', () => {
  assert.match(app, /className="dashboard__overview" aria-labelledby="dashboard-overview-title"/);
  assert.match(app, /className="dashboard__inventory" aria-labelledby="dashboard-inventory-title"/);
  assert.match(app, /<h2 id="dashboard-overview-title">Project health<\/h2>/);
  assert.match(app, /<h2 id="dashboard-inventory-title">Dependency inventory<\/h2>/);
  assert.match(styles, /\.dashboard__overview \{[\s\S]*?border-radius: 12px;[\s\S]*?background: var\(--dashboard-surface\);/);
  assert.match(styles, /\.dashboard__inventory \{[\s\S]*?border-radius: 12px;[\s\S]*?background: var\(--dashboard-surface\);/);
});

test('summary signals expose a strong selected state without relying on color alone', () => {
  assert.match(summaryCards, /aria-pressed=\{selected\}/);
  assert.match(summaryCards, /aria-label=\{`\$\{card\.label\}: \$\{card\.count\}\. \$\{card\.subtitle\}`\}/);
  assert.match(styles, /\.summary-card\[data-selected='true'\]::after/);
  assert.match(styles, /\.summary-card\[data-selected='true'\] \.summary-card__selection \{[\s\S]*?visibility: visible;/);
  assert.match(styles, /\.summary-card__subtitle \{[^}]*white-space: normal;/);
});

test('the dependency table is a keyboard-accessible scroll region with sticky themed headers', () => {
  assert.match(packageTable, /role="region" aria-label="Dependency packages" tabIndex=\{0\}/);
  assert.match(styles, /\.packages-container \{[\s\S]*?max-height:[^;]+;[\s\S]*?overflow: auto;/);
  assert.match(styles, /\.packages-container:focus-visible/);
  assert.match(styles, /\.packages thead th \{[\s\S]*?position: sticky;[\s\S]*?top: 0;[\s\S]*?z-index: 2;/);
  assert.match(styles, /background: var\(--vscode-sideBar-background, var\(--vscode-editor-background\)\);/);
});

test('Manage fits at the right edge of narrow tables and keeps its wide layout', {
  skip: browserSkip('Set PACKAGEAWY_CHROMIUM_PATH to check the dependency table layout'),
}, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'packageawy-table-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const bundle = await build({
    stdin: { contents: `
      import { createElement } from 'react';
      import { createRoot } from 'react-dom/client';
      import { flushSync } from 'react-dom';
      import { PackageTable } from './webview/src/components/PackageTable.tsx';
      const rows = Array.from({ length: 24 }, (_, index) => ({
        name: index ? '@example/dependency-' + index : '@typescript-eslint/eslint-plugin', current: '1.0.0', wanted: '1.0.0', latest: '1.0.0',
        range: '^1.0.0', advisories: [], worstSeverity: null,
      }));
      const root = createRoot(document.querySelector('main'));
      flushSync(() => root.render(createElement(PackageTable, {
        rows, unavailableUpdatePackages: new Set(), hygieneFindings: [], searchQuery: '', sortState: null,
      })));
      const region = document.querySelector('.packages-container');
      const button = document.querySelector('.packages__manage-button');
      const cell = button.closest('td');
      const name = document.querySelector('.packages__name-text');
      const header = document.querySelector('.packages__action-header');
      const rect = node => node.getBoundingClientRect();
      const bounds = () => ({
        left: rect(button).left - rect(region).left,
        right: rect(region).left + region.clientWidth - rect(button).right,
        nameGap: rect(cell).left - rect(name).right,
        cellWidth: rect(cell).width,
        cellRatio: rect(cell).width / rect(region.querySelector('table')).width,
        cellPosition: getComputedStyle(cell).position,
      });
      button.focus({ preventScroll: true });
      const initial = bounds();
      region.scrollLeft = 90;
      const scrolled = bounds();
      region.scrollTop = 120;
      const corner = rect(header);
      const hit = document.elementFromPoint(corner.left + corner.width / 2, corner.top + corner.height / 2);
      const headerOnTop = hit?.closest('th') === header;
      document.querySelector('pre').textContent = JSON.stringify({
        initial, scrolled, headerOnTop, headerTop: corner.top - rect(region).top, viewport: innerWidth,
        focusRing: button.matches(':focus-visible') && parseFloat(getComputedStyle(button).outlineWidth) === 2,
      });`, resolveDir: process.cwd() },
    bundle: true, write: false, platform: 'browser', jsx: 'automatic',
  });
  const fixture = join(dir, 'table.html');
  await writeFile(fixture, `<!doctype html><style>${styles}
    :root { --vscode-font-family: sans-serif; --vscode-font-size: 13px;
      --vscode-editor-background: #222; --vscode-foreground: #eee; --vscode-focusBorder: #fff; }
    ::-webkit-scrollbar { width: 15px; height: 15px; }
    </style><main class="dashboard__inventory"></main><pre></pre><script>${bundle.outputFiles[0].text.replaceAll('</script', '<\\/script')}</script>`);
  for (const width of [360, 445, 545, 1200]) {
    const { stdout } = await promisify(execFile)(process.env.PACKAGEAWY_CHROMIUM_PATH, [
      '--headless', '--no-sandbox', `--user-data-dir=${dir}`, `--window-size=${width},700`, '--dump-dom', fixture,
    ], { maxBuffer: 4 * 1024 * 1024 });
    const metrics = JSON.parse(stdout.match(/<pre>([^<]+)<\/pre>/)[1]);
    const { initial, scrolled, headerOnTop, headerTop, focusRing, viewport } = metrics;
    assert.equal(viewport, width);
    for (const measurement of [initial, scrolled]) {
      assert.ok(measurement.left >= 4 && measurement.right >= 4, `Manage and its focus ring fit at ${width}px`);
    }
    assert.equal(focusRing, true);
    assert.equal(headerOnTop, true, `The Action header stays on top at ${width}px: ${JSON.stringify(metrics)}`);
    assert.ok(Math.abs(headerTop) < 1);
    if (width < 1200) {
      assert.ok(initial.cellWidth < 120, `Action stays compact at ${width}px`);
      assert.ok(initial.nameGap > 0, `Manage clears the package name at ${width}px: ${JSON.stringify(initial)}`);
      assert.ok(Math.abs(initial.right - scrolled.right) < 1);
    } else {
      assert.equal(initial.cellPosition, 'static');
      assert.ok(Math.abs(initial.cellRatio - 0.22) < 0.01);
    }
  }
});

test('completed embedded reviews can yield without relaxing active-work gates', () => {
  assert.match(app, /const embeddedUpgradeCanYield = upgradeActive && analysis !== null && !confirmBusy;/);
  assert.match(app, /const embeddedRemovalCanYield = removeActive && removeAnalysis !== null && !removeBusy;/);
  assert.match(
    app,
    /const manageActionsDisabled =[\s\S]*?loading \|\|[\s\S]*?\(activeUpgrade !== null && !embeddedUpgradeCanYield\) \|\|[\s\S]*?remediationBusy \|\|[\s\S]*?cleanupState\.phase === 'analyzing' \|\|[\s\S]*?\(activeRemove !== null && !embeddedRemovalCanYield\);/
  );
  assert.match(
    app,
    /const manageUpgradeDisabled =[\s\S]*?remediationBusy \|\|[\s\S]*?confirmBusy \|\|[\s\S]*?removeBusy \|\|[\s\S]*?removalImpact\.phase === 'analyzing'/
  );
  assert.match(app, /actionsDisabled=\{manageActionsDisabled\}/);
  assert.match(app, /upgradeDisabled=\{manageUpgradeDisabled\}/);
});
