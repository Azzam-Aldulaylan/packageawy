import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import test from 'node:test';
import { build } from 'esbuild';
import { browserSkip } from './helpers/browser.mjs';

const themes = {
  'vscode-dark': ['#1f1f1f', '#cccccc', '#a6a6a6', '#f14c4c'],
  'vscode-light': ['#ffffff', '#333333', '#616161', '#c72e2e'],
  'vscode-high-contrast': ['#000000', '#ffffff', '#ffffff', '#f14c4c'],
  'vscode-high-contrast-light': ['#ffffff', '#000000', '#333333', '#c72e2e'],
};

test('known exploited badges preserve the dashboard view and fit its installed vulnerability surfaces', {
  skip: browserSkip('Set PACKAGEAWY_CHROMIUM_PATH to run the known exploited browser checks'),
  timeout: 30_000,
}, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'packageawy-kev-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const css = await readFile('webview/src/styles.css', 'utf8');
  const bundle = await build({
    stdin: { resolveDir: process.cwd(), contents: `
      import { createElement } from 'react';
      import { createRoot } from 'react-dom/client';
      import { flushSync } from 'react-dom';
      import { App } from './webview/src/App.tsx';
      import { kevFindingKey } from './src/host/kevPresentation.ts';
      import { DEFAULT_PAGE_SIZE } from './src/host/pagination.ts';

      function finding(id, severity, path, title) {
        return {
          advisory: { id, title, severity, url: 'https://github.com/advisories/GHSA-9qr9-h5gf-34mp', vulnerableVersions: '<15.0.5' },
          path, flaggedPackage: path.at(-1), flaggedVersion: '15.0.4', patchedVersion: { status: 'known', version: '15.0.5' },
        };
      }
      function row(name, advisories) {
        return {
          name, advisories, current: '15.0.4', latest: '15.0.5', wanted: '15.0.4', upgradeTo: null, upgradeReason: null,
          worstSeverity: advisories[0]?.advisory.severity ?? null, dev: false, optional: false, range: '^15',
        };
      }
      const nested = finding(1, 'low', ['app-root', 'next'], 'Server component advisory');
      const own = finding(2, 'moderate', ['app-root'], 'Middleware advisory');
      const moderate = row('app-root', [own, nested]);
      const critical = Array.from({ length: DEFAULT_PAGE_SIZE }, (_, index) => {
        const name = 'fixture-' + String(index).padStart(2, '0');
        return row(name, [finding(index + 3, 'critical', [name], 'Critical finding')]);
      });
      const data = {
        rows: [...critical, moderate],
        project: { id: 'fixture', label: 'Fixture', manifestPath: 'package.json' }, canChangeProject: false,
        availability: { updates: 'complete', advisories: 'complete', unavailableUpdatePackages: [] },
        generatedAt: new Date().toISOString(), hygieneFindings: [], extensionVersion: 'test', builtAt: 'test',
      };
      const checkedAt = Date.now();
      const upstream = { cve: 'CVE-2025-55182', dateAdded: '2025-12-05', relation: 'upstream' };
      const direct = { cve: 'CVE-2025-29927', dateAdded: '2026-12-16', relation: 'own' };
      const state = { checkedAt, checking: false, unanswered: [], matches: {
        [kevFindingKey(nested)]: upstream, [kevFindingKey(own)]: direct,
      } };
      const receive = payload => flushSync(() => window.dispatchEvent(new MessageEvent('message', { data: payload })));
      const update = { status: 'kev-update', projectId: data.project.id, generatedAt: data.generatedAt };
      const query = selector => document.querySelector(selector);
      const click = selector => flushSync(() => {
        const button = query(selector);
        if (button === null) throw new Error('Missing button: ' + selector);
        button.click();
      });
      const names = () => Array.from(document.querySelectorAll('.packages__name-text'), node => node.textContent);
      const badgeCount = selector => document.querySelectorAll(selector + ' .severity--kev').length;
      const firstTitle = () => query('.advisory__title')?.textContent;
      const bounds = node => node.getBoundingClientRect();
      const report = query('pre');

      function contrast(node) {
        const color = getComputedStyle(node).color;
        const background = getComputedStyle(node).backgroundColor;
        const context = document.createElement('canvas').getContext('2d');
        function luminance(style) {
          context.fillStyle = style;
          context.fillRect(0, 0, 1, 1);
          const [red, green, blue] = [...context.getImageData(0, 0, 1, 1).data].map(channel => {
            const value = channel / 255;
            return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
          });
          return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
        }
        const colors = [luminance(color), luminance(background)].sort((a, b) => b - a);
        return (colors[0] + 0.05) / (colors[1] + 0.05);
      }
      try {
        const root = createRoot(query('#app'));
        flushSync(() => root.render(createElement(App)));
        const waiting = { ...state, checking: true, checkedAt: null, matches: {} };
        const opened = { ...data.project, id: 'opened', manifestPath: 'opened/package.json' };
        receive({ status: 'ready', data: { ...data, project: opened, kev: waiting } });
        const beforeList = names()[0];
        receive({ ...update, projectId: opened.id, kev: state });
        const unused = { beforeList, afterList: names()[0], page: query('[aria-current="page"]').textContent };
        const scrolled = { ...data.project, id: 'scrolled', manifestPath: 'scrolled/package.json' };
        receive({ status: 'ready', data: { ...data, project: scrolled, kev: waiting } });
        query('.packages').dispatchEvent(new Event('scroll'));
        receive({ ...update, projectId: scrolled.id, kev: state });
        const firstAfterScroll = names()[0];
        receive({ status: 'ready', data: { ...data, kev: waiting } });
        click('[aria-label="Next page"]');
        click('[aria-label="Show advisories for app-root"]');
        const disclosure = query('[aria-label="Hide advisories for app-root"]');
        disclosure.focus({ preventScroll: true });
        receive({ ...update, projectId: 'other', kev: state });
        receive({ ...update, generatedAt: 'older', kev: state });
        const ignoresOtherResults = badgeCount('.packages') === 0;
        receive({ ...update, kev: { ...state, matches: { [kevFindingKey(nested)]: upstream } } });
        const late = {
          names: names(), page: query('[aria-current="page"]').textContent, firstTitle: firstTitle(),
          focused: document.activeElement === disclosure, open: query('[aria-expanded="true"].disclosure') === disclosure,
          badges: badgeCount('.packages'), idButtons: [...document.querySelectorAll('.advisory__identifier')].map(button => button.textContent),
          line: query('.kev-details').textContent,
          linkFits: bounds(query('.kev-details__link')).right <= bounds(query('.packages-container')).right,
        };
        const rowBadge = query('.packages__name .severity--kev');
        const args = {
          contrast: contrast(rowBadge),
          uppercase: getComputedStyle(rowBadge).textTransform,
          badge: { top: bounds(rowBadge).top, right: bounds(rowBadge).right },
          nameBottom: bounds(query('.packages__name-text')).bottom,
          manageLeft: bounds(query('.packages__manage-button')).left,
          viewport: innerWidth,
        };
        receive({ ...update, kev: state });
        const sortedHeader = [...document.querySelectorAll('.sort-header')].find(button => button.textContent === 'Vulnerabilities');
        flushSync(() => sortedHeader.click());
        const sortedFirst = names()[0];
        const affected = [...document.querySelectorAll('.summary-card')].find(button => button.getAttribute('aria-label').startsWith('Affected packages'));
        flushSync(() => affected.click());
        const affectedFirst = names()[0];
        const attention = [...document.querySelectorAll('.summary-card')].find(button => button.getAttribute('aria-label').startsWith('Needs Attention'));
        flushSync(() => attention.click());
        const attentionFirst = names()[0];

        click('.packages__name-button');
        const previewBadges = badgeCount('.manage-vulnerabilities');
        const vulnerabilitiesTab = [...document.querySelectorAll('.manage-tabs [role="tab"]')].find(button => button.textContent.trim() === 'Vulnerabilities');
        flushSync(() => vulnerabilitiesTab.click());
        const cardTitles = [...document.querySelectorAll('.vuln-card__title')].map(node => node.textContent);
        const lines = [...document.querySelectorAll('.vuln-tab .kev-details')].map(node => node.textContent.trim());
        const card = query('.vuln-card');
        const link = query('.vuln-card .kev-details__link');
        const tabBadge = card.querySelector('.severity--kev');
        const cardFits = bounds(link).right <= bounds(card).right && bounds(tabBadge).right <= bounds(card).right;
        const upstreamCard = [...document.querySelectorAll('.vuln-card')].find(node => node.textContent.includes('Server component advisory'));
        const findingIds = [...upstreamCard.querySelectorAll('.advisory__identifier')].map(node => node.textContent);
        flushSync(() => link.click());
        const sent = window.outgoing.find(message => message.type === 'open-kev-entry');
        receive({ ...update, kev: { ...state, checkedAt: null, matches: {} } });
        const note = query('.vuln-tab__showing[role="status"]').textContent;
        const tableNote = query('.packages').textContent.includes(note);
        receive({ ...update, kev: null });
        const off = { badges: document.querySelectorAll('.severity--kev').length, note: query('.vuln-tab__showing[role="status"]') !== null,
          tabOpen: vulnerabilitiesTab.getAttribute('aria-selected') === 'true' };
        report.textContent = JSON.stringify({
          ignoresOtherResults, unused, firstAfterScroll, late, args, sortedFirst, affectedFirst, attentionFirst, previewBadges,
          cardTitles, lines, cardFits, findingIds, sent, note, tableNote, off,
          overflow: document.documentElement.scrollWidth > innerWidth,
        });
      } catch (error) {
        report.textContent = JSON.stringify({ error: error.stack });
      }` },
    bundle: true, write: false, platform: 'browser', jsx: 'automatic',
  });
  for (const [theme, [background, foreground, description, error]] of Object.entries(themes)) {
    for (const width of [360, 1120]) {
      const fixture = join(dir, `${theme}-${width}.html`);
      const contrastBorder = theme.includes('contrast') ? `--vscode-contrastBorder: ${foreground};` : '';
      await writeFile(fixture, `<!doctype html><style>${css}
        :root { --vscode-font-family: sans-serif; --vscode-font-size: 13px;
          --vscode-editor-background: ${background}; --vscode-editorWidget-background: ${background};
          --vscode-foreground: ${foreground}; --vscode-descriptionForeground: ${description};
          --vscode-editorError-foreground: ${error}; --vscode-editorWarning-foreground: ${description};
          --vscode-panel-border: ${description}; --vscode-textLink-foreground: ${foreground};
          --vscode-focusBorder: ${foreground}; ${contrastBorder} }
        </style><body class="${theme}"><div id="app"></div><pre hidden></pre><script>
        window.outgoing = [];
        window.acquireVsCodeApi = () => ({ postMessage: message => outgoing.push(message), getState() {}, setState() {} });
        </script><script>${bundle.outputFiles[0].text.replaceAll('</script', '<\\/script')}</script></body>`);
      const screenshotDir = process.env.PACKAGEAWY_KEV_SCREENSHOTS;
      const screenshot = screenshotDir ? [`--screenshot=${join(screenshotDir, `${theme}-${width}.png`)}`] : [];
      const { stdout } = await promisify(execFile)(process.env.PACKAGEAWY_CHROMIUM_PATH, [
        '--headless', '--no-sandbox', `--user-data-dir=${dir}`, `--window-size=${width},900`,
        '--dump-dom', ...screenshot, fixture,
      ], { maxBuffer: 5 * 1024 * 1024 });
      const metrics = JSON.parse(stdout.match(/<pre hidden="">(?:<!--.*?-->)?([^<]+)<\/pre>/)?.[1] ?? '{}');
      assert.equal(metrics.error, undefined, metrics.error);
      assert.equal(metrics.ignoresOtherResults, true);
      assert.deepEqual(metrics.unused, { beforeList: 'fixture-00', afterList: 'app-root', page: '1' });
      assert.equal(metrics.firstAfterScroll, 'fixture-00');
      assert.deepEqual(metrics.late.names, ['app-root']);
      assert.equal(metrics.late.page, '2');
      assert.equal(metrics.late.focused, true);
      assert.equal(metrics.late.open, true);
      assert.equal(metrics.late.firstTitle, 'Middleware advisory');
      assert.equal(metrics.late.badges, 2);
      assert.equal(metrics.late.linkFits, true);
      assert.match(metrics.late.line, /covers the impact of CVE-2025-55182/);
      assert.equal(metrics.late.idButtons.includes('CVE-2025-55182'), false);
      assert.equal(metrics.args.viewport, width);
      assert.ok(metrics.args.badge.top >= metrics.args.nameBottom, 'Badge sits under the package name');
      assert.ok(metrics.args.badge.right < metrics.args.manageLeft, 'Badge stays clear of Manage');
      assert.ok(metrics.args.contrast >= 4.5, `${theme} badge contrast: ${metrics.args.contrast}`);
      assert.equal(metrics.args.uppercase, 'none');
      assert.equal(metrics.sortedFirst, 'app-root');
      assert.equal(metrics.affectedFirst, 'app-root');
      assert.equal(metrics.attentionFirst, 'app-root');
      assert.equal(metrics.previewBadges, 2);
      assert.deepEqual(metrics.cardTitles, ['Middleware advisory', 'Server component advisory']);
      assert.match(metrics.lines[0], /Attackers have used this vulnerability. Added to CISA's list on Dec 16, 2026. View CISA entry/);
      assert.match(metrics.lines[1], /Added on Dec 5, 2025. View CISA entry/);
      assert.equal(metrics.findingIds.includes('CVE-2025-55182'), false);
      assert.equal(metrics.cardFits, true);
      assert.deepEqual({ ...metrics.sent, request: undefined }, {
        type: 'open-kev-entry', package: 'app-root', advisoryId: 2, path: ['app-root'], request: undefined,
      });
      assert.equal(metrics.note, "CISA's list could not be loaded.");
      assert.equal(metrics.tableNote, false);
      assert.deepEqual(metrics.off, { badges: 0, note: false, tabOpen: true });
      assert.equal(metrics.overflow, false);
    }
  }
});
