import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';

import { planExactFileWatches } from '../out/host/exactFileWatchPlan.js';
import { exactFileWatchMatcher } from '../out/host/platform/exactFileWatchMatcher.js';
import { directory, file, fake, input, scope, sensitive, insensitive, requestAt } from './helpers/exact-watch-fixtures.mjs';

const platforms = [['POSIX', path.posix, '/'], ['Windows', path.win32, 'C:\\'], ['UNC', path.win32, '\\\\server\\share\\']];
const structuralKinds = ['create', 'delete', 'move', 'rename'];
const matchPlan = (plan, p) => {
  const matchers = JSON.parse(JSON.stringify(plan.requests)).map(request => exactFileWatchMatcher(request, p));
  return event => matchers.some(match => match(event));
};

for (const [label, p, root] of platforms) {
  for (const owner of ['opened folder', 'home']) {
    test(`${label} dangling target re-entering ${owner} protects parent replacement`, async () => {
      const boundary = p.join(root, 'project');
      const external = p.join(root, 'external');
      const config = p.join(boundary, 'config');
      const target = p.join(config, 'settings.npmrc');
      const alias = p.join(boundary, '.npmrc');
      const reentry = p.join(external, 'return');
      const system = fake(p, {
        [boundary]: directory, [external]: directory, [p.join(external, 'gate')]: directory,
        [config]: directory,
        [reentry]: boundary,
        [alias]: p === path.win32 ? reentry + p.sep + 'config' + p.sep + 'settings.npmrc'
          : external + p.sep + ['gate', '..', '..', 'project', 'config', 'settings.npmrc'].join(p.sep),
      });
      // A dangling alias cannot supply a separate canonical target traversal.
      system.realpath = async name => {
        if (name === alias || name === target) throw Object.assign(new Error('dangling'), { code: 'ENOENT' });
        return name;
      };
      const watchScope = owner === 'home' ? scope(p.join(root, 'opened'), boundary) : scope(boundary);
      const plan = await planExactFileWatches(input(alias), watchScope, system);
      const direct = await planExactFileWatches(input(target), watchScope, system);
      const accepts = matchPlan(plan, p);
      assert.deepEqual(requestAt(plan, config).files, [target]);
      assert.deepEqual(requestAt(plan, boundary).structuralPaths, [alias, config]);
      assert.equal(direct.complete, true);
      // Protecting /external itself requires the intentionally excluded root watch.
      assert.equal(plan.complete, false);
      assert.deepEqual(plan.incomplete, [{ path: external, reason: 'root' }]);
      for (const kind of structuralKinds) {
        const away = p.join(boundary, 'away');
        assert.equal(accepts({ kind, path: config, oldPath: away }), true, kind);
        assert.equal(matchPlan(direct, p)({ kind, path: config, oldPath: away }), true, kind);
        if (kind === 'move' || kind === 'rename') assert.equal(accepts({ kind, path: away, oldPath: config }), true, kind);
        assert.equal(accepts({ kind, path: boundary, oldPath: root }), false, kind);
      }
      assert.equal(accepts({ kind: 'change', path: config }), false);
    });
  }

  for (const policy of [sensitive, insensitive]) {
    test(`${label} generated symlink walks apply directory scope with ${policy()} naming`, async () => {
      const base = p.join(root, 'workspace');
      const zones = ['project', 'home', 'external'].map(name => p.join(base, name));
      const fold = name => policy() === 'insensitive' ? name.toLowerCase() : name;
      // Independent oracle: a visited directory is exempt iff it occurs in a
      // boundary's ancestor list. Do not classify the raw target's destination.
      const exempt = new Set();
      for (const boundary of zones.slice(0, 2)) {
        for (let dir = boundary; ; dir = p.dirname(dir)) {
          exempt.add(fold(dir));
          if (p.dirname(dir) === dir) break;
        }
      }
      let cases = 0;
      for (let chain = 0; chain < 27; chain += 1) {
        const route = [chain % 3, Math.floor(chain / 3) % 3, Math.floor(chain / 9)];
        for (const spelling of ['absolute', 'relative', 'dots', 'symlink-dots']) {
          for (const state of ['present', 'dangling', 'non-directory']) {
            const entries = { [base]: directory };
            for (const zone of zones) {
              entries[zone] = directory;
              entries[p.join(zone, 'gate')] = directory;
            }
            const links = route.slice(0, 2).map((zone, index) => p.join(zones[zone], `hop${index}`, 'link'));
            const frontier = p.join(zones[route[2]], 'config');
            const target = p.join(frontier, 'settings.npmrc');
            for (const [index, alias] of links.entries()) {
              const destination = links[index + 1] ?? frontier;
              const zone = zones[route[index + 1]];
              entries[p.dirname(alias)] = directory;
              let raw = destination;
              if (spelling === 'relative') raw = p.relative(p.dirname(alias), destination);
              if (spelling === 'dots' || spelling === 'symlink-dots') {
                const dots = spelling === 'dots' ? ['..'] : ['..', '..'];
                if (spelling === 'symlink-dots') {
                  entries[p.join(zone, 'detour')] = directory;
                  entries[p.join(zone, 'detour/nested')] = directory;
                  entries[p.join(zone, 'gate')] = 'detour' + p.sep + 'nested';
                }
                raw = p.join(zone, 'gate') + p.sep + [...dots, p.relative(zone, destination)].join(p.sep);
                if (p === path.win32 && spelling === 'symlink-dots') {
                  entries[p.join(zone, 'gate')] = '.';
                  raw = [zone, 'detour', '..', 'gate', p.relative(zone, destination)].join(p.sep);
                }
              }
              entries[alias] = raw;
            }
            if (state !== 'dangling') entries[frontier] = state === 'present' ? directory : file;
            if (state === 'present') entries[target] = file;
            const system = fake(p, entries, policy);
            const plan = await planExactFileWatches(input(p.join(links[0], 'settings.npmrc')), scope(zones[0], zones[1], policy), system);
            const accepts = matchPlan(plan, p);
            const context = `${chain}/${spelling}/${state}`;
            assert.equal(plan.complete, true, context);
            assert.ok(system.probes.includes(frontier), context);
            assert.equal(system.probes.includes(target), state === 'present', context);
            // Include symlink entries and missing/non-directory frontiers, not
            // just successful directory probes. Unvisited suffixes stay unwatched.
            const structural = new Set(plan.requests.flatMap(request => request.structuralPaths).map(fold));
            for (const visited of system.probes) {
              const protectedEntry = !exempt.has(fold(p.resolve(visited)));
              assert.equal(structural.has(fold(visited)), protectedEntry, `${context}: ${visited}`);
              for (const kind of structuralKinds) {
                assert.equal(accepts({ kind, path: visited, oldPath: p.join(base, 'away') }), protectedEntry, `${context}: ${kind} ${visited}`);
                if (kind === 'move' || kind === 'rename') {
                  assert.equal(accepts({ kind, path: p.join(base, 'away'), oldPath: visited }), protectedEntry, `${context}: old ${visited}`);
                }
              }
              if (entries[visited] === directory) assert.equal(accepts({ kind: 'change', path: visited }), false, context);
            }
            assert.ok([...structural].every(entry => system.probes.some(probe => fold(probe) === entry)), context);
            cases += 1;
          }
        }
      }
      assert.equal(cases, 324);
    });
  }
}
