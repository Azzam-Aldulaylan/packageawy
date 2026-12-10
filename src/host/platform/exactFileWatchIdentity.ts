import path from 'node:path';

export type FileSystemCaseSensitivity = 'sensitive' | 'insensitive';
/** Naming policy within a directory, resolved by the caller rather than inferred from the OS. */
export type FileSystemCasePolicy = (absolutePath: string) => FileSystemCaseSensitivity;

type CaseRules = FileSystemCaseSensitivity | FileSystemCasePolicy | readonly FileSystemCaseSensitivity[];

function spellingParts(file: string, p: path.PlatformPath): { root: string; segments: string[] } {
  const normalized = p.sep === '\\'
    ? file.replace(/\//g, '\\').replace(/^[a-z]:/i, drive => drive.toUpperCase()) : file;
  const root = p.parse(normalized).root;
  return { root, segments: normalized.slice(root.length).split(p.sep).filter(Boolean) };
}

/** Root policy, then each entry's naming policy from its containing directory. */
export function exactWatchCaseSensitivities(file: string, p: path.PlatformPath, policy: FileSystemCasePolicy): FileSystemCaseSensitivity[] {
  const { root, segments } = spellingParts(file, p);
  let parent = root;
  return [policy(root), ...segments.map(segment => {
    const sensitivity = policy(parent);
    parent += (parent.endsWith(p.sep) ? '' : p.sep) + segment;
    return sensitivity;
  })];
}

/** Traversal spellings retain dots until preceding symlinks have been resolved. */
export function exactWatchSpellingKey(file: string, p: path.PlatformPath, rules: CaseRules): string {
  const { root, segments } = spellingParts(file, p);
  const sensitivities = typeof rules === 'function' ? exactWatchCaseSensitivities(file, p, rules) : rules;
  const fold = (part: string, index: number) => {
    const sensitivity = typeof sensitivities === 'string' ? sensitivities : sensitivities[index] ?? sensitivities.at(-1);
    return sensitivity === 'insensitive' ? part.toLowerCase() : part;
  };
  return fold(root, 0) + segments.map((segment, index) => fold(segment, index + 1)).join(p.sep);
}

export function exactWatchPathKey(file: string, p: path.PlatformPath, rules: CaseRules): string {
  return exactWatchSpellingKey(p.resolve(file), p, rules);
}
