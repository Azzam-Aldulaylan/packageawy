import assert from 'node:assert/strict';
import { copyFile, chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { execFileSync, spawnSync } from 'node:child_process';
import { createServer } from 'node:https';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { runEditorTests } from './editor-process.mjs';

const require = createRequire(import.meta.url);
const { names, lockText } = require('./outside-fixture.cjs');
const repository = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const requested = process.argv.find(arg => arg.startsWith('--manager='))?.split('=')[1];
const managers = requested ? [requested] : ['npm', 'pnpm'];

function findOpenSSL() {
  const candidates = ['openssl'];
  if (process.platform === 'win32') {
    const folders = new Set([
      process.env.ProgramFiles, process.env['ProgramFiles(x86)'], process.env.ProgramW6432,
      'C:\\Program Files', 'C:\\Program Files (x86)',
    ].filter(Boolean));
    for (const folder of folders) {
      candidates.push(path.join(folder, 'Git', 'usr', 'bin', 'openssl.exe'));
      candidates.push(path.join(folder, 'Git', 'mingw64', 'bin', 'openssl.exe'));
    }
  }
  for (const candidate of candidates) {
    if (spawnSync(candidate, ['version'], { stdio: 'ignore', windowsHide: true }).status === 0) return candidate;
  }
  throw new Error('OpenSSL was not found. Install it on PATH or in a Git for Windows folder to run the outside watching suite.');
}

const openssl = findOpenSSL();

for (const manager of managers) {
  if (!['npm', 'pnpm'].includes(manager)) throw new Error(`Unsupported manager: ${manager}`);
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'paw-out-')));
  const literal = process.platform === 'win32' ? 'opened [literal] {folder}' : 'opened [literal] {folder} * ?';
  const opened = path.join(root, literal);
  const workspace = path.join(opened, 'workspace');
  const project = path.join(workspace, 'members', 'app');
  const home = path.join(root, 'home parents', 'nested', 'home');
  const profile = path.join(root, 'profile');
  const bin = path.join(root, 'toolchain');
  const requests = [];
  const certificatePath = path.join(root, 'registry-ca.pem');
  const keyPath = path.join(root, 'registry-key.pem');
  let server;
  try {
    execFileSync(openssl, [
      'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
      '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1',
      '-keyout', keyPath, '-out', certificatePath,
    ], { stdio: 'pipe', windowsHide: true });
    const tls = { key: await readFile(keyPath), cert: await readFile(certificatePath) };
    server = createServer(tls, (req, res) => {
      requests.push(req.url);
      const [route, ...parts] = decodeURIComponent(req.url).slice(1).split('/');
      if (!['default', 'scoped'].includes(route)) { res.writeHead(404).end(); return; }
      if (req.method === 'POST') { res.setHeader('Content-Type', 'application/json'); res.end('{}'); return; }
      const suffix = parts.at(-1);
      const name = parts.filter(part => !['latest', '1.0.0', '1.1.0', '2.0.0', '3.0.0'].includes(part)).join('/');
      if (!names.includes(name)) { res.writeHead(404).end(); return; }
      const versions = Object.fromEntries(['1.0.0', '1.1.0', '2.0.0', '3.0.0'].map(version => [version, {
        name, version, description: `Fixture ${name}`, license: 'MIT',
        ...(name === 'outside-pkg' && version !== '1.0.0' ? { peerDependencies: { 'outside-peer': '^1.0.0' } } : {}),
        dist: { tarball: 'http://127.0.0.1:1/unused.tgz', integrity: '' },
      }]));
      const latest = route === 'default' ? '2.0.0' : '3.0.0';
      const body = suffix === 'latest' ? versions[latest] : versions[suffix] ?? { name, 'dist-tags': { latest }, versions };
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify(body));
    });
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const base = `https://127.0.0.1:${server.address().port}`;
    const fixturePath = path.join(root, 'fixture.json');
    const fixture = {
      root, opened, workspace, project, home, manager, certificatePath, bin,
      replayPath: path.join(root, 'dashboard-replay.json'),
      defaultRegistry: `${base}/default/`, scopedRegistry: `${base}/scoped/`,
      gate: path.join(root, 'install-gate'), entered: path.join(root, 'install-entered'), release: path.join(root, 'install-release'),
    };
    await mkdir(project, { recursive: true });
    await mkdir(home, { recursive: true });
    const rootManifest = { name: 'outside-root', version: '1.0.0', private: true, ...(manager === 'npm' ? { workspaces: ['members/*'] } : {}) };
    const memberManifest = { name: 'outside-app', version: '1.0.0', private: true,
      packageManager: manager === 'npm' ? 'npm@10.0.0' : 'pnpm@9.0.0', dependencies: Object.fromEntries(names.map(name => [name, '1.0.0'])) };
    // Delay workspaceContains activation until the suite has set the host home.
    await writeFile(path.join(workspace, 'package.json.fixture'), JSON.stringify(rootManifest));
    await writeFile(path.join(project, 'package.json.fixture'), JSON.stringify(memberManifest));
    if (manager === 'pnpm') await writeFile(path.join(workspace, 'pnpm-workspace.yaml'), "packages:\n  - 'members/*'\n");
    await writeFile(path.join(home, '.npmrc'), `registry=${fixture.defaultRegistry}\n`);
    await writeFile(path.join(workspace, '.npmrc'), '');
    await writeFile(path.join(workspace, manager === 'npm' ? 'package-lock.json' : 'pnpm-lock.yaml'), lockText(manager, [['', rootManifest], ['members/app', memberManifest]], '1.0.0'));
    await mkdir(path.join(opened, '.vscode'));
    await writeFile(path.join(opened, '.vscode', 'settings.json'), JSON.stringify({
      'packageawy.security.publicAdvisoryCheck': false,
    }));
    await mkdir(path.join(profile, 'User'), { recursive: true });
    await writeFile(path.join(profile, 'User', 'settings.json'), JSON.stringify({
      'http.proxySupport': 'off',
      'extensions.autoUpdate': false, 'update.mode': 'none',
      // VS Code launches task terminals outside the extension host process.
      [`terminal.integrated.env.${{ darwin: 'osx', linux: 'linux', win32: 'windows' }[process.platform]}`]: {
        HOME: home, USERPROFILE: home,
      },
    }));
    await writeFile(fixturePath, JSON.stringify(fixture));
    const modules = path.join(bin, 'node_modules');
    await mkdir(bin);
    const node = path.join(bin, process.platform === 'win32' ? 'node.exe' : 'node');
    await copyFile(process.execPath, node);
    await chmod(node, 0o755);
    for (const [name, cli] of [['npm', 'npm-cli.js'], ['pnpm', 'pnpm.cjs']]) {
      const target = path.join(modules, name, 'bin', cli);
      await mkdir(path.dirname(target), { recursive: true });
      await writeFile(target, `require(${JSON.stringify(path.join(repository, 'scripts/integration/outside-fixture.cjs'))}).managerMain('${name}').catch(error => { console.error(error); process.exitCode = 1; });\n`);
    }
    if (process.platform !== 'win32') {
      await writeFile(path.join(bin, 'npm'), '#!/bin/sh\nexec "$(dirname "$0")/node" "$(dirname "$0")/node_modules/npm/bin/npm-cli.js" "$@"\n');
      await chmod(path.join(bin, 'npm'), 0o755);
    }
    // Explicit profile paths isolate editor settings while the app keeps its real home.
    // The suite sets HOME and USERPROFILE only in the extension host.
    // Reaching the suite and activating the extension verifies editor startup too.
    await runEditorTests({
      version: process.env.VSCODE_TEST_VERSION ?? 'stable',
      extensionDevelopmentPath: repository,
      extensionTestsPath: path.join(repository, 'scripts/integration/outside-watching-suite.cjs'),
      extensionTestsEnv: {
        NODE_EXTRA_CA_CERTS: certificatePath,
        NODE_OPTIONS: '', PATH: `${bin}${path.delimiter}${process.env.PATH ?? ''}`,
        PACKAGEAWY_EXTENSION_TEST: '1', PACKAGEAWY_OUTSIDE_FIXTURE: fixturePath, PACKAGEAWY_STUB_MODULES: modules,
      },
      launchArgs: [opened, '--disable-extensions', '--disable-workspace-trust', '--skip-welcome', '--skip-release-notes',
        // The render checks need animation frames even when the test editor is covered by another window.
        '--disable-backgrounding-occluded-windows', '--disable-background-timer-throttling',
        `--user-data-dir=${profile}`, `--extensions-dir=${path.join(root, 'extensions')}`],
    });
    // Replay the real editor messages under the test runner's Node version. VS Code 1.90 cannot load this JSDOM version.
    const { dashboardRender } = await import('../../test/helpers/dashboard-render.mjs');
    const replay = JSON.parse(await readFile(fixture.replayPath, 'utf8'));
    let unmount;
    const view = dashboardRender({ after: cleanup => { unmount = cleanup; } });
    try {
      for (const message of replay) view.replay([message]);
      assert.match(view.dialogText() ?? '', /What changed.*Project checks.*Undo upgrade/, 'The upgrade result must stay visible after the watcher settles');
    } finally {
      unmount();
    }
    console.log(`${manager}: local registry served ${requests.length} requests`);
  } finally {
    try {
      if (server?.listening) {
        server.closeAllConnections();
        await new Promise(resolve => server.close(resolve));
      }
    } finally {
      await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    }
  }
}
