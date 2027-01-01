import { test } from '@japa/runner';
import { ErrorCodeEnum } from '@airsong/protocol';

import { DEFAULT_MAX_WAITING_LISTENERS_PER_SESSION as DEFAULT_MAX_PER_SESSION } from '#config/limits';
import {
  PendingOfferError,
  PendingOfferLimitError,
  PendingOffers,
  type PendingOffersOptionsType,
} from '#sessions/pending_offers';

const DEFAULT_TIMEOUT_MS = 15_000;

type RecordedTimerType = {
  callback: () => void;
  ms: number;
  cancelled: boolean;
};

type FakeTimersType = {
  timers: RecordedTimerType[];
  setTimer: (callback: () => void, ms: number) => () => void;
};

function createFakeTimers(): FakeTimersType {
  const timers: RecordedTimerType[] = [];
  const setTimer = (callback: () => void, ms: number): (() => void) => {
    const entry: RecordedTimerType = {
      callback,
      ms,
      cancelled: false,
    };
    timers.push(entry);
    return (): void => {
      entry.cancelled = true;
    };
  };
  return { timers, setTimer };
}

function requireTimer(timers: readonly RecordedTimerType[], index: number): RecordedTimerType {
  const entry = timers[index];
  if (entry === undefined) {
    throw new Error(`Expected recorded timer at index ${index}`);
  }
  return entry;
}

async function capturePendingOfferError(promise: Promise<unknown>): Promise<PendingOfferError> {
  try {
    await promise;
  } catch (error: unknown) {
    if (error instanceof PendingOfferError) {
      return error;
    }
    throw new Error(`Expected PendingOfferError, received ${String(error)}`, { cause: error });
  }
  throw new Error('Expected promise to reject, but it resolved');
}

function capturePendingOfferLimitError(offers: PendingOffers, sessionId: string): PendingOfferLimitError {
  try {
    offers.create(sessionId);
  } catch (error: unknown) {
    if (error instanceof PendingOfferLimitError) {
      return error;
    }
    throw new Error(`Expected PendingOfferLimitError, received ${String(error)}`, { cause: error });
  }
  throw new Error('Expected PendingOffers.create to throw PendingOfferLimitError');
}

test.group('PendingOffers', (): void => {
  test('assigns a unique viewerId for every created offer', async ({ assert }): Promise<void> => {
    const { setTimer } = createFakeTimers();
    const offers = new PendingOffers({
      timeoutMs: DEFAULT_TIMEOUT_MS,
      maxPerSession: DEFAULT_MAX_PER_SESSION,
      setTimer,
    });

    const created = [
      { sessionId: 'session-1', ...offers.create('session-1') },
      { sessionId: 'session-1', ...offers.create('session-1') },
      { sessionId: 'session-2', ...offers.create('session-2') },
      { sessionId: 'session-2', ...offers.create('session-2') },
    ];

    const viewerIds = created.map((offer): string => offer.viewerId);
    for (const viewerId of viewerIds) {
      assert.isString(viewerId);
      assert.isAbove(viewerId.length, 0);
    }
    assert.equal(new Set(viewerIds).size, created.length);

    for (const offer of created) {
      assert.isTrue(offers.resolve(offer.sessionId, offer.viewerId, 'v=0\r\n'));
      await offer.promise;
    }
    assert.equal(offers.size, 0);
  });

  test('resolves a pending offer once with the answer SDP and updates size', async ({ assert }): Promise<void> => {
    const { setTimer } = createFakeTimers();
    const options: PendingOffersOptionsType = {
      timeoutMs: DEFAULT_TIMEOUT_MS,
      maxPerSession: DEFAULT_MAX_PER_SESSION,
      setTimer,
    };
    const offers = new PendingOffers(options);
    assert.equal(offers.size, 0);

    const offer = offers.create('session-1');
    assert.equal(offers.size, 1);

    const answerSdp = 'v=0\r\no=- 1 1 IN IP4 127.0.0.1\r\n';
    assert.isTrue(offers.resolve('session-1', offer.viewerId, answerSdp));
    assert.equal(offers.size, 0);
    assert.equal(await offer.promise, answerSdp);

    assert.isFalse(offers.resolve('session-1', offer.viewerId, 'v=0\r\nsecond'));
    assert.isFalse(offers.reject('session-1', offer.viewerId, ErrorCodeEnum.INVALID_SDP));
    assert.isFalse(offers.resolve('session-1', 'unknown-viewer', answerSdp));
    assert.isFalse(offers.reject('session-1', 'unknown-viewer', ErrorCodeEnum.INVALID_SDP));
    assert.equal(offers.size, 0);
  });

  test('rejects a pending offer once with PendingOfferError carrying the error code', async ({
    assert,
  }): Promise<void> => {
    const { setTimer } = createFakeTimers();
    const offers = new PendingOffers({
      timeoutMs: DEFAULT_TIMEOUT_MS,
      maxPerSession: DEFAULT_MAX_PER_SESSION,
      setTimer,
    });

    const offer = offers.create('session-1');
    assert.equal(offers.size, 1);

    // Attach rejection handler before settling so no unhandledRejection fires.
    const rejection = capturePendingOfferError(offer.promise);
    assert.isTrue(offers.reject('session-1', offer.viewerId, ErrorCodeEnum.INVALID_SDP));
    assert.equal(offers.size, 0);

    const error = await rejection;
    assert.instanceOf(error, Error);
    assert.equal(error.code, ErrorCodeEnum.INVALID_SDP);

    assert.isFalse(offers.reject('session-1', offer.viewerId, ErrorCodeEnum.SESSION_FULL));
    assert.isFalse(offers.resolve('session-1', offer.viewerId, 'v=0\r\n'));
    assert.equal(offers.size, 0);
  });

  test('rejects with SENDER_TIMEOUT when the injected timer fires after timeoutMs', async ({
    assert,
  }): Promise<void> => {
    const { timers, setTimer } = createFakeTimers();
    const offers = new PendingOffers({
      timeoutMs: DEFAULT_TIMEOUT_MS,
      maxPerSession: DEFAULT_MAX_PER_SESSION,
      setTimer,
    });

    const offer = offers.create('session-1');
    assert.lengthOf(timers, 1);
    const timer = requireTimer(timers, 0);
    assert.equal(timer.ms, DEFAULT_TIMEOUT_MS);

    const rejection = capturePendingOfferError(offer.promise);
    timer.callback();

    const error = await rejection;
    assert.equal(error.code, ErrorCodeEnum.SENDER_TIMEOUT);
    assert.equal(offers.size, 0);
  });

  test('enforces exactly-once settlement across resolve, reject, timeout, and timer cancellation', async ({
    assert,
  }): Promise<void> => {
    const { timers, setTimer } = createFakeTimers();
    const offers = new PendingOffers({
      timeoutMs: DEFAULT_TIMEOUT_MS,
      maxPerSession: DEFAULT_MAX_PER_SESSION,
      setTimer,
    });

    // Timeout wins, then late resolve and reject return false.
    const timedOutOffer = offers.create('session-1');
    const timeoutRejection = capturePendingOfferError(timedOutOffer.promise);
    const firstTimer = requireTimer(timers, 0);
    firstTimer.callback();
    const timeoutError = await timeoutRejection;
    assert.equal(timeoutError.code, ErrorCodeEnum.SENDER_TIMEOUT);
    assert.isFalse(offers.resolve('session-1', timedOutOffer.viewerId, 'v=0\r\nlate'));
    assert.isFalse(offers.reject('session-1', timedOutOffer.viewerId, ErrorCodeEnum.INVALID_SDP));
    assert.equal(offers.size, 0);

    // Resolve cancels timer, and a timer callback still firing afterwards changes nothing.
    const resolvedOffer = offers.create('session-1');
    const secondTimer = requireTimer(timers, 1);
    assert.isTrue(offers.resolve('session-1', resolvedOffer.viewerId, 'v=0\r\nwinner'));
    assert.isTrue(secondTimer.cancelled);
    secondTimer.callback();
    assert.equal(await resolvedOffer.promise, 'v=0\r\nwinner');
    assert.equal(offers.size, 0);

    // Reject cancels timer, and a timer callback still firing afterwards changes nothing.
    const rejectedOffer = offers.create('session-1');
    const thirdTimer = requireTimer(timers, 2);
    const explicitRejection = capturePendingOfferError(rejectedOffer.promise);
    assert.isTrue(offers.reject('session-1', rejectedOffer.viewerId, ErrorCodeEnum.SESSION_FULL));
    assert.isTrue(thirdTimer.cancelled);
    thirdTimer.callback();
    const rejectedError = await explicitRejection;
    assert.equal(rejectedError.code, ErrorCodeEnum.SESSION_FULL);
    assert.equal(offers.size, 0);
  });

  test('ignores resolve and reject when viewerId is used with a different sessionId', async ({
    assert,
  }): Promise<void> => {
    const { timers, setTimer } = createFakeTimers();
    const offers = new PendingOffers({
      timeoutMs: DEFAULT_TIMEOUT_MS,
      maxPerSession: DEFAULT_MAX_PER_SESSION,
      setTimer,
    });

    const offer = offers.create('session-a');
    const timer = requireTimer(timers, 0);

    assert.isFalse(offers.resolve('session-b', offer.viewerId, 'v=0\r\nwrong'));
    assert.isFalse(offers.reject('session-b', offer.viewerId, ErrorCodeEnum.INVALID_SDP));
    assert.equal(offers.size, 1);
    assert.isFalse(timer.cancelled);

    assert.isTrue(offers.resolve('session-a', offer.viewerId, 'v=0\r\nright'));
    assert.equal(await offer.promise, 'v=0\r\nright');
    assert.isTrue(timer.cancelled);
    assert.equal(offers.size, 0);
  });

  test('rejects all pending offers for a session without affecting other sessions', async ({
    assert,
  }): Promise<void> => {
    const { timers, setTimer } = createFakeTimers();
    const offers = new PendingOffers({
      timeoutMs: DEFAULT_TIMEOUT_MS,
      maxPerSession: DEFAULT_MAX_PER_SESSION,
      setTimer,
    });

    const offerA1 = offers.create('session-a');
    const offerA2 = offers.create('session-a');
    const offerB1 = offers.create('session-b');
    assert.equal(offers.size, 3);

    const rejectionA1 = capturePendingOfferError(offerA1.promise);
    const rejectionA2 = capturePendingOfferError(offerA2.promise);

    offers.rejectSession('session-a', ErrorCodeEnum.SESSION_NOT_FOUND);

    const errorA1 = await rejectionA1;
    const errorA2 = await rejectionA2;
    assert.equal(errorA1.code, ErrorCodeEnum.SESSION_NOT_FOUND);
    assert.equal(errorA2.code, ErrorCodeEnum.SESSION_NOT_FOUND);

    assert.isTrue(requireTimer(timers, 0).cancelled);
    assert.isTrue(requireTimer(timers, 1).cancelled);
    assert.isFalse(requireTimer(timers, 2).cancelled);
    assert.equal(offers.size, 1);

    // Rejecting an unknown or already-empty session is a no-op.
    offers.rejectSession('unknown-session', ErrorCodeEnum.SESSION_NOT_FOUND);
    assert.equal(offers.size, 1);

    assert.isTrue(offers.resolve('session-b', offerB1.viewerId, 'v=0\r\nb1'));
    assert.equal(await offerB1.promise, 'v=0\r\nb1');
    assert.isTrue(requireTimer(timers, 2).cancelled);
    assert.equal(offers.size, 0);
  });

  test('passes the configured timeoutMs option to setTimer', async ({ assert }): Promise<void> => {
    const { timers, setTimer } = createFakeTimers();
    const offers = new PendingOffers({
      timeoutMs: 2_500,
      maxPerSession: DEFAULT_MAX_PER_SESSION,
      setTimer,
    });

    const offer = offers.create('session-1');
    assert.lengthOf(timers, 1);
    assert.equal(requireTimer(timers, 0).ms, 2_500);

    // Resolve the offer so no pending promise or active timer remains.
    assert.isTrue(offers.resolve('session-1', offer.viewerId, 'v=0\r\n'));
    await offer.promise;
  });

  test('ignores a late timer callback after settlement for the same session', async ({ assert }): Promise<void> => {
    const { timers, setTimer } = createFakeTimers();
    const offers = new PendingOffers({
      timeoutMs: DEFAULT_TIMEOUT_MS,
      maxPerSession: DEFAULT_MAX_PER_SESSION,
      setTimer,
    });

    const offer1 = offers.create('session-1');
    const timer1 = requireTimer(timers, 0);
    assert.isTrue(offers.resolve('session-1', offer1.viewerId, 'v=0\r\noffer1'));
    assert.equal(await offer1.promise, 'v=0\r\noffer1');

    const offer2 = offers.create('session-1');
    assert.equal(offers.size, 1);

    // A stale timeout from offer 1 must not settle or drop offer 2.
    timer1.callback();
    assert.equal(offers.size, 1);
    assert.isFalse(offers.resolve('session-1', offer1.viewerId, 'v=0\r\nlate'));
    assert.equal(offers.size, 1);

    assert.isTrue(offers.resolve('session-1', offer2.viewerId, 'v=0\r\noffer2'));
    assert.equal(await offer2.promise, 'v=0\r\noffer2');
    assert.equal(offers.size, 0);
  });

  test('rethrows the setTimer error from create without storing an offer', ({ assert }): void => {
    const timerError = new Error('Timer setup failed');
    const offers = new PendingOffers({
      timeoutMs: DEFAULT_TIMEOUT_MS,
      maxPerSession: DEFAULT_MAX_PER_SESSION,
      setTimer: (): (() => void) => {
        throw timerError;
      },
    });

    let caughtError: unknown;
    try {
      offers.create('session-1');
    } catch (error: unknown) {
      caughtError = error;
    }

    assert.strictEqual(caughtError, timerError);
    assert.equal(offers.size, 0);
  });

  test('throws PendingOfferLimitError without storing an offer, starting a timer, or leaking sessionId at maxPerSession', async ({
    assert,
  }): Promise<void> => {
    const { timers, setTimer } = createFakeTimers();
    const offers = new PendingOffers({ timeoutMs: DEFAULT_TIMEOUT_MS, maxPerSession: 2, setTimer });
    const sessionId = 'private-session-id-42';

    const offer1 = offers.create(sessionId);
    const offer2 = offers.create(sessionId);
    assert.equal(offers.size, 2);
    assert.lengthOf(timers, 2);

    const limitError = capturePendingOfferLimitError(offers, sessionId);
    assert.instanceOf(limitError, Error);
    assert.isFalse(limitError.message.includes(sessionId));
    assert.equal(offers.size, 2);
    assert.lengthOf(timers, 2);

    const other1 = offers.create('other-session');
    const other2 = offers.create('other-session');
    assert.equal(offers.size, 4);
    assert.lengthOf(timers, 4);
    capturePendingOfferLimitError(offers, 'other-session');
    assert.equal(offers.size, 4);
    assert.lengthOf(timers, 4);

    for (const [id, offer] of [
      [sessionId, offer1],
      [sessionId, offer2],
      ['other-session', other1],
      ['other-session', other2],
    ] as const) {
      assert.isTrue(offers.resolve(id, offer.viewerId, 'v=0\r\n'));
      await offer.promise;
    }
    assert.equal(offers.size, 0);
  });

  test('frees a waiting offer place when an offer is resolved', async ({ assert }): Promise<void> => {
    const { setTimer } = createFakeTimers();
    const offers = new PendingOffers({ timeoutMs: DEFAULT_TIMEOUT_MS, maxPerSession: 2, setTimer });

    const offer1 = offers.create('session-1');
    const offer2 = offers.create('session-1');
    capturePendingOfferLimitError(offers, 'session-1');

    assert.isTrue(offers.resolve('session-1', offer1.viewerId, 'v=0\r\nfirst'));
    assert.equal(await offer1.promise, 'v=0\r\nfirst');

    const offer3 = offers.create('session-1');
    assert.equal(offers.size, 2);
    capturePendingOfferLimitError(offers, 'session-1');

    assert.isTrue(offers.resolve('session-1', offer2.viewerId, 'v=0\r\nsecond'));
    assert.isTrue(offers.resolve('session-1', offer3.viewerId, 'v=0\r\nthird'));
    assert.equal(await offer2.promise, 'v=0\r\nsecond');
    assert.equal(await offer3.promise, 'v=0\r\nthird');
    assert.equal(offers.size, 0);
  });

  test('frees a waiting offer place when an offer is rejected', async ({ assert }): Promise<void> => {
    const { setTimer } = createFakeTimers();
    const offers = new PendingOffers({ timeoutMs: DEFAULT_TIMEOUT_MS, maxPerSession: 2, setTimer });

    const offer1 = offers.create('session-1');
    const offer2 = offers.create('session-1');
    capturePendingOfferLimitError(offers, 'session-1');

    const rejection1 = capturePendingOfferError(offer1.promise);
    assert.isTrue(offers.reject('session-1', offer1.viewerId, ErrorCodeEnum.SESSION_FULL));
    const error1 = await rejection1;
    assert.equal(error1.code, ErrorCodeEnum.SESSION_FULL);

    const offer3 = offers.create('session-1');
    assert.equal(offers.size, 2);
    capturePendingOfferLimitError(offers, 'session-1');

    assert.isTrue(offers.resolve('session-1', offer2.viewerId, 'v=0\r\nsecond'));
    assert.isTrue(offers.resolve('session-1', offer3.viewerId, 'v=0\r\nthird'));
    await offer2.promise;
    await offer3.promise;
    assert.equal(offers.size, 0);
  });

  test('frees a waiting offer place when an offer times out', async ({ assert }): Promise<void> => {
    const { timers, setTimer } = createFakeTimers();
    const offers = new PendingOffers({ timeoutMs: DEFAULT_TIMEOUT_MS, maxPerSession: 2, setTimer });

    const offer1 = offers.create('session-1');
    const offer2 = offers.create('session-1');
    capturePendingOfferLimitError(offers, 'session-1');

    const rejection1 = capturePendingOfferError(offer1.promise);
    requireTimer(timers, 0).callback();
    const error1 = await rejection1;
    assert.equal(error1.code, ErrorCodeEnum.SENDER_TIMEOUT);

    const offer3 = offers.create('session-1');
    assert.equal(offers.size, 2);
    capturePendingOfferLimitError(offers, 'session-1');

    assert.isTrue(offers.resolve('session-1', offer2.viewerId, 'v=0\r\nsecond'));
    assert.isTrue(offers.resolve('session-1', offer3.viewerId, 'v=0\r\nthird'));
    await offer2.promise;
    await offer3.promise;
    assert.equal(offers.size, 0);
  });

  test('frees waiting offer places when the session is removed via rejectSession', async ({
    assert,
  }): Promise<void> => {
    const { setTimer } = createFakeTimers();
    const offers = new PendingOffers({ timeoutMs: DEFAULT_TIMEOUT_MS, maxPerSession: 2, setTimer });

    const offer1 = offers.create('session-1');
    const offer2 = offers.create('session-1');
    const otherOffer = offers.create('session-2');
    capturePendingOfferLimitError(offers, 'session-1');

    const rejection1 = capturePendingOfferError(offer1.promise);
    const rejection2 = capturePendingOfferError(offer2.promise);
    offers.rejectSession('session-1', ErrorCodeEnum.SESSION_NOT_FOUND);
    const error1 = await rejection1;
    const error2 = await rejection2;
    assert.equal(error1.code, ErrorCodeEnum.SESSION_NOT_FOUND);
    assert.equal(error2.code, ErrorCodeEnum.SESSION_NOT_FOUND);

    const replacement1 = offers.create('session-1');
    const replacement2 = offers.create('session-1');
    assert.equal(offers.size, 3);
    capturePendingOfferLimitError(offers, 'session-1');

    assert.isTrue(offers.resolve('session-2', otherOffer.viewerId, 'v=0\r\nother'));
    assert.isTrue(offers.resolve('session-1', replacement1.viewerId, 'v=0\r\nr1'));
    assert.isTrue(offers.resolve('session-1', replacement2.viewerId, 'v=0\r\nr2'));
    await otherOffer.promise;
    await replacement1.promise;
    await replacement2.promise;
    assert.equal(offers.size, 0);
  });
});
