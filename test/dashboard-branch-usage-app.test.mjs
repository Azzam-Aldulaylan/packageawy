import assert from 'node:assert/strict';
import test from 'node:test';
import path from 'node:path';
import { writeFile } from 'node:fs/promises';
import { build } from 'esbuild';
import { createRequire } from 'node:module';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { appHarness } from './helpers/app-harness.mjs';
import { panel, deferred, until } from './helpers/dashboard-startup.mjs';
import { USAGE_FILE_WATCH_GLOB } from '../out/host/usage/workspaceFiles.js';

const bundle = await build({ entryPoints: ['webview/src/components/OverviewPanel.tsx'],
  bundle: true, write: false, platform: 'node', format: 'cjs', packages: 'external', jsx: 'automatic' });
const component = { exports: {} };
new Function('require', 'module', 'exports', bundle.outputFiles[0].text)(createRequire(import.meta.url), component, component.exports);
const manage = view => view.find('ManageDependencyModal')?.props;
const overview = view => renderToStaticMarkup(createElement(component.exports.OverviewPanel, {
  ...manage(view), actionsDisabled: false, upgradeDisabled: false, updateResolutionAvailable: true, advisoriesAvailable: true,
}));

for (const order of ['HEAD first', 'source first', 'rapid switches', 'running scan', 'source burst']) {
  test(`real panel and App: ${order} shows Checking usage then current references on repeated switches`, async t => {
    let receive;
    const queue = [];
    const drain = () => { while (receive && queue.length) receive(queue.shift()); };
    const view = appHarness(t, { postMessage(message) { queue.push(message); queueMicrotask(drain); } });
    const s = await panel(t, { onMessage: message => view.event(message) });
    await s.prepared(); s.gate.resolve(); receive = s.receive; drain();
    await until(() => view.find('Dashboard') && s.posted.some(m => m.status === 'cleanup-result'));
    const file = path.join(s.root, 'a/index.ts');
    await writeFile(file, "import 'clean-pkg';\n");
    s.current.usageCoordinator.invalidateProjectSource(s.current.selectedProject.id);
    // Keep real discovery for every branch reconciliation.
    s.platform.findFiles = async search => search.include === '**/package.json' ? [path.join(s.root, 'a/package.json')]
      : search.include.includes('package-lock.json') ? [path.join(s.root, 'a/package-lock.json')]
      : search.include.startsWith('**/*.{js') ? [file] : [];
    view.find('Dashboard').props.onOpenManage('clean-pkg'); view.render();
    await until(() => manage(view)?.usage.phase === 'done');
    assert.match(overview(view), /Used in 1 file/);
    const emitSource = () => s.watchers.findLast(w => !w.disposed && w.glob === USAGE_FILE_WATCH_GLOB).listener(file);
    const load = s.current.loadProjectMeasured.bind(s.current);
    for (let branch = 0; branch < 2; branch++) {
      const gate = deferred(); t.after(() => gate.resolve());
      let reading = false;
      s.current.loadProjectMeasured = async (...args) => { reading = true; await gate.promise; return load(...args); };
      const start = s.posted.length;
      let scan;
      if (order === 'running scan') {
        const read = s.platform.readFile;
        const scanGate = deferred(); t.after(() => scanGate.resolve());
        let scanning = false;
        s.platform.readFile = async p => { const bytes = await read(p); if (path.basename(p) === 'index.ts') { scanning = true; await scanGate.promise; } return bytes; };
        manage(view).onReanalyzeUsage('clean-pkg'); view.render();
        await until(() => scanning);
        scan = () => { s.platform.readFile = read; scanGate.resolve(); };
      }
      await writeFile(file, branch === 0 ? '// branch B\n' : "import 'clean-pkg';\n");
      if (order === 'source burst') {
        for (let event = 0; event < 100; event++) emitSource();
        assert.match(overview(view), /Checking usage…/);
        await until(() => manage(view)?.usage.phase === 'done');
        assert.match(overview(view), branch === 0 ? /No references found/ : /Used in 1 file/);
        assert.equal(s.posted.slice(start).filter(m => m.status === 'usage-superseded').length, 1);
        assert.equal(s.posted.slice(start).some(m => m.status === 'usage-error'), false);
        continue;
      }
      if (order === 'source first') emitSource();
      s.current.onGitHeadChanged();
      if (order !== 'source first') emitSource();
      if (order === 'rapid switches') {
        await until(() => reading);
        s.current.onGitHeadChanged(); emitSource();
      }
      assert.match(overview(view), /Checking usage…/);
      assert.doesNotMatch(overview(view), /Usage check failed/);
      await until(() => reading);
      scan?.(); gate.resolve();
      await until(() => manage(view)?.usage.phase === 'done');
      assert.match(overview(view), branch === 0 ? /No references found/ : /Used in 1 file/);
      assert.doesNotMatch(overview(view), /Checking usage…|Usage check failed/);
      assert.equal(s.posted.slice(start).some(m => m.status === 'usage-error'), false);
      // Visible usage settles before the separately queued background cleanup.
      // Let that pass finish: the next Reanalyze may otherwise join it after
      // its readFile call, so the next iteration's interceptor never sees a read.
      if (order === 'running scan') await until(() => s.posted.slice(start).some(m => m.status === 'cleanup-result' &&
        Date.parse(m.cacheExpiresAt) > Date.now()) && !s.current.usageCoordinator.isBusy());
    }
  });
}
