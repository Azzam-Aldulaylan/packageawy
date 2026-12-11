import { buildPackageRows, type BuildPackageRowsOptions } from '../core/pipeline.js';
import { FetchError } from '../core/registry/http.js';

/** Read-only scans stop waiting on cancellation even if a transport ignores abort.
 * The pipeline fences HTTP completions and shared cache access with its signal;
 * both late fulfillment and rejection remain consumed here. */
export function buildDashboardRows(options: BuildPackageRowsOptions): ReturnType<typeof buildPackageRows> {
  const work = buildPackageRows(options), signal = options.signal;
  if (signal === undefined) return work;
  return new Promise((resolve, reject) => {
    const cancel = (): void => reject(new FetchError('CANCELLED', 'Dashboard scan was cancelled.'));
    if (signal.aborted) cancel();
    else signal.addEventListener('abort', cancel, { once: true });
    work.then(value => {
      signal.removeEventListener('abort', cancel);
      resolve(value);
    }, (cause: unknown) => {
      signal.removeEventListener('abort', cancel);
      reject(cause);
    });
  });
}
