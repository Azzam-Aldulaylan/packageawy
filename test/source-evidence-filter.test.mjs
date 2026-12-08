import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import { mkdtemp, mkdir, writeFile, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { trackSourceEvidenceFiles, shouldInvalidateSourceEvidence, watchSourceEvidenceFiles } from '../out/host/usage/sourceEvidenceFiles.js';
import { USAGE_FILE_WATCH_FILTER } from '../out/host/usage/workspaceFiles.js';
import { fileWatchMatcher } from '../out/host/platform/fileWatchFilter.js';
import { CONFIG_FILE_GLOBS } from '../out/core/usage/configHeuristics.js';

async function fixture(t) {
  const root = await mkdtemp(path.join(tmpdir(), 'packageawy-watch-filter-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return { root, platform: {} };
}

test('directory membership evidence reaches the watcher and invalidator until retired', async t => {
  const { root, platform } = await fixture(t);
  let matcher;
  platform.watchFiles = (_base, _glob, _listener, filter) => {
    matcher = fileWatchMatcher(root, filter);
    return { dispose() {}, updatePaths: (paths, replace) => matcher.updatePaths(paths, replace) };
  };
  const watch = watchSourceEvidenceFiles(platform, root, () => {});
  t.after(() => watch.dispose());
  const directory = path.join(root, 'vendor/locales.ts');
  const child = path.join(directory, 'nested/new.txt');
  const first = trackSourceEvidenceFiles(platform, root, 'usage');
  first.record(directory);
  await Promise.resolve();
  assert.equal(matcher.matches(child), true, 'in-flight directory membership must cross the host filter');
  assert.equal(shouldInvalidateSourceEvidence(platform, root, child), true);
  assert.equal(matcher.matches(path.join(root, 'vendor')), true, 'moving an evidence ancestor matters');
  assert.equal(matcher.matches(path.join(root, 'vendor/locales.ts-other/new.txt')), false, 'segment boundary');
  first.finish();
  const replacement = trackSourceEvidenceFiles(platform, root, 'usage');
  await Promise.resolve();
  assert.equal(matcher.matches(child), true, 'retain previous membership during replacement');
  replacement.finish();
  await Promise.resolve();
  assert.equal(matcher.matches(child), false, 'retire old membership');
  assert.equal(shouldInvalidateSourceEvidence(platform, root, child), false);
});

test('path-only structural events retain possible included directories, including dotted and deleted paths', async t => {
  const { root, platform } = await fixture(t);
  const matcher = fileWatchMatcher(root, USAGE_FILE_WATCH_FILTER);
  for (const directory of ['', 'src', 'moved/src', 'src.v2', 'assets.json/nested']) {
    const absolute = path.join(root, directory);
    assert.equal(matcher.matches(absolute), true, directory);
    assert.equal(shouldInvalidateSourceEvidence(platform, root, absolute), true, directory);
  }
  assert.equal(matcher.matches(path.join(root, '../outside')), false);
});

test('source filtering rejects excluded output and retains possible directories and supported inputs', async t => {
  const { root, platform } = await fixture(t);
  const scan = trackSourceEvidenceFiles(platform, root, 'usage');
  scan.finish();
  const accepts = file => shouldInvalidateSourceEvidence(platform, root, path.join(root, file));
  for (const file of ['node_modules/pkg/index.js', 'vendor/style.css', 'dist/main.ts']) assert.equal(accepts(file), false, file);
  for (const file of ['debug.log', 'README.md', 'generated/result.json', 'generated/image.svg', 'extensionless',
    'src/main.ts', 'src/main.jsx', 'src/page.vue', 'src/page.svelte', 'src/page.astro', 'src/page.mdx',
    'src/style.css', 'src/style.scss', 'src/style.sass', 'src/style.less', 'src/style.styl', 'src/style.stylus',
    'src/style.pcss', 'src/style.postcss', 'packages/app/tsconfig.build.json', 'packages/app/jsconfig.json',
    ...CONFIG_FILE_GLOBS.map(glob => glob.replaceAll('*', 'test'))]) assert.equal(accepts(file), true, file);
  // Literal directory names must not be interpreted as glob syntax.
  const matcher = fileWatchMatcher(path.join(root, '[app]{x}'), USAGE_FILE_WATCH_FILTER);
  assert.equal(matcher.matches(path.join(root, '[app]{x}/src/main.ts')), true);
  assert.equal(matcher.matches(path.join(root, 'a/src/main.ts')), false);
});

test('tracked assets, extensionless files, excluded targets and resolution misses stay watched through replacement', async t => {
  const { root, platform } = await fixture(t);
  const files = ['vendor/asset.svg', 'vendor/style-fragment', 'vendor/missing.import.scss', 'node_modules/pkg/plugin.cjs'];
  const accepts = file => shouldInvalidateSourceEvidence(platform, root, path.join(root, file));
  const first = trackSourceEvidenceFiles(platform, root, 'usage');
  for (const file of files) first.record(path.join(root, file));
  for (const file of files) assert.equal(accepts(file), true, `in-flight ${file}`);
  first.finish();
  const replacement = trackSourceEvidenceFiles(platform, root, 'usage');
  for (const file of files) assert.equal(accepts(file), true, `retained ${file}`);
  replacement.finish(false);
  for (const file of files) assert.equal(accepts(file), true, `cancelled replacement ${file}`);
  trackSourceEvidenceFiles(platform, root, 'usage').finish();
  for (const file of files) assert.equal(accepts(file), false, `retired ${file}`);
});

test('rejected dependency events do no synchronous filesystem resolution even with tracked evidence', async t => {
  const { root, platform } = await fixture(t);
  await mkdir(path.join(root, 'vendor'));
  await writeFile(path.join(root, 'vendor/tracked.css'), '.x {}');
  const scan = trackSourceEvidenceFiles(platform, root, 'usage');
  scan.record(path.join(root, 'vendor/tracked.css'));
  scan.finish();
  const realpath = fs.realpathSync.native;
  let resolutions = 0;
  fs.realpathSync.native = (...args) => { resolutions++; return realpath(...args); };
  try {
    for (let index = 0; index < 1000; index++) {
      assert.equal(shouldInvalidateSourceEvidence(platform, root, path.join(root, `node_modules/pkg/${index}.js`)), false);
    }
    assert.equal(shouldInvalidateSourceEvidence(platform, root, path.join(root, 'vendor/tracked.css')), true);
    assert.equal(resolutions, 0);
  } finally { fs.realpathSync.native = realpath; }
});

test('a workspace symlink inside its canonical root retains lexical asset events', async t => {
  const { root, platform } = await fixture(t);
  const alias = path.join(root, 'workspace-link');
  try { await symlink(root, alias, 'dir'); }
  catch (error) {
    if (!['EPERM', 'EACCES', 'ENOSYS'].includes(error.code)) throw error;
    t.skip('symlinks unavailable'); return;
  }
  const scan = trackSourceEvidenceFiles(platform, alias, 'usage');
  scan.record(path.join(root, 'vendor/asset.svg'));
  scan.finish();
  assert.equal(shouldInvalidateSourceEvidence(platform, alias, path.join(alias, 'vendor/asset.svg')), true);
  trackSourceEvidenceFiles(platform, alias, 'usage').finish();
  assert.equal(shouldInvalidateSourceEvidence(platform, alias, path.join(alias, 'vendor/asset.svg')), false);
});
