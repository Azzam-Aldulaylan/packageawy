import { createHash } from 'node:crypto';

/** Raw discovery IDs contain workspace URIs and stay on the host. */
export function dashboardProjectId(rawId: string): string {
  return createHash('sha256').update(rawId).digest('hex');
}
