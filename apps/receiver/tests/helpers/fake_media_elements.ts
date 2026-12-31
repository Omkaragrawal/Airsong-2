import { type DeferredType } from './async_helpers.js';

type PendingPlayEntryType = {
  reject: (reason?: unknown) => void;
};

type ElementMediaStateType = {
  paused: boolean;
  srcObject: MediaProvider | null;
  playCount: number;
  pauseCount: number;
  rejectError: Error | null;
  pendingPlay: DeferredType<void> | null;
  pendingPlayRejects: Set<PendingPlayEntryType>;
};

export type FakeMediaElementsHandleType = {
  getPlayCount: (element: HTMLMediaElement) => number;
  getPauseCount: (element: HTMLMediaElement) => number;
  setRejectPlay: (element: HTMLMediaElement, error: Error | null) => void;
  setPendingPlay: (element: HTMLMediaElement, deferred: DeferredType<void> | null) => void;
  restore: () => void;
};

export function installFakeMediaElements(): FakeMediaElementsHandleType {
  const proto = HTMLMediaElement.prototype;
  const originalPlay = Object.getOwnPropertyDescriptor(proto, 'play');
  const originalPause = Object.getOwnPropertyDescriptor(proto, 'pause');
  const originalPaused = Object.getOwnPropertyDescriptor(proto, 'paused');
  const originalSrcObject = Object.getOwnPropertyDescriptor(proto, 'srcObject');

  const states = new WeakMap<HTMLMediaElement, ElementMediaStateType>();

  const getState = (element: HTMLMediaElement): ElementMediaStateType => {
    const existing = states.get(element);
    if (existing !== undefined) {
      return existing;
    }
    const created: ElementMediaStateType = {
      paused: true,
      srcObject: null,
      playCount: 0,
      pauseCount: 0,
      rejectError: null,
      pendingPlay: null,
      pendingPlayRejects: new Set<PendingPlayEntryType>(),
    };
    states.set(element, created);
    return created;
  };

  Object.defineProperty(proto, 'paused', {
    configurable: true,
    get(this: HTMLMediaElement): boolean {
      return getState(this).paused;
    },
  });

  Object.defineProperty(proto, 'srcObject', {
    configurable: true,
    get(this: HTMLMediaElement): MediaProvider | null {
      return getState(this).srcObject;
    },
    set(this: HTMLMediaElement, value: MediaProvider | null): void {
      getState(this).srcObject = value;
    },
  });

  Object.defineProperty(proto, 'play', {
    configurable: true,
    writable: true,
    value(this: HTMLMediaElement): Promise<void> {
      const state = getState(this);
      state.playCount += 1;

      const pending = state.pendingPlay;
      state.pendingPlay = null;

      if (state.paused && state.rejectError !== null) {
        return Promise.reject(state.rejectError);
      }

      const wasPaused = state.paused;
      if (wasPaused) {
        state.paused = false;
      }

      if (!wasPaused && pending === null) {
        return Promise.resolve();
      }

      let eventDispatched = !wasPaused;
      let pendingResolved = pending === null;
      let resolvePromise: () => void = (): void => undefined;
      let rejectPromise: (reason?: unknown) => void = (): void => undefined;

      const playPromise = new Promise<void>((resolve, reject): void => {
        resolvePromise = resolve;
        rejectPromise = reject;
      });

      const entry: PendingPlayEntryType = {
        reject: (reason?: unknown): void => {
          if (state.pendingPlayRejects.delete(entry)) {
            rejectPromise(reason);
          }
        },
      };
      state.pendingPlayRejects.add(entry);

      const tryResolve = (): void => {
        if (eventDispatched && pendingResolved && state.pendingPlayRejects.delete(entry)) {
          resolvePromise();
        }
      };

      if (wasPaused) {
        queueMicrotask((): void => {
          this.dispatchEvent(new Event('play'));
          this.dispatchEvent(new Event('playing'));
          eventDispatched = true;
          tryResolve();
        });
      }

      if (pending !== null) {
        pending.promise.then(
          (): void => {
            pendingResolved = true;
            tryResolve();
          },
          (reason: unknown): void => {
            entry.reject(reason);
          },
        );
      }

      return playPromise;
    },
  });

  Object.defineProperty(proto, 'pause', {
    configurable: true,
    writable: true,
    value(this: HTMLMediaElement): void {
      const state = getState(this);
      state.pauseCount += 1;

      const pendingEntries = [...state.pendingPlayRejects];
      for (const entry of pendingEntries) {
        entry.reject(new DOMException('The play() request was interrupted by a call to pause().', 'AbortError'));
      }
      state.pendingPlayRejects.clear();

      if (!state.paused) {
        state.paused = true;
        queueMicrotask((): void => {
          this.dispatchEvent(new Event('pause'));
        });
      }
    },
  });

  const restoreDescriptor = (key: string, descriptor: PropertyDescriptor | undefined): void => {
    if (descriptor === undefined) {
      Reflect.deleteProperty(proto, key);
    } else {
      Object.defineProperty(proto, key, descriptor);
    }
  };

  return {
    getPlayCount: (element: HTMLMediaElement): number => getState(element).playCount,
    getPauseCount: (element: HTMLMediaElement): number => getState(element).pauseCount,
    setRejectPlay: (element: HTMLMediaElement, error: Error | null): void => {
      getState(element).rejectError = error;
    },
    setPendingPlay: (element: HTMLMediaElement, deferred: DeferredType<void> | null): void => {
      getState(element).pendingPlay = deferred;
    },
    restore: (): void => {
      restoreDescriptor('play', originalPlay);
      restoreDescriptor('pause', originalPause);
      restoreDescriptor('paused', originalPaused);
      restoreDescriptor('srcObject', originalSrcObject);
    },
  };
}
