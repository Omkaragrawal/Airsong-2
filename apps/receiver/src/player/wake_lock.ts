export type WakeLockControllerType = {
  acquire: () => Promise<void>;
  release: () => Promise<void>;
  dispose: () => void;
};

/**
 * Keeps the screen awake while listening, where the Screen Wake Lock API is available. The lock
 * is dropped by the browser when the tab is hidden, so it is re-acquired on `visibilitychange`.
 * Everything degrades silently when the API is missing or a request is denied.
 */
export function createWakeLock(): WakeLockControllerType {
  let sentinel: WakeLockSentinel | null = null;
  let wanted = false;
  let pending: Promise<void> | null = null;
  // Bumped by release()/dispose() so an acquisition that resolves afterwards knows it is stale.
  let generation = 0;

  const supported = 'wakeLock' in navigator;

  const request = async (): Promise<void> => {
    if (!supported || !wanted || sentinel !== null || document.visibilityState !== 'visible') {
      return;
    }
    // Coalesce: share an in-flight acquisition instead of starting another. But that one may turn
    // out stale (a release() happened while it was pending) and release its own lock, leaving none
    // held — so after it settles, call request() again. Its guard re-acquires a fresh lock only if
    // one is still wanted and none is held, otherwise it no-ops. `pending` is cleared by then, so
    // the retry starts a fresh acquisition and cannot loop.
    if (pending !== null) {
      await pending;
      await request();
      return;
    }
    const acquisitionGeneration = generation;
    const attempt = (async (): Promise<void> => {
      try {
        const acquired = await navigator.wakeLock.request('screen');
        // release()/dispose() bumps the generation whenever it clears `wanted`, so this alone
        // detects that the lock arrived too late.
        if (acquisitionGeneration !== generation) {
          // release()/dispose() ran while acquiring: drop this lock immediately.
          try {
            await acquired.release();
          } catch {
            // Already released.
          }
          return;
        }
        sentinel = acquired;
        acquired.addEventListener('release', (): void => {
          if (sentinel === acquired) {
            sentinel = null;
          }
        });
      } catch {
        // Denied or unsupported: listening continues without keeping the screen on.
      }
    })();
    pending = attempt;
    try {
      await attempt;
    } finally {
      if (pending === attempt) {
        pending = null;
      }
    }
  };

  const onVisibility = (): void => {
    if (wanted && document.visibilityState === 'visible') {
      void request();
    }
  };
  document.addEventListener('visibilitychange', onVisibility);

  const acquire = async (): Promise<void> => {
    wanted = true;
    await request();
  };

  const release = async (): Promise<void> => {
    wanted = false;
    generation += 1;
    const current = sentinel;
    sentinel = null;
    if (current !== null) {
      try {
        await current.release();
      } catch {
        // Already released.
      }
    }
  };

  const dispose = (): void => {
    document.removeEventListener('visibilitychange', onVisibility);
    void release();
  };

  return { acquire, release, dispose };
}
