import type { ResolverVerification } from '../../src/host/webviewProtocol.js';

const WORKSPACE_FALLBACK = 'This check could not copy the workspace exactly.';
const FAILURE_LEAD = 'npm or pnpm could not finish this check.';
const NPM_OMISSION_LEAD = 'npm did not include all project inputs, so a real install may differ.';

const WORKSPACE_REASONS: readonly [RegExp, string][] = [
  [
    /^(?:(?:The workspace \.npmrc|pnpm-workspace\.yaml) sets .+, which the review does not stage\.|The root-only workspace has settings the review does not stage\.|.+ sets pnpm\..+, which the review does not stage\.|.+\/\.npmrc sets project settings the review does not stage\.)$/,
    'The workspace has a setting this check cannot copy.',
  ],
  [
    /^The workspace has \.pnpmfile\.(?:cjs|mjs), whose hooks only a real install runs\.$/,
    'The workspace has install hooks that only a real install runs.',
  ],
  [
    /^(?:.+ could not be (?:read|parsed)\.|The reviewed package\.json is missing or could not be read\.)$/,
    'A file this check needs is missing, unreadable or invalid.',
  ],
  [
    /^(?:The workspace has more (?:directories|packages) than the review can stage\.|.+ exceeds the review's 1 MiB file limit\.|The workspace exceeds the review's 16 MiB total file limit\.)$/,
    'The workspace is too large for this check to copy.',
  ],
  [
    /^.+ (?:resolves outside the workspace|points at a local path outside the workspace)\.$/,
    'Part of the workspace points outside it.',
  ],
  [
    /^A workspace package pattern points outside the workspace or uses syntax the review does not interpret\.$/,
    'The workspace has a package pattern this check cannot copy.',
  ],
  [
    /^(?:.+ is (?:a manifest format the review does not stage|not a regular file inside the workspace|a second path to a directory already staged)\.|A workspace package pattern can select a directory inside \.git, which the review does not stage\.)$/,
    'The workspace has a file or folder this check cannot copy.',
  ],
];

/** Selects display copy without changing the verification outcome or coverage. */
export function packageManagerCheckLead(resolver: ResolverVerification): string | null {
  if (resolver.status !== 'unknown') return null;

  const skippedPrefix = 'Isolated resolver verification was skipped: ';
  if (resolver.explanation.startsWith(skippedPrefix)) {
    const reason = resolver.explanation.slice(skippedPrefix.length);
    return WORKSPACE_REASONS.find(([pattern]) => pattern.test(reason))?.[1] ?? WORKSPACE_FALLBACK;
  }

  // Failure takes precedence over any appended npm coverage explanation.
  if (resolver.explanation.startsWith('Isolated resolver verification failed: ')) return FAILURE_LEAD;
  if (resolver.explanation === 'Isolated resolver verification finished without resolving this workspace project.') {
    return 'npm or pnpm finished but did not resolve this workspace package.';
  }
  if (resolver.code === 'RESOLUTION_PARTIAL' ||
      /^(?:Checked with this package\.json(?: and the lockfile)? only\.|Other packages(?: and root package\.json settings)? in this workspace were not included\.|Local dependency files and linked packages were not included\.)/.test(resolver.explanation)) {
    return NPM_OMISSION_LEAD;
  }
  return FAILURE_LEAD;
}
