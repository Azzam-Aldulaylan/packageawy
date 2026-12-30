import { useEffect, useRef, useState } from 'react';
import type { ReactElement } from 'react';
import type { RecoveryChoice, RecoveryPresentation, WebviewToHostMessage } from '../../../src/host/webviewProtocol.js';
import { recoveryActionLabel, undoLabel, RECOVERY_MESSAGES } from '../../../src/host/recoveryCopy.js';

/** Choices belong to this visible review only. Reopening never replays an action. */
export function RecoveryScreen({ recovery, send, close, changesBlocked = false, discoveryUnavailable = null }: {
  recovery: RecoveryPresentation;
  send(message: WebviewToHostMessage): void;
  close(): void;
  changesBlocked?: boolean;
  discoveryUnavailable?: { id: string; message: string } | null;
}): ReactElement {
  const headingRef = useRef<HTMLHeadingElement | null>(null);
  const discardHeading = useRef<HTMLHeadingElement | null>(null);
  const discardButton = useRef<HTMLButtonElement | null>(null);
  const [undoTitle] = useState(() => recovery.state === 'undo-available' ? undoLabel(recovery.undoOperation) : null);
  const isUndo = undoTitle !== null || recovery.undoOperation !== undefined;
  const defaults = (): RecoveryChoice[] => recovery.files.map(file => ({ id: file.id, current: file.current, action: isUndo ? 'restore' : 'keep', approveDeletion: false }));
  const [stopped, setStopped] = useState(false);
  const [deletion, setDeletion] = useState<{ recovery: RecoveryPresentation; discardIncomplete: boolean; approved: boolean } | null>(null);
  const [pending, setPending] = useState('');
  useEffect(() => {
    if (discoveryUnavailable !== null) setPending('');
  }, [discoveryUnavailable]);
  const busy = pending !== '';
  const [choices, setChoices] = useState<RecoveryChoice[]>(defaults);
  const previousState = useRef<RecoveryPresentation['state'] | undefined>(undefined);
  const awaitingResult = useRef(false);
  useEffect(() => {
    if (previousState.current !== recovery.state || awaitingResult.current) headingRef.current?.focus();
    previousState.current = recovery.state;
    awaitingResult.current = false;
  }, [recovery]);
  useEffect(() => {
    setPending('');
    setChoices(recovery.files.map(file => ({ id: file.id, current: file.current, action: isUndo ? 'restore' : 'keep', approveDeletion: false })));
  }, [recovery, isUndo]);
  const request = (message: WebviewToHostMessage, feedback: string): void => {
    awaitingResult.current = message.type === 'apply-recovery' || message.type === 'dismiss-recovery';
    setPending(feedback);
    send(message);
  };
  const canReview = !changesBlocked && recovery.canApply && recovery.files.length > 0;
  const canStart = recovery.state !== 'open' && !recovery.canApply && !recovery.canDismiss && !['running', 'takeover', 'discovery-error'].includes(recovery.state);
  const patch = (id: string, fields: Partial<RecoveryChoice>): void => setChoices(previous => previous.map(choice => choice.id === id ? { ...choice, ...fields } : choice));
  const completed = recovery.state === 'completed';
  const matchesBackup = recovery.files.length > 0 && recovery.files.every(file => file.current === file.backup);
  const restored = recovery.files.filter(file => file.progress === 'restored' && file.current === file.backup);
  const canFinish = completed && matchesBackup && recovery.canDismiss;
  const discardIncomplete = !canFinish;
  const confirmation = deletion?.recovery === recovery && deletion.discardIncomplete === discardIncomplete ? deletion : null;
  if (deletion !== confirmation) setDeletion(null);
  const confirmDiscard = confirmation !== null;
  const openDeletionConfirmation = (): void => setDeletion({ recovery, discardIncomplete, approved: false });
  useEffect(() => {
    if (confirmDiscard) {
      discardHeading.current?.focus();
      return () => discardButton.current?.focus();
    }
  }, [confirmDiscard]);
  const restoredRollback = recovery.restoredRollback === true;
  const needsApproval = (selected: RecoveryChoice[]): boolean => selected.some(choice => choice.action === 'restore' && recovery.files.some(file => file.id === choice.id && !file.existed) && !choice.approveDeletion);
  const allRestores = choices.map(choice => ({ ...choice, action: 'restore' as const }));
  const operation = recovery.operation ?? recovery.undoOperation;
  const change = operation === undefined ? undefined
    : ({ cleanup: 'cleanup', removal: 'removal', upgrade: 'upgrade', remediation: 'transitive fix' })[operation];
  const changeName = change ?? 'change';
  const reinstallMessage = recovery.reinstall === undefined || (recovery.reinstall === 'not-run' && restored.length === 0 && !restoredRollback) ? null : ({
    'not-run': 'Reinstall did not run. Run your package manager install command before using the project.',
    skipped: 'Reinstall was skipped. Run your package manager install command before using the project.',
    succeeded: 'Reinstall completed. You can check the project now.',
    failed: 'Reinstall failed. Run your package manager install command before using the project.',
    unknown: 'The reinstall result is unknown. Stop any running install and check the project before continuing.',
  })[recovery.reinstall];
  const deletionConfirmation = confirmation !== null ? <>
    <h3 ref={discardHeading} tabIndex={-1}>Delete this backup?</h3>
    <p>You will lose the saved files and any files moved aside during restore.</p>
    <label><input type="checkbox" checked={confirmation.approved} disabled={busy} onChange={event => setDeletion({ ...confirmation, approved: event.target.checked })} />I understand that I will lose this backup.</label>
    <button type="button" className="button button--secondary" disabled={busy} onClick={() => setDeletion(null)}>Cancel deletion</button>
    <button type="button" className="button button--secondary" disabled={!confirmation.approved || busy || changesBlocked} onClick={() => request({ type: 'dismiss-recovery', stopped: true, discardIncomplete: confirmation.discardIncomplete }, canFinish ? 'Deleting the backup...' : 'Deleting the backup without restoring...')}>{canFinish ? 'Delete backup and resume changes' : 'Confirm delete backup'}</button>
  </> : null;
  if (recovery.state === 'foreign') return (
    <section className="recovery" aria-labelledby="recovery-title">
      <header className="recovery__heading">
        <h1 id="recovery-title" tabIndex={-1} ref={headingRef}>Backup from another location</h1>
      </header>
      <p role="status" aria-live="polite">{recovery.message}</p>
      <button type="button" className="button button--secondary" onClick={close}>Close</button>
    </section>
  );
  return (
    <section className="recovery" aria-labelledby="recovery-title" aria-busy={busy}>
      <header className="recovery__heading">
        <h1 id="recovery-title" tabIndex={-1} ref={headingRef}>{completed ? (restoredRollback || (matchesBackup && restored.length > 0) ? 'Dependency files restored' : restored.length > 0 ? 'Some files restored' : 'No files restored') : undoTitle ?? 'Dependency recovery'}</h1>
      </header>
      {completed ? (
        <div className="recovery__result">
          <p>{matchesBackup ? 'The dependency files match the backup.' : `Files kept as current still contain the ${changeName}.`}</p>
          <ul>{recovery.files.map(file => <li key={file.id}>{file.path}: {file.current === file.backup ? (file.existed ? 'Matches backup' : 'Removed to match backup') : 'Current file kept'}</li>)}</ul>
          {recovery.displacedDirectory === undefined ? null : <p>Files moved aside during rollback are saved in <code>{recovery.displacedDirectory}</code>. You can inspect or copy them before deleting the backup.</p>}
          {reinstallMessage === null ? null : <p>{reinstallMessage}</p>}
          {restoredRollback ? null : <p>{canFinish ? 'Finish undo to delete the backup and allow dependency changes again.' : 'Keep the backup for later or delete it separately after reviewing the files.'}</p>}
        </div>
      ) : <>
        <p>{isUndo ? `Restore the backed up dependency files to undo this ${changeName}.` : `Packageawy saved a backup of your dependency files before the ${changeName}. Choose what to keep for each file.`}</p>
        <p>Restoring puts package.json and the lockfile back. It does not undo script side effects.</p>
      </>}
      <p role="status" aria-live="polite">{pending || recovery.message}</p>
      {discoveryUnavailable !== null ? <p role="alert">{discoveryUnavailable.message}</p> : null}
      {!completed ? <p className="recovery__warning">{RECOVERY_MESSAGES.warning}</p> : null}
      <details className="recovery__contents">
        <summary>View backup</summary>
        <p>{restoredRollback ? 'Compare the saved files with the current dependency files.' : 'Viewing the backup does not restore files. Use the restore action below.'}</p>
        {recovery.files.map(file => {
          const choice = choices.find(entry => entry.id === file.id);
          return (
            <fieldset className="recovery__file" key={file.id} disabled={!canReview || busy || confirmDiscard}>
              <legend>{file.path}</legend>
              <dl className="recovery__comparison">
                <div><dt>Backup</dt><dd>{file.existed ? `SHA-256: ${file.backup}` : `Did not exist before the ${changeName}`}</dd></div>
                <div><dt>Current</dt><dd>{file.current === 'absent' ? 'Does not exist' : `SHA-256: ${file.current}`}</dd></div>
                <div><dt>Progress</dt><dd>{file.progress}</dd></div>
              </dl>
              <details className="recovery__contents">
                <summary>Compare contents</summary>
                <h2>Backup</h2><pre>{file.existed ? file.backupPreview : `Did not exist before the ${changeName}`}</pre>
                <h2>Current</h2><pre>{file.current === 'absent' ? 'Does not exist' : file.currentPreview}</pre>
              </details>
              {canReview ? (
                <div className="recovery__choices">
                  <label><input type="radio" name={file.id} checked={choice?.action !== 'restore'} onChange={() => patch(file.id, { action: 'keep', approveDeletion: false })} />Keep current</label>
                  <label><input type="radio" name={file.id} checked={choice?.action === 'restore'} onChange={() => patch(file.id, { action: 'restore' })} />Restore backup</label>
                  {!file.existed && choice?.action === 'restore' ? <label><input type="checkbox" checked={choice.approveDeletion} onChange={event => patch(file.id, { approveDeletion: event.target.checked })} />Approve deletion of {file.path}</label> : null}
                </div>
              ) : null}
            </fieldset>
          );
        })}
      </details>
      <section className="recovery__actions" aria-labelledby="recovery-actions-title">
        <h2 id="recovery-actions-title">Next steps</h2>
        {recovery.state === 'discovery-error' ? (
          <div className="recovery__action">
            <h3>Check for backups</h3>
            <p>Try again to find the saved dependency files.</p>
            <button type="button" className="button button--primary" disabled={busy || changesBlocked} onClick={() => request({ type: 'inspect-recovery' }, 'Checking for backups...')}>Retry discovery</button>
          </div>
        ) : null}
        {canStart ? (
          <div className="recovery__action">
            <h3>{restoredRollback ? 'Open the backup' : 'Review file choices'}</h3>
            <p>Confirm that other commands have stopped before opening the backup.</p>
            <label><input type="checkbox" checked={stopped} disabled={busy || changesBlocked} onChange={event => setStopped(event.target.checked)} />{RECOVERY_MESSAGES.stop}</label>
            {recovery.state === 'undo-available' ? <p>{RECOVERY_MESSAGES.reviewPauses}</p> : null}
            <button type="button" className="button button--primary" disabled={!stopped || busy || changesBlocked} onClick={() => request({ type: 'start-recovery', stopped: true, claim: recovery.claim }, 'Opening the backup...')}>{recovery.state === 'undo-available' ? 'Review backup' : recoveryActionLabel(restoredRollback)}</button>
          </div>
        ) : null}
        {canReview ? <>
          {isUndo ? <div className="recovery__action">
            <h3>Restore all files</h3>
            <p>Restore every backed up file. Files created by the {changeName} need deletion approval in View backup.</p>
            <button type="button" className="button button--primary" disabled={busy || confirmDiscard || needsApproval(allRestores)} onClick={() => request({ type: 'apply-recovery', choices: allRestores }, 'Restoring backed up files. Waiting for the reinstall choice and result...')}>Restore all files</button>
          </div> : null}
          <div className="recovery__action">
            <h3>Apply your choices</h3>
            <p>{isUndo ? 'Every file defaults to Restore backup. You can change individual choices in View backup.' : 'Keep or restore each file using the choices above.'}</p>
            <button type="button" className={`button button--${isUndo ? 'secondary' : 'primary'}`} disabled={busy || confirmDiscard || needsApproval(choices)} onClick={() => request({ type: 'apply-recovery', choices }, 'Applying file choices. Waiting for any reinstall choice and result...')}>Apply file choices</button>
          </div>
        </> : null}
        {canFinish && restoredRollback ? <div className="recovery__action">
          <h3>Delete saved backup</h3>
          {deletionConfirmation}
          <button type="button" ref={discardButton} className="button button--primary" disabled={busy || confirmDiscard || changesBlocked} onClick={openDeletionConfirmation}>Delete backup</button>
        </div> : canFinish ? <div className="recovery__action">
          <h3>Finish undo</h3>
          <p>The files match the backup. Delete the backup to allow dependency changes again.</p>
          <button type="button" className="button button--primary" disabled={busy || changesBlocked} onClick={() => request({ type: 'dismiss-recovery', stopped: true, discardIncomplete: false }, 'Deleting the backup...')}>Finish undo</button>
        </div> : null}
        {!canFinish && (recovery.canDismiss || canReview) ? <div className="recovery__action">
          <h3>Delete backup without restoring</h3>
          <p>{change === undefined ? 'Files you did not restore will stay as they are.' : `The ${change} will stay for files you did not restore.`} Deleting the backup cannot be undone.</p>
          {deletionConfirmation}
          <button type="button" ref={discardButton} className="button button--secondary" disabled={busy || confirmDiscard || changesBlocked} onClick={openDeletionConfirmation}>Delete backup without restoring</button>
        </div> : null}
        <div className="recovery__action">
          <h3>Decide later</h3>
          <p>{recovery.state === 'undo-available'
            ? 'You can close this review and keep making dependency changes. The next change replaces this backup.'
            : 'Dependency changes stay paused until this backup is resolved. Recovery never resumes by itself.'}</p>
          <button type="button" className="button button--secondary" disabled={busy} onClick={close}>Keep the backup for later</button>
        </div>
      </section>
    </section>
  );
}
