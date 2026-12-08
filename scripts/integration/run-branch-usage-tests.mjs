import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { runTests } from '@vscode/test-electron';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const directory = await mkdtemp(path.join(tmpdir(), 'pkg-branch-'));
try {
  await mkdir(path.join(directory, 'workspace'));
  await runTests({
    ...(process.env.VSCODE_EXECUTABLE_PATH ? { vscodeExecutablePath: process.env.VSCODE_EXECUTABLE_PATH } : {}),
    extensionDevelopmentPath: root,
    extensionTestsPath: path.join(root, 'scripts/integration/branch-usage-suite.cjs'),
    extensionTestsEnv: { NODE_OPTIONS: '', PACKAGEAWY_BRANCH_WORKSPACE: path.join(directory, 'workspace') },
    launchArgs: [path.join(directory, 'workspace'), '--disable-extensions', '--disable-workspace-trust',
      '--skip-welcome', '--skip-release-notes', `--user-data-dir=${directory}/profile`, `--extensions-dir=${directory}/extensions`],
  });
} finally {
  await rm(directory, { recursive: true, force: true });
}
