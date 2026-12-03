import type { WebviewToHostMessage } from '../../src/host/webviewProtocol.js';

interface AnimationFrames {
  request(callback: () => void): number;
  cancel(id: number): void;
}

interface RenderRetries {
  set(callback: () => void, delayMs: number): ReturnType<typeof setTimeout>;
  clear(id: ReturnType<typeof setTimeout>): void;
  now(): number;
  onVisible(callback: () => void): () => void;
}

/** One tracker per webview load. Cleanup belongs to the committed snapshot's effect. */
export function createSnapshotRenderTracker(
  enabled: boolean,
  postMessage: (message: Extract<WebviewToHostMessage, { type: 'rendered' }>) => void,
  frames: AnimationFrames = {
    request: (callback) => requestAnimationFrame(callback),
    cancel: (id) => cancelAnimationFrame(id),
  },
  retries: RenderRetries = {
    set: (callback, delayMs) => setTimeout(callback, delayMs),
    clear: (id) => clearTimeout(id),
    now: () => performance.now(),
    onVisible: (callback) => {
      const listener = (): void => { if (document.visibilityState === 'visible') callback(); };
      document.addEventListener('visibilitychange', listener);
      return () => document.removeEventListener('visibilitychange', listener);
    },
  }
): (generatedAt: string, onPaint?: () => void) => (() => void) | undefined {
  const snapshots = new Map<string, { acknowledged: boolean; attempts: number; nextAttemptAt: number; measured: boolean }>();
  let cancelCurrent: (() => void) | undefined;
  return (generatedAt, onPaint) => {
    cancelCurrent?.();
    cancelCurrent = undefined;
    let snapshot = snapshots.get(generatedAt);
    if (snapshot === undefined) {
      snapshot = { acknowledged: false, attempts: 0, nextAttemptAt: 0, measured: false };
      snapshots.set(generatedAt, snapshot);
    }
    const state = snapshot;
    const needsAcknowledgement = (): boolean => enabled && !state.acknowledged && state.attempts < 3;
    if (!needsAcknowledgement() && (onPaint === undefined || state.measured)) return;
    let active = true;
    let reachedSecondFrame = false;
    let sending = false;
    let firstFrame: number | undefined;
    let secondFrame: number | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let retryGeneration = 0;
    let removeVisibilityListener: (() => void) | undefined;
    const cancel = (): void => {
      active = false;
      retryGeneration += 1;
      if (firstFrame !== undefined) frames.cancel(firstFrame);
      if (secondFrame !== undefined) frames.cancel(secondFrame);
      if (timer !== undefined) retries.clear(timer);
      removeVisibilityListener?.();
    };
    const scheduleRetry = (delayMs: number): void => {
      if (timer !== undefined) retries.clear(timer);
      const generation = ++retryGeneration;
      timer = retries.set(() => {
        if (!active || generation !== retryGeneration) return;
        timer = undefined;
        acknowledge();
      }, delayMs);
    };
    const acknowledge = (): void => {
      if (!active || sending || !reachedSecondFrame || !needsAcknowledgement()) return;
      const remainingMs = state.nextAttemptAt - retries.now();
      if (remainingMs > 0) {
        scheduleRetry(remainingMs);
        return;
      }
      state.attempts += 1;
      sending = true;
      try {
        postMessage({ type: 'rendered', generatedAt });
        state.acknowledged = true;
        cancel();
      } catch {
        if (!active || !needsAcknowledgement()) {
          cancel();
          return;
        }
        const delayMs = state.attempts === 1 ? 100 : 200;
        state.nextAttemptAt = retries.now() + delayMs;
        scheduleRetry(delayMs);
      } finally {
        sending = false;
      }
    };
    cancelCurrent = cancel;
    if (needsAcknowledgement()) removeVisibilityListener = retries.onVisible(acknowledge);
    firstFrame = frames.request(() => {
      if (!active) return;
      secondFrame = frames.request(() => {
        if (!active) return;
        // This second frame is a timing boundary. It does not prove a physical paint.
        reachedSecondFrame = true;
        acknowledge();
        if (!state.measured && onPaint !== undefined) {
          state.measured = true;
          onPaint();
        }
        // A restarted effect keeps the original retry deadline and attempt budget.
        if (active && needsAcknowledgement() && timer === undefined) {
          scheduleRetry(Math.max(0, state.nextAttemptAt - retries.now()));
        }
      });
    });
    return cancel;
  };
}
