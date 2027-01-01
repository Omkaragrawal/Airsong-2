export const BASE_NOW_MS = 1_700_000_000_000;

const MAX_TIMERS_PER_ADVANCE = 10_000;

type ScheduledTimerType = {
  id: number;
  fireAt: number;
  callback: () => void;
  cancelled: boolean;
};

export type ManualClockType = {
  now: () => number;
  setTimer: (callback: () => void, ms: number) => () => void;
  advanceBy: (ms: number) => void;
  activeCount: () => number;
  cancelAll: () => void;
};

function findNextTimer(active: ReadonlyMap<number, ScheduledTimerType>, targetNow: number): ScheduledTimerType | null {
  let next: ScheduledTimerType | null = null;
  for (const entry of active.values()) {
    if (entry.cancelled || entry.fireAt > targetNow) {
      continue;
    }
    if (next === null || entry.fireAt < next.fireAt || (entry.fireAt === next.fireAt && entry.id < next.id)) {
      next = entry;
    }
  }
  return next;
}

/**
 * Deterministic manual clock and one-shot timer scheduler for tests.
 */
export function createManualClock(initialNowMs = BASE_NOW_MS): ManualClockType {
  let currentNow = initialNowMs;
  let nextId = 0;
  const active = new Map<number, ScheduledTimerType>();

  const now = (): number => currentNow;

  const setTimer = (callback: () => void, ms: number): (() => void) => {
    nextId += 1;
    const id = nextId;
    const delayMs = Number.isFinite(ms) ? Math.max(0, ms) : 0;
    const entry: ScheduledTimerType = {
      id,
      fireAt: currentNow + delayMs,
      callback,
      cancelled: false,
    };
    active.set(id, entry);
    return (): void => {
      if (entry.cancelled) {
        return;
      }
      entry.cancelled = true;
      active.delete(id);
    };
  };

  const advanceBy = (ms: number): void => {
    if (!Number.isFinite(ms) || ms < 0) {
      throw new Error(`Manual clock can only advance by a non-negative finite duration, received ${ms}`);
    }
    const targetNow = currentNow + ms;
    let firedCount = 0;
    for (;;) {
      const next = findNextTimer(active, targetNow);
      if (next === null) {
        break;
      }
      firedCount += 1;
      if (firedCount > MAX_TIMERS_PER_ADVANCE) {
        throw new Error(`Exceeded ${MAX_TIMERS_PER_ADVANCE} timers in a single advanceBy(${ms}) call`);
      }
      next.cancelled = true;
      active.delete(next.id);
      currentNow = next.fireAt;
      next.callback();
    }
    currentNow = targetNow;
  };

  const activeCount = (): number => active.size;

  const cancelAll = (): void => {
    for (const entry of active.values()) {
      entry.cancelled = true;
    }
    active.clear();
  };

  return { now, setTimer, advanceBy, activeCount, cancelAll };
}
