import type { ReactElement } from 'react';
import type { PendingRead } from '../pendingRequests.js';
import { READ_UNAVAILABLE } from '../pendingRequests.js';
import { StatusBanner } from './StatusBanner.js';

const LABELS: Partial<Record<PendingRead['context']['family'], string>> = {
  dashboard: 'Dependency data', 'upgrade-targets': 'Upgrade versions', 'upgrade-analysis': 'Upgrade analysis',
  'remove-analysis': 'Removal review', 'remediation-analysis': 'Transitive fix', usage: 'Package usage',
  cleanup: 'Cleanup usage', 'cleanup-metadata': 'Cleanup metadata', 'removal-impact': 'Removal impact',
  enrichment: 'Dependency details', undo: 'Opening review',
};

export function ReadRequestNotice({ reads, retry, close }: {
  reads: PendingRead[]; retry(read: PendingRead): void; close(read: PendingRead): void;
}): ReactElement {
  return <>{reads.map(read => <StatusBanner key={read.context.id} tone="warning">
    {LABELS[read.context.family]}: {READ_UNAVAILABLE}{' '}
    <button type="button" className="button button--secondary" onClick={() => retry(read)}>Retry</button>{' '}
    <button type="button" className="button button--secondary" onClick={() => close(read)}>Close</button>
  </StatusBanner>)}</>;
}
