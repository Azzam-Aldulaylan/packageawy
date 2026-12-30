/**
 * The dashboard's "Showing partial results" banner text. Pure, so it can be
 * tested without rendering and shared by every host.
 *
 * See severityDisplay.ts for why this lives under src/host rather than
 * webview/src.
 *
 * Each symptom gets one sentence naming its actual cause, so a missing
 * lockfile is reported once rather than as both "unknown versions" and a
 * failed npm audit.
 */

import type { DashboardData } from './webviewProtocol.js';
import { blockedRegistryNotice } from '../core/diagnostics.js';

const AUDIT_SENTENCES = {
  'npm-not-found': 'npm was not found, so vulnerability fixes are estimated.',
  timeout: 'npm audit timed out, so vulnerability fixes are estimated.',
  failed: 'npm audit could not run, so vulnerability fixes are estimated.',
} as const;

function lockfileNameFor(data: DashboardData): string | undefined {
  if (data.packageManager === 'pnpm') return 'pnpm-lock.yaml';
  if (data.packageManager === 'npm') return 'package-lock.json';
  return undefined;
}

function installInstruction(data: DashboardData): string {
  return data.packageManager === undefined
    ? 'Install dependencies, then refresh.'
    : `Run ${data.packageManager} install, then refresh.`;
}

function lockfileIsMissing(data: DashboardData): boolean {
  return data.lockfileMissing === true || (data.auditUnavailable === true && data.auditUnavailableReason === 'no-lockfile');
}

export const WORKSPACE_ROOT_INSTRUCTION = 'Open the workspace root to check installed versions and which changes are available.';

function needsWorkspaceGuidance(data: DashboardData): boolean {
  return data.workspaceRootOutsideFolder !== undefined &&
    (lockfileIsMissing(data) || data.availability.advisories === 'partial');
}

export function dashboardReadOnlyReason(data: DashboardData): string | undefined {
  return needsWorkspaceGuidance(data) ? undefined : data.readOnlyReason;
}

/**
 * Banner text as complete sentences, each ending with a period, or null when
 * nothing is missing. The caller adds only its "Showing partial results:"
 * prefix.
 */
export function partialResultsText(data: DashboardData): string | null {
  const sentences: string[] = [];
  if (data.availability.updates === 'partial') {
    const { insecureRegistries = [], signInRequired = [], registryConnectionFailures = [], unavailableUpdatePackages } = data.availability;
    const insecurePackages = insecureRegistries.flatMap((group) => group.packages);
    if (insecurePackages.length > 0) {
      const hosts = insecureRegistries.map((group) => group.registryHost);
      const count = insecurePackages.length;
      if (count === 1) {
        sentences.push(`Updates for ${insecurePackages[0]} are unavailable. Its registry, ${hosts[0]}, uses HTTP.`);
      } else if (hosts.length === 1) {
        sentences.push(`Updates for ${count} packages are unavailable because their registry, ${hosts[0]}, uses HTTP.`);
      } else {
        const listed = hosts.slice(0, 3).join(', ');
        const others = hosts.length > 3 ? ` and ${hosts.length - 3} more` : '';
        sentences.push(`Updates for ${count} packages are unavailable because their registries use HTTP (${listed}${others}).`);
      }
      sentences.push('Packageawy only connects to registries over HTTPS.');
    }
    const explained = new Set([...insecurePackages, ...signInRequired.flatMap((group) => group.packages)]);
    const blocked = Object.entries(data.availability.blockedRegistryUpdates ?? {});
    if (blocked.length > 0) {
      sentences.push(blockedRegistryNotice([...new Set(blocked.map(([, key]) => key))]));
      for (const [name] of blocked) explained.add(name);
    }
    for (const { reason, registryHost, packages } of registryConnectionFailures) {
      if (reason === 'certificate') {
        const certificate = `Packageawy could not verify the HTTPS certificate for ${registryHost}.`;
        sentences.push(data.projectTlsSettings === true ? `${certificate} Its update checks do not use npm's cafile setting.` : certificate);
      } else if (reason === 'refused') {
        sentences.push(`The connection to ${registryHost} was refused. Check that the registry is running on that port.`);
      } else {
        sentences.push(`Could not connect to ${registryHost} to check for updates.`);
      }
      for (const name of packages) explained.add(name);
    }
    const unavailable = unavailableUpdatePackages.filter((name) => !explained.has(name)).length;
    if (unavailable > 0) {
      sentences.push(
        `${unavailable} package update check${unavailable === 1 ? '' : 's'} unavailable. See the Packageawy log for the reason.`
      );
    }
  }
  if (data.advisoriesError !== undefined) {
    sentences.push(`Vulnerability data is unavailable (${data.advisoriesError.code}).`);
  }
  if (data.otherPackageManager !== undefined) {
    return sentences.length === 0 ? null : sentences.join(' ');
  }

  const auditUnavailable = data.auditUnavailable === true;
  const lockfileMissing = lockfileIsMissing(data);
  const advisoriesPartial = data.availability.advisories === 'partial';
  const lockfileName = lockfileNameFor(data);

  if (needsWorkspaceGuidance(data)) {
    sentences.push(
      lockfileMissing ? 'No lockfile data is available in the opened folder.' : 'Vulnerability data is incomplete.',
      'Dependency changes are unavailable.',
      WORKSPACE_ROOT_INSTRUCTION
    );
  } else if (lockfileMissing && (advisoriesPartial || auditUnavailable)) {
    if (data.omitLockfileInstallHint !== true) {
      sentences.push(`No ${lockfileName ?? 'lockfile'} found.`, installInstruction(data));
    }
  } else if (advisoriesPartial) {
    sentences.push(`Some packages are missing from ${lockfileName ?? 'the lockfile'}. ${installInstruction(data)}`);
  }
  if (auditUnavailable && !lockfileMissing) {
    const reason = data.auditUnavailableReason;
    sentences.push(AUDIT_SENTENCES[reason === 'npm-not-found' || reason === 'timeout' ? reason : 'failed']);
  }
  return sentences.length === 0 ? null : sentences.join(' ');
}
