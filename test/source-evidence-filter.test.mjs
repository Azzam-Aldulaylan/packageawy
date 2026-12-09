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
  await first.record(directory);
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
  for (const file of files) await first.record(path.join(root, file));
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
  await scan.record(path.join(root, 'vendor/tracked.css'));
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
  await scan.record(path.join(root, 'vendor/asset.svg'));
  scan.finish();
  assert.equal(shouldInvalidateSourceEvidence(platform, alias, path.join(alias, 'vendor/asset.svg')), true);
  trackSourceEvidenceFiles(platform, alias, 'usage').finish();
  assert.equal(shouldInvalidateSourceEvidence(platform, alias, path.join(alias, 'vendor/asset.svg')), false);
});

test('per-file evidence registration awaits native realpath without synchronous filesystem work', async t => {
  const { root, platform } = await fixture(t);
  const scan = trackSourceEvidenceFiles(platform, root, 'usage');
  const file = path.join(root, 'node_modules/pkg/asset.svg');
  let resolvePath;
  t.mock.method(fs.realpathSync, 'native', () => { throw new TypeError('sync resolution during record'); });
  t.mock.method(fs.realpath, 'native', (_file, callback) => { resolvePath = () => callback(null, file); });
  let registered = false;
  const pending = scan.record(file).then(() => { registered = true; });
  await Promise.resolve();
  assert.equal(registered, false);
  resolvePath();
  await pending;
  assert.equal(shouldInvalidateSourceEvidence(platform, root, file), true);
  scan.finish();
});

test('replacement registration resolves retargeted links and missing children afresh, then retires old targets', async t => {
  const { root, platform } = await fixture(t);
  const firstTarget = path.join(root, 'node_modules/first');
  const secondTarget = path.join(root, 'node_modules/second');
  await mkdir(firstTarget, { recursive: true });
  await mkdir(secondTarget, { recursive: true });
  const link = path.join(root, 'vendor');
  try { await symlink(firstTarget, link, 'dir'); }
  catch (error) {
    if (!['EPERM', 'EACCES', 'ENOSYS'].includes(error.code)) throw error;
    t.skip('symlinks unavailable'); return;
  }
  const first = trackSourceEvidenceFiles(platform, root, 'usage');
  await first.record(path.join(link, 'missing.svg'));
  first.finish();
  assert.equal(shouldInvalidateSourceEvidence(platform, root, path.join(firstTarget, 'missing.svg')), true);
  await rm(link);
  await symlink(secondTarget, link, 'dir');
  const replacement = trackSourceEvidenceFiles(platform, root, 'usage');
  await replacement.record(path.join(link, 'missing.svg'));
  assert.equal(shouldInvalidateSourceEvidence(platform, root, path.join(firstTarget, 'missing.svg')), true, 'retain prior evidence during replacement');
  replacement.finish();
  assert.equal(shouldInvalidateSourceEvidence(platform, root, path.join(firstTarget, 'missing.svg')), false);
  assert.equal(shouldInvalidateSourceEvidence(platform, root, path.join(secondTarget, 'missing.svg')), true);
  assert.equal(shouldInvalidateSourceEvidence(platform, root, path.join(link, 'missing.svg')), true);
  trackSourceEvidenceFiles(platform, root, 'usage').finish();
  assert.equal(shouldInvalidateSourceEvidence(platform, root, path.join(secondTarget, 'missing.svg')), false);
});

test('evidence permission failures retain lexical membership and unexpected errors still propagate', async t => {
  const { root, platform } = await fixture(t);
  const scan = trackSourceEvidenceFiles(platform, root, 'usage');
  const file = path.join(root, 'node_modules/pkg/asset.svg');
  let error = Object.assign(new Error('denied'), { code: 'EACCES' });
  t.mock.method(fs.realpath, 'native', (_file, callback) => callback(error));
  await scan.record(file);
  assert.equal(shouldInvalidateSourceEvidence(platform, root, file), true);
  error = new TypeError('unexpected');
  await assert.rejects(scan.record(file), cause => cause === error);
});

test('a stale scan cannot publish over a newer scan after async registration', async t => {
  const { root, platform } = await fixture(t);
  const old = trackSourceEvidenceFiles(platform, root, 'usage');
  const oldPath = path.join(root, 'node_modules/old.svg');
  let release;
  t.mock.method(fs.realpath, 'native', (file, callback) => {
    if (file === oldPath) release = () => callback(null, file);
    else callback(null, file);
  });
  const pending = old.record(oldPath);
  const current = trackSourceEvidenceFiles(platform, root, 'usage');
  await current.record(path.join(root, 'node_modules/current.svg'));
  current.finish();
  release();
  await pending;
  old.finish();
  assert.equal(shouldInvalidateSourceEvidence(platform, root, oldPath), false);
  assert.equal(shouldInvalidateSourceEvidence(platform, root, path.join(root, 'node_modules/current.svg')), true);
});
