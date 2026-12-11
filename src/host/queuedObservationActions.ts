import type { DashboardObservation } from './dashboardObservation.js';
import { failedRequestSettlement } from './failedRequestSettlement.js';
import { REQUEST_FAMILIES, type HostToWebviewMessage, type WebviewToHostMessage } from './webviewProtocol.js';

const actions = new Set(['upgrade', 'bulk-upgrade', 'load-upgrade-targets', 'analyze-cleanup',
  'confirm-upgrade', 'use-smart-plan', 'bulk-remove', 'confirm-remove', 'smart-cleanup-remove',
  'analyze-removal-impact', 'analyze-smart-cleanup-metadata', 'analyze-remediation', 'confirm-remediation', 'restore-smart-cleanup']);
const cancellations: Record<string, string> = {
  'cancel-upgrade': 'upgrade-analysis', 'cancel-remove': 'remove-analysis',
  'cancel-upgrade-targets': 'upgrade-targets', 'cancel-removal-impact': 'removal-impact',
  'cancel-smart-cleanup-metadata': 'cleanup-metadata', 'cancel-remediation-analysis': 'remediation-analysis',
  'cancel-usage-analysis': 'cleanup',
};

/** A setup wait belongs to the original selection, session and request family. */
export class QueuedObservationActions {
  private readonly revisions = new Map<string, number>();

  needsWait(message: WebviewToHostMessage): boolean {
    const cancelled = cancellations[message.type];
    if (cancelled !== undefined) this.revisions.set(cancelled, (this.revisions.get(cancelled) ?? 0) + 1);
    return actions.has(message.type);
  }

  async admit(message: WebviewToHostMessage, observation: DashboardObservation,
    ownership: () => readonly unknown[], target: () => string | undefined,
    post: (reply: HostToWebviewMessage) => void): Promise<boolean> {
    const family = REQUEST_FAMILIES[message.type];
    const revision = this.revisions.get(family);
    const owner = ownership(), attempt = observation.revision, packageName = target();
    await observation.waitForActions();
    const current = ownership();
    if (!observation.pending && attempt === observation.revision && revision === this.revisions.get(family) &&
        owner.length === current.length && owner.every((value, index) => value === current[index])) return true;
    const reply = failedRequestSettlement(message, packageName, {
      code: 'STALE_SOURCE', message: 'Project data changed while this request was waiting. Try again.',
    });
    if (reply !== undefined) post(reply);
    return false;
  }
}
