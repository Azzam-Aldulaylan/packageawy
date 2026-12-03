import path from 'node:path';
import * as fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { OutsideProjectLinks } from '../../out/host/usage/outsideProjectLinks.js';
import { analyzeDependencyUsage } from '../../out/host/usage/usageAnalyzer.js';
import { token, symlinkOrSkip } from './usage-coverage.mjs';
export async function proofProject(t) {
  const base = await fs.realpath(await fs.mkdtemp(path.join(tmpdir(), 'packageawy-proof-')));
  t.after(() => fs.rm(base, { recursive: true, force: true }));
  const root = path.join(base, 'project'), tools = path.join(base, 'tools'), config = path.join(base, 'configs/base.json');
  const put = async (file, text) => { await fs.mkdir(path.dirname(file), { recursive: true }); await fs.writeFile(file, text); };
  await put(path.join(root, 'src/main.js'), 'import "used";');
  await put(path.join(tools, 'helper.js'), 'export {};');
  await put(config, '{"compilerOptions":{}}');
  await put(path.join(root, 'tsconfig.json'), JSON.stringify({ extends: config }));
  if (!await symlinkOrSkip(t, tools, path.join(root, '.claude'), 'dir')) return null;
  const roots = [path.join(root, 'tsconfig.json')];
  const listed = [path.join(root, 'src/main.js'), path.join(root, '.claude/helper.js'), ...roots];
  const state = { discoveries: 0 };
  const platform = {
    readFile: fs.readFile, statFile: fs.stat,
    findFiles: async query => {
      if (query.include === '**/{tsconfig,jsconfig}*.json') return [...roots].slice(0, query.maxResults);
      state.discoveries++;
      return listed.filter(file => query.include.includes('config') ? roots.includes(file) :
        query.include.includes('mdx') ? false : /\.js$/.test(file));
    },
    withProgress: async (_title, run) => run({ report() {} }, token),
    getSetting: (_key, fallback) => fallback,
  };
  const analyze = extra => analyzeDependencyUsage({ platform, folder: { id: root, path: root, name: 'project' }, dir: '',
    packageNames: ['used', 'unused'], manifestText: '{}', token, ...extra });
  const capture = async extra => {
    const links = new OutsideProjectLinks(root, root, () => {}, extra?.io, extra?.limits);
    await links.prepare(listed, extra?.cancelled ?? (() => false), extra?.findConfigs ?? (async () => [...roots]));
    return links;
  };
  return { base, root, tools, config, put, roots, listed, platform, state, analyze, capture };
}

