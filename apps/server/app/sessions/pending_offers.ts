import { randomUUID } from 'node:crypto';

import { ErrorCodeEnum } from '@airsong/protocol';

/** Options for the store. The timer is injected so timeouts can be driven deterministically and never use real time. */
export type PendingOffersOptionsType = {
  timeoutMs: number;
  maxPerSession: number;
  setTimer: (callback: () => void, ms: number) => () => void;
};

/** The rejection reason for a pending offer, carrying the client-facing error code the caller settled it with. */
export class PendingOfferError extends Error {
  public readonly code: ErrorCodeEnum;

  public constructor(code: ErrorCodeEnum) {
    super(`Pending offer rejected: ${code}`);
    this.name = 'PendingOfferError';
    this.code = code;
  }
}

/**
 * Thrown by {@link PendingOffers.create} when the session already has the most waiting offers it may hold.
 * The message carries no session id, since it may be logged upstream; the controller turns it into a 429.
 */
export class PendingOfferLimitError extends Error {
  public constructor() {
    super('Waiting-offer limit reached for this session');
    this.name = 'PendingOfferLimitError';
  }
}

/** One waiting offer. Private to the store so its promise callbacks and timer canceller stay internal. */
type PendingOfferRecordType = {
  sessionId: string;
  viewerId: string;
  cancelTimer: () => void;
  resolve: (sdp: string) => void;
  reject: (error: PendingOfferError) => void;
};

/**
 * Tracks viewer offers waiting for a sender's answer. Each offer resolves with the answer SDP, or rejects with a
 * {@link PendingOfferError}. Presence in the map is the "still waiting" state, so settling happens exactly once:
 * the first of resolve, reject, timeout or rejectSession removes the record and cancels its timer, and any later
 * callback finds nothing to do.
 */
export class PendingOffers {
  private readonly timeoutMs: number;

  private readonly maxPerSession: number;

  private readonly setTimer: (callback: () => void, ms: number) => () => void;

  private readonly offers = new Map<string, PendingOfferRecordType>();

  public constructor(options: PendingOffersOptionsType) {
    this.timeoutMs = options.timeoutMs;
    this.maxPerSession = options.maxPerSession;
    this.setTimer = options.setTimer;
  }

  public get size(): number {
    return this.offers.size;
  }

  public create(sessionId: string): { viewerId: string; promise: Promise<string> } {
    // Cap waiting offers per session before allocating anything: at the limit nothing is stored and no
    // timer is armed, so a rejected listener leaves no trace and frees up as each offer settles. The
    // count scans the live map, so every settle path (resolve, reject, timeout, session removal) frees a
    // place automatically. Only this session is affected; others keep their own count.
    if (this.countForSession(sessionId) >= this.maxPerSession) {
      throw new PendingOfferLimitError();
    }

    const viewerId = randomUUID();

    // The executor runs synchronously, so these placeholders are replaced with the real callbacks before use.
    let resolvePromise: (sdp: string) => void = (): void => undefined;
    let rejectPromise: (error: PendingOfferError) => void = (): void => undefined;
    const promise = new Promise<string>((resolve, reject): void => {
      resolvePromise = resolve;
      rejectPromise = reject;
    });

    const record: PendingOfferRecordType = {
      sessionId,
      viewerId,
      cancelTimer: (): void => undefined,
      resolve: resolvePromise,
      reject: rejectPromise,
    };

    // Register before arming the timer so the timeout callback can always find the record; if setTimer throws,
    // drop the record so nothing is left waiting in the map.
    this.offers.set(viewerId, record);
    try {
      record.cancelTimer = this.setTimer((): void => {
        this.expire(viewerId);
      }, this.timeoutMs);
    } catch (error: unknown) {
      this.offers.delete(viewerId);
      throw error;
    }

    return { viewerId, promise };
  }

  public resolve(sessionId: string, viewerId: string, sdp: string): boolean {
    const record = this.take(sessionId, viewerId);
    if (record === null) {
      return false;
    }
    record.resolve(sdp);
    return true;
  }

  public reject(sessionId: string, viewerId: string, code: ErrorCodeEnum): boolean {
    const record = this.take(sessionId, viewerId);
    if (record === null) {
      return false;
    }
    record.reject(new PendingOfferError(code));
    return true;
  }

  public rejectSession(sessionId: string, code: ErrorCodeEnum): void {
    // Deleting the current entry during a Map iteration is safe, so finalize() can run inside the loop.
    for (const record of this.offers.values()) {
      if (record.sessionId === sessionId) {
        this.finalize(record);
        record.reject(new PendingOfferError(code));
      }
    }
  }

  /**
   * Rejects every pending offer with the given code, whatever session it belongs to, and cancels each
   * offer's timer. Used when the hub shuts down, so no offer is left waiting on a store that is going away.
   */
  public rejectAll(code: ErrorCodeEnum): void {
    // Deleting the current entry during a Map iteration is safe, so finalize() can run inside the loop.
    for (const record of this.offers.values()) {
      this.finalize(record);
      record.reject(new PendingOfferError(code));
    }
  }

  private expire(viewerId: string): void {
    const record = this.offers.get(viewerId);
    if (record === undefined) {
      // Already settled and removed; a timer tick that still fires afterwards must change nothing.
      return;
    }
    this.finalize(record);
    record.reject(new PendingOfferError(ErrorCodeEnum.SENDER_TIMEOUT));
  }

  private countForSession(sessionId: string): number {
    // Presence in the map is the "still waiting" state, so this live count drops as soon as any offer of
    // the session is settled and removed by finalize(), which frees a place for the next listener.
    let count = 0;
    for (const record of this.offers.values()) {
      if (record.sessionId === sessionId) {
        count += 1;
      }
    }
    return count;
  }

  private take(sessionId: string, viewerId: string): PendingOfferRecordType | null {
    const record = this.offers.get(viewerId);
    if (record === undefined) {
      // Nothing is pending for this viewer, so there is nothing to settle.
      return null;
    }
    if (record.sessionId !== sessionId) {
      // The offer belongs to another session, so one session can never answer another's offer.
      return null;
    }
    this.finalize(record);
    return record;
  }

  private finalize(record: PendingOfferRecordType): void {
    // Remove first so the record is gone before the timer is touched; absence from the map means "settled".
    this.offers.delete(record.viewerId);
    record.cancelTimer();
  }
}
