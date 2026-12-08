import { DialogFooter, DialogFooterScope } from './DialogFooter.js';
import { useEffect, useRef } from 'react';
import type { ReactElement, ReactNode } from 'react';
import type { OperationStatusFacts, RemovalFailureDetails, RemoveResultPresentation, ProtocolError, UpgradeResultPresentation } from '../../../src/host/webviewProtocol.js';
import type { UpgradeEnrichmentUiState } from '../../../src/host/upgradeReviewUiState.js';
import { trapFocus, isTopmostTrap } from '../focusTrap.js';
import { IconBrand, IconX } from '../icons.js';
import { RemovalErrorPanel, RemovalResultPanel } from './RemovalProgressPanels.js';
import { StatusBanner } from './StatusBanner.js';
import type { ChangeDisplayState } from '../changeDisplayState.js';
import { UpgradeChangeResult } from './ChangeResult.js';

/** Standalone completion for coordinated changes, including Smart plans. */
export function ChangeResultModal({ requestNotice, result, enrichment, onClose }: { requestNotice?: ReactNode; result: UpgradeResultPresentation; enrichment: UpgradeEnrichmentUiState | null; onClose(): void }): ReactElement {
  return <ChangeResultDialog headingId="upgrade-result-heading" onClose={onClose}>{requestNotice}<UpgradeChangeResult result={result} enrichment={enrichment} /></ChangeResultDialog>;
}

export type RemovalChangeResultOutcome = { result: RemoveResultPresentation } | { error: ProtocolError; details: RemovalFailureDetails };

export function RemovalChangeResultModal({ outcome, onClose }: { outcome: RemovalChangeResultOutcome; onClose(): void }): ReactElement {
  return <ChangeResultDialog headingId={'result' in outcome ? 'removal-result-heading' : 'removal-error-heading'} onClose={onClose}>
    {'result' in outcome ? <RemovalResultPanel result={outcome.result} /> : <RemovalErrorPanel error={outcome.error} details={outcome.details} />}
  </ChangeResultDialog>;
}

const OPERATION_STATUS_COPY: Record<OperationStatusFacts['outcome'], string> = {
  pending: 'The operation is still running.',
  settled: 'The operation finished. Check the log for result details.',
  'rejected-before-writing': 'The request stopped before dependency files changed.',
  unknown: 'The operation status is unknown.',
  running: 'The request is still running.',
  answered: 'The host answered the request.',
};

/** These actions only dismiss the display, query facts, or open the log. */
export function DisplayUnavailableReview({ state, close, check, showLog }: {
  state: ChangeDisplayState; close(): void; check(): void; showLog(): void;
}): ReactElement {
  const controls = <>
    <button type="button" className="button button--secondary" onClick={check} disabled={state.query.phase === 'checking'}>Check status</button>
    <button type="button" className="button button--secondary" onClick={showLog}>Show log</button>
    {state.open ? <button type="button" className="button button--primary" onClick={close}>Close review</button> : null}
  </>;
  const description = <>
    <h2 id="display-unavailable-heading" tabIndex={-1}>Result display unavailable</h2>
    <p>{state.reason}</p>
    {state.facts ? <>
      <p>{OPERATION_STATUS_COPY[state.facts.outcome]}</p>
      <p>{state.facts.admission === 'allowed' ? 'The host reported that dependency changes are allowed.' : 'The host reported that dependency changes are blocked.'}</p>
    </> : <p>Check status to see whether the operation finished.</p>}
    <p role="status" aria-live="polite">{state.query.phase === 'checking' ? 'Checking status...' :
      state.query.phase === 'unavailable' ? 'Status unavailable' : state.blocked ? 'Check status before making another dependency change.' : 'Dependency changes are allowed.'}</p>
  </>;
  if (!state.open) return <StatusBanner tone="warning"><div>{description}<div className="dialog-footer__actions">{controls}</div></div></StatusBanner>;
  return <ChangeResultDialog headingId="display-unavailable-heading" onClose={close} footer={controls}>
    {description}
  </ChangeResultDialog>;
}

function ChangeResultDialog({ headingId, onClose, children, footer }: { headingId: string; onClose(): void; children: ReactNode; footer?: ReactNode }): ReactElement {
  const dialog = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const node = dialog.current;
    node?.querySelector<HTMLElement>(`#${headingId}`)?.focus();
    const untrap = node === null ? () => {} : trapFocus(node);
    const keydown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape' && !event.defaultPrevented && node !== null && isTopmostTrap(node)) { event.preventDefault(); onClose(); }
    };
    document.addEventListener('keydown', keydown);
    return () => { untrap(); document.removeEventListener('keydown', keydown); (previous?.isConnected && previous !== document.body ? previous : document.querySelector<HTMLElement>('.dashboard__title'))?.focus(); };
  }, [headingId, onClose]);
  return <DialogFooterScope><div className="modal-overlay" onClick={event => { if (event.currentTarget === event.target) onClose(); }}>
    <div className="modal manage-modal" role="dialog" aria-modal="true" aria-label="Change result" ref={dialog}>
      <header className="modal__header"><h2 className="modal__title"><IconBrand aria-hidden="true" /> Change result</h2><button type="button" className="modal__close" onClick={onClose} aria-label="Close dialog"><IconX /></button></header>
      <div className="modal__body">{children}</div>
      <DialogFooter primary={footer ?? <button type="button" className="button button--primary" onClick={onClose}>Close</button>} />
    </div>
  </div></DialogFooterScope>;
}
