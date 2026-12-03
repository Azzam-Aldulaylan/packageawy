import assert from 'node:assert/strict';
import test from 'node:test';
import path from 'node:path';
import * as fs from 'node:fs/promises';
import { OUTSIDE_LINK_REFERENCE_REASON } from '../out/host/usage/outsideProjectLinks.js';
import { OutsideConfigProof, OutsideConfigReader, OUTSIDE_CONFIG_LIMITS, outsideConfigProofs } from '../out/host/usage/outsideConfigProof.js';
import { assessRemoval } from '../out/core/upgrade/removalAssessment.js';
import { findTypeScriptConfigFiles } from '../out/host/usage/workspaceFiles.js';
import { token } from './helpers/usage-coverage.mjs';

import { proofProject } from './helpers/outside-config.mjs';

for (const [name, mutate] of [
  ['equal-length bytes with restored timestamps', async f => {
    const before = await fs.stat(f.config);
    await fs.writeFile(f.config, '{"compilerOptions":[]}');
    await fs.utimes(f.config, before.atime, before.mtime);
  }],
  ['new root config', async f => { const file = path.join(f.root, 'tsconfig.new.json'); await f.put(file, '{}'); f.roots.push(file); }],
  ['deleted config', f => fs.unlink(f.config)],
  ['deleted directory in the chain', f => fs.rm(path.dirname(f.config), { recursive: true })],
  ['retargeted tool link with identical bytes', async f => {
    const target = path.join(f.base, 'other-tools'); await f.put(path.join(target, 'helper.js'), 'export {};');
    await fs.unlink(path.join(f.root, '.claude')); await fs.symlink(target, path.join(f.root, '.claude'), 'dir');
  }],
  ['retargeted config link with identical bytes', async f => {
    const original = await fs.readFile(f.config); const target = path.join(f.base, 'other.json');
    await f.put(target, original); await fs.unlink(f.config); await fs.symlink(target, f.config, 'file');
  }],
]) test(`proof rejects ${name} without a watcher event`, async t => {
  const f = await proofProject(t); if (!f) return;
  const links = await f.capture();
  assert.equal(links.referenced, false);
  assert.equal(await links.outsideConfigProof.revalidate(), true);
  await mutate(f);
  assert.equal(await links.outsideConfigProof.revalidate(), false);
});

for (const nearer of [true, false]) test(`proof detects ${nearer ? 'a nearer config package' : 'nested JSON added to a config package'}`, async t => {
  const f = await proofProject(t); if (!f) return;
  await f.put(f.config, '{"extends":"shared-config"}');
  const packageDir = path.join(f.base, 'node_modules/shared-config');
  await f.put(path.join(packageDir, 'base.json'), '{}');
  const links = await f.capture();
  assert.equal(links.referenced, false);
  if (nearer) await f.put(path.join(f.base, 'configs/node_modules/shared-config/base.json'), '{}');
  else await f.put(path.join(packageDir, 'nested/added.json'), '{}');
  assert.equal(await links.outsideConfigProof.revalidate(), false);
});

for (const code of ['EACCES', 'EPERM', 'EIO']) for (const operation of ['open', 'opendir', 'realpath']) {
  test(`${operation} ${code} is persistent scan uncertainty, then revokes a trusted proof`, async t => {
    const f = await proofProject(t); if (!f) return;
    if (operation === 'opendir') await f.put(f.config, '{"extends":"shared-config"}');
    let fail = true;
    const io = { ...fs, [operation]: async (...args) => {
      if (fail && String(args[0]).replaceAll('\\', '/').includes(operation === 'opendir' ? 'node_modules/shared-config' : 'configs/base.json')) {
        throw Object.assign(new Error('injected failure'), { code });
      }
      return fs[operation](...args);
    } };
    const links = await f.capture({ io });
    assert.equal(links.referenced, true);
    assert.equal(await links.outsideConfigProof.revalidate(), true, 'persistent uncertainty is not a stale loop');
    const results = await f.analyze({ outsideConfigFileSystem: io });
    for (const result of results.values()) {
      assert.equal(result.truncated, true);
      assert.ok(result.coverageReasons.includes(OUTSIDE_LINK_REFERENCE_REASON));
      assert.notEqual(assessRemoval({ usage: result, stillRequiredBy: [], peerRequirements: [] }).status, 'low-risk');
    }
    fail = false;
    const trusted = await f.capture({ io });
    fail = true;
    assert.equal(await trusted.outsideConfigProof.revalidate(), false, 'newly uncheckable trusted evidence is stale');
  });
}

test('relative extends probes treat directories, ENOENT and ENOTDIR as expected misses', async t => {
  const f = await proofProject(t); if (!f) return;
  const directory = path.join(f.base, 'configs/child');
  await f.put(path.join(directory, 'tsconfig.json'), '{}');
  await f.put(f.config, '{"extends":["./child","./absent","./base.json/nested"]}');
  const links = await f.capture();
  assert.equal(links.referenced, false);
  assert.equal(await links.outsideConfigProof.revalidate(), true);
});

test('an injected EISDIR for a file probe is an expected mismatch', async t => {
  const f = await proofProject(t); if (!f) return;
  const io = { ...fs, open: async (file, ...args) => {
    if (file === f.config) throw Object.assign(new Error('directory'), { code: 'EISDIR' });
    return fs.open(file, ...args);
  } };
  const links = await f.capture({ io });
  assert.equal(links.referenced, false);
  assert.equal(await links.outsideConfigProof.revalidate(), true);
});

for (const [limit, value, setup] of [
  ['fileBytes', 8, async () => {}],
  ['totalBytes', 40, async () => {}],
  ['roots', 1, async () => {}],
  ['probes', 1, async () => {}],
  ['extensions', 0, async () => {}],
  ['directories', 1, async f => { await f.put(f.config, '{"extends":"shared-config"}'); await f.put(path.join(f.base, 'node_modules/shared-config/nested/base.json'), '{}'); }],
  ['entries', 1, async f => { await f.put(f.config, '{"extends":"shared-config"}'); await f.put(path.join(f.base, 'node_modules/shared-config/a.json'), '{}'); await f.put(path.join(f.base, 'node_modules/shared-config/b.json'), '{}'); }],
  ['depth', 1, async f => { await f.put(f.config, '{"extends":"shared-config"}'); await f.put(path.join(f.base, 'node_modules/shared-config/a/b/base.json'), '{}'); }],
  ['packageFiles', 1, async f => { await f.put(f.config, '{"extends":"shared-config"}'); await f.put(path.join(f.base, 'node_modules/shared-config/a.json'), '{}'); await f.put(path.join(f.base, 'node_modules/shared-config/b.json'), '{}'); }],
]) test(`exceeding ${limit} preserves incomplete coverage without an unused removal claim`, async t => {
  const f = await proofProject(t); if (!f) return;
  await setup(f);
  const results = await f.analyze({ outsideConfigLimits: { ...OUTSIDE_CONFIG_LIMITS, [limit]: value } });
  assert.equal(results.get('unused').truncated, true);
  assert.ok(results.get('unused').coverageReasons.includes(OUTSIDE_LINK_REFERENCE_REASON));
  assert.notEqual(assessRemoval({ usage: results.get('unused'), stillRequiredBy: [], peerRequirements: [] }).status, 'low-risk');
});

test('root discovery requests 501 results and rejects the deduplicated union above 500', async t => {
  const f = await proofProject(t); if (!f) return;
  let query;
  const found = await findTypeScriptConfigFiles({ findFiles: async value => { query = value; return Array.from({ length: 501 }, (_, i) => path.join(f.root, `tsconfig.${i}.json`)); } }, {}, '', token);
  assert.equal(query.maxResults, 501);
  assert.equal((await f.capture({ findConfigs: async () => found })).referenced, true);
  assert.equal((await f.capture({ findConfigs: async () => found.slice(0, 499) })).referenced, true, 'existing roots and jsconfig count too');
  assert.deepEqual(OUTSIDE_CONFIG_LIMITS, { fileBytes: 2097152, totalBytes: 16777216, roots: 500, probes: 2000, directories: 500, entries: 10000, depth: 16, extensions: 512, packageFiles: 200 });
});

test('each bounded read shrinks to the remaining total allowance plus one', async t => {
  const f = await proofProject(t); if (!f) return;
  const first = path.join(f.base, 'one.json'), second = path.join(f.base, 'two.json');
  await f.put(first, '12345678'); await f.put(second, '12345678');
  const requested = [];
  const io = { ...fs, open: async (...args) => {
    const handle = await fs.open(...args);
    return { stat: () => handle.stat(), close: () => handle.close(), read: (...readArgs) => {
      requested.push(readArgs[2]); return handle.read(...readArgs);
    } };
  } };
  const reader = new OutsideConfigReader(() => false, io, { ...OUTSIDE_CONFIG_LIMITS, fileBytes: 16, totalBytes: 12 });
  assert.equal(await reader.file(first), '12345678');
  await assert.rejects(reader.file(second));
  assert.equal(requested[0], 13);
  assert.equal(requested.at(-1), 5);
  assert.equal(reader.uncertain, true);
});

for (const boundary of ['enumeration', 'extends', 'resolution']) test(`cancellation inside ${boundary} stops the walk`, async t => {
  const f = await proofProject(t); if (!f) return;
  await f.put(f.config, boundary === 'extends' ? '{"extends":["./a","./b"]}' : '{"extends":"shared-config"}');
  await f.put(path.join(f.base, 'node_modules/shared-config/base.json'), '{}');
  let cancelled = false, calls = 0;
  const operation = boundary === 'enumeration' ? 'opendir' : boundary === 'extends' ? 'open' : 'realpath';
  const io = { ...fs, [operation]: async (...args) => {
    calls++;
    const value = await fs[operation](...args);
    if (String(args[0]).replaceAll('\\', '/').includes(boundary === 'enumeration' ? 'node_modules/shared-config' : 'configs/base.json')) cancelled = true;
    return value;
  } };
  await f.capture({ io, cancelled: () => cancelled });
  assert.equal(cancelled, true);
  assert.ok(calls < 20, 'cancellation stops further traversal');
});

test('a change during scanning refuses publication and proof data never enters the result', async t => {
  const f = await proofProject(t); if (!f) return;
  const read = f.platform.readFile;
  f.platform.readFile = async file => {
    if (file.endsWith('main.js')) await f.put(f.config, '{"compilerOptions":[]}');
    return read(file);
  };
  await assert.rejects(f.analyze(), { name: 'STALE_ANALYSIS' });
  f.platform.readFile = read;
  const results = await f.analyze();
  assert.equal(outsideConfigProofs(results.values()).length, 1, 'one exact proof is shared across a scan');
  assert.equal(JSON.stringify([...results]).includes(f.base), false);
});

test('validation shares in-flight work but never reuses a completed success', async () => {
  let release, runs = 0;
  const proof = new OutsideConfigProof(async () => { runs++; await new Promise(resolve => { release = resolve; }); return true; });
  const first = proof.revalidate(), joined = proof.revalidate();
  assert.equal(first, joined); assert.equal(runs, 1);
  release(); await first;
  const next = proof.revalidate(); assert.equal(runs, 2);
  release(); await next;
});

test('projects without outside links never discover or revalidate configs', async t => {
  const f = await proofProject(t); if (!f) return;
  await fs.unlink(path.join(f.root, '.claude'));
  let discoveries = 0;
  const links = await f.capture({ findConfigs: async () => { discoveries++; return f.roots; } });
  assert.equal(links.outsideConfigProof, undefined);
  assert.equal(discoveries, 0);
});

test('unsupported config file types are uncertainty and are never opened', async t => {
  const f = await proofProject(t); if (!f) return;
  const info = { isFile: () => false, isDirectory: () => false, isSymbolicLink: () => false };
  let opened = false;
  const io = { ...fs, lstat: async file => file === f.config ? info : fs.lstat(file),
    open: async (file, ...args) => { if (file === f.config) opened = true; return fs.open(file, ...args); },
  };
  const result = await f.analyze({ outsideConfigFileSystem: io });
  assert.equal(result.get('unused').truncated, true);
  assert.equal(opened, false);
});

test('root discovery failure stays incomplete while newly failed trusted discovery is stale', async t => {
  const f = await proofProject(t); if (!f) return;
  let fail = true;
  const findConfigs = async () => {
    if (fail) throw Object.assign(new Error('injected'), { code: 'EACCES' });
    return f.roots;
  };
  const incomplete = await f.capture({ findConfigs });
  assert.equal(incomplete.referenced, true);
  assert.equal(await incomplete.outsideConfigProof.revalidate(), true);
  fail = false;
  const trusted = await f.capture({ findConfigs });
  fail = true;
  assert.equal(await trusted.outsideConfigProof.revalidate(), false);
});

test('a config file close failure is incomplete during capture and stale after trust', async t => {
  const f = await proofProject(t); if (!f) return;
  let fail = true;
  const io = { ...fs, open: async (file, ...args) => {
    const handle = await fs.open(file, ...args);
    return { stat: () => handle.stat(), read: (...args) => handle.read(...args), close: async () => {
      await handle.close();
      if (file === f.config && fail) throw Object.assign(new Error('injected'), { code: 'EIO' });
    } };
  } };
  const incomplete = await f.capture({ io });
  assert.equal(incomplete.referenced, true);
  assert.equal(await incomplete.outsideConfigProof.revalidate(), true);
  fail = false;
  const trusted = await f.capture({ io });
  fail = true;
  assert.equal(await trusted.outsideConfigProof.revalidate(), false);
});

test('validation cancels inside bounded reads and can be checked again by a later consumer', async t => {
  const f = await proofProject(t); if (!f) return;
  let validating = false, current = true, reads = 0;
  const io = { ...fs, open: async (file, ...args) => {
    const handle = await fs.open(file, ...args);
    return { stat: () => handle.stat(), close: () => handle.close(), read: async (...args) => {
      const result = await handle.read(...args);
      if (validating) { reads++; current = false; }
      return result;
    } };
  } };
  const links = await f.capture({ io });
  validating = true;
  assert.equal(await links.outsideConfigProof.revalidate(() => current), false);
  assert.equal(reads, 1);
  validating = false; current = true;
  assert.equal(await links.outsideConfigProof.revalidate(() => current), true);
});

test('one cancelled validation consumer does not stop a joined active consumer', async () => {
  let release, firstCurrent = true;
  const gate = new Promise(resolve => { release = resolve; });
  const proof = new OutsideConfigProof(async cancelled => { await gate; return !cancelled(); });
  const first = proof.revalidate(() => firstCurrent);
  const joined = proof.revalidate(() => true);
  assert.equal(first, joined);
  firstCurrent = false;
  release();
  assert.equal(await joined, true);
});

test('the default entry budget stops an incrementally enumerated directory above 10000 entries', async t => {
  const f = await proofProject(t); if (!f) return;
  await f.put(f.config, '{"extends":"shared-config"}');
  const directory = path.join(f.base, 'node_modules/shared-config');
  let yielded = 0;
  const io = { ...fs, opendir: async file => file === directory ? {
    close: async () => {},
    async *[Symbol.asyncIterator]() {
      for (let i = 0; i < 20000; i++) {
        yielded++;
        yield { name: `file-${i}.txt`, isFile: () => true, isDirectory: () => false, isSymbolicLink: () => false };
      }
    },
  } : fs.opendir(file) };
  const result = (await f.analyze({ outsideConfigFileSystem: io })).get('unused');
  assert.equal(result.truncated, true);
  assert.ok(result.coverageReasons.includes(OUTSIDE_LINK_REFERENCE_REASON));
  assert.equal(yielded, 2 * (OUTSIDE_CONFIG_LIMITS.entries + 1), 'capture and validation each stop at the first excess entry');
});

test('the default depth budget stops a real package tree beyond depth 16', async t => {
  const f = await proofProject(t); if (!f) return;
  await f.put(f.config, '{"extends":"shared-config"}');
  await f.put(path.join(f.base, 'node_modules/shared-config', ...Array(17).fill('nested'), 'base.json'), '{}');
  const result = (await f.analyze()).get('unused');
  assert.equal(result.truncated, true);
  assert.ok(result.coverageReasons.includes(OUTSIDE_LINK_REFERENCE_REASON));
  assert.notEqual(assessRemoval({ usage: result, stillRequiredBy: [], peerRequirements: [] }).status, 'low-risk');
});

test('64 monorepo packages sharing a bare extends stay complete with one read per path per pass', async t => {
  const f = await proofProject(t); if (!f) return;
  const shared = path.join(f.root, 'node_modules/@repo/tsconfig/base.json');
  await f.put(shared, '{}');
  for (let i = 0; i < 64; i++) {
    const file = path.join(f.root, `packages/p${i}/tsconfig.json`);
    await f.put(file, '{"extends":"@repo/tsconfig/base.json"}');
    f.roots.push(file);
  }
  const reads = new Map(), directories = new Map();
  const io = { ...fs,
    open: async (file, ...args) => { reads.set(file, (reads.get(file) ?? 0) + 1); return fs.open(file, ...args); },
    opendir: async (directory, ...args) => {
      directories.set(directory, (directories.get(directory) ?? 0) + 1);
      return fs.opendir(directory, ...args);
    },
  };
  const links = await f.capture({ io });
  assert.equal(links.referenced, false);
  assert.equal(reads.get(shared), 1);
  assert.equal(directories.get(path.dirname(shared)), 1);
  assert.equal(Math.max(...directories.values()), 1, 'shared missing ancestors are cached as well');
  assert.equal(await links.outsideConfigProof.revalidate(), true);
  assert.equal(reads.get(shared), 2, 'a new validation pass reads again');
  const usage = (await f.analyze()).get('unused');
  assert.equal(usage.truncated, false);
  assert.equal(assessRemoval({ usage, stillRequiredBy: [], peerRequirements: [] }).status, 'low-risk');
});

test('missing directories do not consume the enumeration budget and misses are cached', async t => {
  const f = await proofProject(t); if (!f) return;
  const reader = new OutsideConfigReader(() => false, fs, { ...OUTSIDE_CONFIG_LIMITS, directories: 1, probes: 1 });
  for (let i = 0; i < 600; i++) assert.equal(await reader.directory(path.join(f.base, `absent-${i}`), 0), null);
  assert.ok(await reader.directory(f.root, 0));
  assert.ok(await reader.directory(f.root, 0), 'a cached directory does not use another enumeration');
  const missing = path.join(f.base, 'missing.json');
  assert.equal(await reader.file(missing), null);
  assert.equal(await reader.file(missing), null, 'a cached miss does not use another file probe');
  assert.equal(reader.uncertain, false);
});

test('unstable 501-of-600 root discovery publishes incomplete coverage without STALE_ANALYSIS', async t => {
  const f = await proofProject(t); if (!f) return;
  const all = Array.from({ length: 600 }, (_, i) => path.join(f.root, `tsconfig.${i}.json`));
  const original = f.platform.findFiles;
  let discoveries = 0;
  f.platform.findFiles = async (query, token) => {
    if (query.include !== '**/{tsconfig,jsconfig}*.json') return original(query, token);
    // A reproducible shuffled subset changes on every search, like capped VS Code discovery.
    const offset = discoveries++ * 103;
    return Array.from({ length: 501 }, (_, i) => all[(i * 197 + offset) % all.length]);
  };
  for (let i = 0; i < 3; i++) {
    const results = await f.analyze();
    assert.equal(results.get('unused').truncated, true);
    assert.ok(results.get('unused').coverageReasons.includes(OUTSIDE_LINK_REFERENCE_REASON));
    assert.equal(await outsideConfigProofs(results.values())[0].revalidate(), true);
  }
  assert.equal(discoveries, 9, 'each scan and validation completes without retrying discovery');
});

test('config rediscovery uses validation cancellation rather than the finished scan token', async t => {
  const f = await proofProject(t); if (!f) return;
  let scanCancelled = false, current = true, validating = false, validationToken;
  const original = f.platform.findFiles;
  f.platform.findFiles = async (query, token) => {
    if (validating && query.include === '**/{tsconfig,jsconfig}*.json') {
      validationToken = token;
      assert.equal(token.isCancellationRequested, false, 'the original scan token is already cancelled');
      current = false;
      assert.equal(token.isCancellationRequested, true, 'the current validation consumer controls cancellation');
    }
    return original(query, token);
  };
  const results = await f.analyze({ token: { get isCancellationRequested() { return scanCancelled; }, onCancellationRequested: () => ({ dispose() {} }) } });
  const proof = outsideConfigProofs(results.values())[0];
  scanCancelled = true;
  assert.equal(await proof.revalidate(), true, 'a completed scan token cannot cancel a new validation');
  validating = true;
  assert.equal(await proof.revalidate(() => current), false);
  assert.ok(validationToken);
});

test('pending config rediscovery notifies the editor when validation loses its last consumer', async t => {
  const f = await proofProject(t); if (!f) return;
  const results = await f.analyze();
  const proof = outsideConfigProofs(results.values())[0];
  const original = f.platform.findFiles;
  let current = true, notified = false;
  f.platform.findFiles = async (query, token) => {
    if (query.include !== '**/{tsconfig,jsconfig}*.json') return original(query, token);
    await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('editor search did not receive cancellation')), 1000);
      const subscription = token.onCancellationRequested(() => {
        notified = true; clearTimeout(timeout); subscription.dispose(); resolve();
      });
      current = false;
    });
    return [];
  };
  assert.equal(await proof.revalidate(() => current), false);
  assert.equal(notified, true);
});
