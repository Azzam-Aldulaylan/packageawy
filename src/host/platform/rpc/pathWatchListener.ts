import path from 'node:path';
import { isRecoveryPath } from '../../../core/workspace/scan.js';
import type { ExactFileWatchEvent } from '../fileWatchRegistration.js';

/** The same glob subset as the IDE's Glob: **, *, ?, brace groups and classes. */
function compile(glob: string): RegExp {
  let regex = '';
  let depth = 0;
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]!;
    if (c === '*' && glob[i + 1] === '*') {
      const segment = i === 0 || ['/', '{', ','].includes(glob[i - 1]!);
      if (segment && glob[i + 2] === '/') { regex += '(?:.*/)?'; i += 2; }
      else { regex += '.*'; i++; }
    } else if (c === '*') regex += '[^/]*';
    else if (c === '?') regex += '[^/]';
    else if (c === '{') { depth++; regex += '(?:'; }
    else if (c === '}' && depth > 0) { depth--; regex += ')'; }
    else if (c === ',' && depth > 0) regex += '|';
    else if (c === '[' && glob.indexOf(']', i + 1) >= 0) {
      const end = glob.indexOf(']', i + 1);
      const body = glob.slice(i + 1, end).replace(/^!/, '^').replaceAll('\\', '\\\\');
      regex += `[${body}]`;
      i = end;
    } else regex += c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^(?:${regex})$`);
}

/** Project event pairs into matching paths, once per identity in each RPC batch. */
export function pathWatchListener(baseDir: string, glob: string, listener: (file: string) => void,
  matchesFilter: (file: string, structural: boolean) => boolean): (event: ExactFileWatchEvent, seen: Set<string>, isActive: () => boolean) => void {
  const pattern = compile(glob);
  return (event, seen, isActive) => {
    for (const file of 'oldPath' in event ? [event.oldPath, event.path] : [event.path]) {
      const relative = path.relative(baseDir, file);
      if (relative === '' || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) continue;
      if (seen.has(file) || isRecoveryPath(file) || !pattern.test(relative.split(path.sep).join('/')) || !matchesFilter(file, event.kind !== 'change')) continue;
      if (!isActive()) return;
      seen.add(file);
      listener(file);
    }
  };
}
