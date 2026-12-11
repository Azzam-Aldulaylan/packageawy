import { watch } from 'node:fs';
import { mkdtemp, writeFile, rm, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { exactFileWatchMatcher } from '../../out/host/platform/exactFileWatchMatcher.js';

// Native shallow-parent sample in a disposable home fixture. This measures parent
// activity, not IDE event latency. The adapter tests exercise both IDE delivery paths.
const home = await realpath(await mkdtemp(path.join(tmpdir(), 'packageawy-home-watch-')));
let delivered = 0, accepted = 0;
const matches = exactFileWatchMatcher({ parent: home, pattern: '*', recursive: false, caseSensitivity: 'sensitive',
  files: [path.join(home, '.npmrc')], structuralPaths: [path.join(home, '.npmrc')] });
const watcher = watch(home, (event, name) => {
  delivered++;
  if (matches({ kind: event === 'change' ? 'change' : 'create', path: path.join(home, name.toString()) })) accepted++;
});
try {
  for (let i = 0; i < 100; i++) {
    const file = path.join(home, `${['.zsh_history', 'notes.txt', 'download.part', 'cache-entry'][i % 4]}-${i}`);
    await writeFile(file, 'created');
    await writeFile(file, 'updated');
    await rm(file);
  }
  await new Promise(resolve => setTimeout(resolve, 50));
  console.log(JSON.stringify({ activityFiles: 100, operations: 300, delivered, accepted, reloads: accepted }));
  if (delivered === 0 || accepted !== 0) process.exitCode = 1;
} finally { watcher.close(); await rm(home, { recursive: true, force: true }); }
