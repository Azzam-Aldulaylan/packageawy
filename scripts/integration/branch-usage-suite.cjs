// Run in a real Extension Host: a source event must survive the exact VS Code
// RelativePattern passed by DashboardPanel, even without a Git API subscription.
const assert = require('node:assert/strict');
const { writeFile } = require('node:fs/promises');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const vscode = require('vscode');

async function run() {
  const root = path.resolve(__dirname, '../..');
  const { panel, until, deferred } = await import(pathToFileURL(path.join(root, 'test/helpers/dashboard-startup.mjs')));
  const { VsCodePlatform } = require('../../out/host/platform/vscode/vsCodePlatform.js');
  const cleanup = [];
  let headChanged;
  const s = await panel({ after: fn => cleanup.push(fn) }, {
    workspace: process.env.PACKAGEAWY_BRANCH_WORKSPACE,
    configurePlatform(platform) {
      platform.watchFiles = VsCodePlatform.prototype.watchFiles;
      platform.watchGitHead = async (_path, listener) => {
        headChanged = listener;
        return { dispose() {} };
      };
      const fallback = platform.findFiles;
      platform.findFiles = search => search.include === '**/package.json' || search.include.includes('package-lock.json')
        ? fallback(search)
        : vscode.workspace.findFiles(new vscode.RelativePattern(path.join(search.folder.path, search.dir), search.include),
          search.exclude, search.maxResults).then(uris => uris.map(uri => uri.fsPath));
    },
  });
  try {
    const source = path.join(s.root, 'a/index.ts');
    await writeFile(source, "import 'clean-pkg';\n");
    await s.prepared(); s.gate.resolve(); await s.ready();
    await until(() => s.posted.some(m => m.status === 'cleanup-result'));
    await s.current.usageCoordinator.handleWhereUsed({ package: 'clean-pkg', sessionId: 'manage', attemptId: 'initial' });
    assert.equal(s.posted.findLast(m => m.status === 'usage-result').analysis.result.references.length, 1);
    const start = s.posted.length;
    await writeFile(source, '// branch B has no import\n');
    await new Promise(resolve => setTimeout(resolve, 2000));
    assert.ok(s.posted.slice(start).some(m => m.status === 'usage-superseded'),
      `real source change produced no usage recheck: ${JSON.stringify(s.posted.slice(start))}`);
    await until(() => s.posted.slice(start).some(m => m.status === 'usage-result'));
    assert.equal(s.posted.findLast(m => m.status === 'usage-result').analysis.result.references.length, 0);
    console.log('PASS: real VS Code source watcher rechecks visible usage with unchanged manifests');
    const load = s.current.loadProjectMeasured.bind(s.current);
    for (const order of ['HEAD first', 'source first', 'rapid switches']) {
      for (let branch = 0; branch < 2; branch++) {
        const gate = deferred(); cleanup.push(() => gate.resolve());
        let reading = false;
        s.current.loadProjectMeasured = async (...args) => { reading = true; await gate.promise; return load(...args); };
        const start = s.posted.length;
        const latest = () => s.posted.slice(start).findLast(m => m.status === 'usage-superseded');
        const result = () => s.posted.slice(start).findLast(m => m.status === 'usage-result');
        if (order !== 'source first') headChanged();
        const count = s.posted.filter(m => m.status === 'usage-superseded').length;
        await writeFile(source, branch === 0 ? "import 'clean-pkg';\n" : '// no import\n');
        await until(() => s.posted.filter(m => m.status === 'usage-superseded').length > count);
        if (order === 'source first') headChanged();
        await until(() => reading);
        if (order === 'rapid switches') headChanged();
        assert.ok(latest(), `${order}: Checking usage must retain the visible request`);
        assert.equal(result(), undefined, `${order}: usage must wait for the accepted branch reload`);
        gate.resolve();
        await until(() => result() !== undefined && result().attemptId === latest().attemptId);
        assert.equal(result().analysis.result.references.length, branch === 0 ? 1 : 0);
        assert.equal(s.posted.slice(start).some(m => m.status === 'usage-error'), false);
        console.log(`PASS: real file events, simulated ${order}, repeated switch ${branch + 1}`);
      }
    }
    console.log('Branch usage Extension Host scenarios: 7 passed, 0 failed');
  } finally {
    for (const fn of cleanup.reverse()) await fn();
  }
}
module.exports = { run };
