export const directory = { isDirectory: () => true, isSymbolicLink: () => false };
export const file = { isDirectory: () => false, isSymbolicLink: () => false };
const link = { isDirectory: () => false, isSymbolicLink: () => true };
export const sensitive = () => 'sensitive';
export const insensitive = () => 'insensitive';
export const input = (...paths) => paths.map(path => ({ path }));
export const scope = (folderPath, homeDir = folderPath, casePolicy = sensitive) => ({ folderPath, homeDir, casePolicy });
export const requestAt = (plan, parent) => plan.requests.find(request => request.parent === parent);

export function fake(p, entries, casePolicy = sensitive) {
  const probes = [];
  const key = name => casePolicy(name) === 'insensitive' ? name.toLowerCase() : name;
  return {
    path: p, probes,
    async lstat(name) {
      probes.push(name);
      const entry = Object.entries(entries).find(([candidate]) => key(candidate) === key(name))?.[1];
      if (entry instanceof Error) throw entry;
      if (entry === undefined) throw Object.assign(new Error('missing'), { code: 'ENOENT' });
      return typeof entry === 'string' ? link : entry;
    },
    async readlink(name) { return entries[name]; },
    async realpath(name) { return name; },
  };
}

