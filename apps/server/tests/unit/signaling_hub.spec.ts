import { type Readable, Writable } from 'node:stream';
import { test } from '@japa/runner';
import {
  ErrorCodeEnum,
  PlatformEnum,
  SseEventEnum,
  type CreateSessionResponseType,
  type OfferEventType,
} from '@airsong/protocol';

import { DEFAULT_MAX_SESSIONS_PER_NETWORK, DEFAULT_MAX_WAITING_LISTENERS_PER_SESSION } from '#config/limits';
import { PendingOfferError, PendingOfferLimitError } from '#sessions/pending_offers';
import { SessionLimitError, type SessionViewType } from '#sessions/session_registry';
import { SignalingHub } from '#sessions/signaling_hub';

import { createManualClock, type ManualClockType } from '../helpers/manual_timers.js';

const GRACE_MS = 30_000;
const OFFER_TIMEOUT_MS = 120_000;
const PING_MS = 15_000;
const SWEEP_MS = 10_000;
const SAFETY_TIMEOUT_MS = 5_000;

type SseFrameType = {
  raw: string;
  event: string;
  data: string;
};

type ReadableSseReaderType = {
  nextFrame: () => Promise<SseFrameType>;
  waitForEnd: () => Promise<void>;
  hasBufferedFrames: () => boolean;
  close: () => void;
};

function withSafetyTimeout<ResultType>(label: string, promise: Promise<ResultType>): Promise<ResultType> {
  const signal = AbortSignal.timeout(SAFETY_TIMEOUT_MS);
  return new Promise<ResultType>((resolve, reject): void => {
    if (signal.aborted) {
      reject(new Error(`${label} timed out after ${SAFETY_TIMEOUT_MS} ms`));
      return;
    }
    const onAbort = (): void => {
      reject(new Error(`${label} timed out after ${SAFETY_TIMEOUT_MS} ms`));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value): void => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error: unknown): void => {
        signal.removeEventListener('abort', onAbort);
        reject(error instanceof Error ? error : new Error(String(error), { cause: error }));
      },
    );
  });
}

function parseJson(text: string): unknown {
  return JSON.parse(text) as unknown;
}

function parseSseFrame(rawFrame: string): SseFrameType {
  const lines = rawFrame.split('\n');
  let eventName = '';
  const dataLines: string[] = [];
  for (const line of lines) {
    if (line.startsWith('event:')) {
      eventName = line.slice('event:'.length).trim();
    } else if (line.startsWith('data:')) {
      dataLines.push(line.slice('data:'.length).trimStart());
    }
  }
  return { raw: `${rawFrame}\n\n`, event: eventName, data: dataLines.join('\n') };
}

function createReadableSseReader(stream: Readable): ReadableSseReaderType {
  const decoder = new TextDecoder('utf-8');
  let buffer = '';
  const frames: SseFrameType[] = [];
  const frameWaiters: { resolve: (frame: SseFrameType) => void; reject: (error: Error) => void }[] = [];
  const endWaiters: { resolve: () => void; reject: (error: Error) => void }[] = [];
  let ended = false;
  let streamError: Error | null = null;

  const flushFrames = (): void => {
    for (;;) {
      const separatorIndex = buffer.indexOf('\n\n');
      if (separatorIndex === -1) {
        break;
      }
      const rawFrame = buffer.slice(0, separatorIndex);
      buffer = buffer.slice(separatorIndex + 2);
      if (rawFrame.length === 0) {
        continue;
      }
      const frame = parseSseFrame(rawFrame);
      const waiter = frameWaiters.shift();
      if (waiter !== undefined) {
        waiter.resolve(frame);
      } else {
        frames.push(frame);
      }
    }
  };

  const onData = (chunk: unknown): void => {
    if (typeof chunk === 'string') {
      buffer += chunk;
    } else if (chunk instanceof Uint8Array) {
      buffer += decoder.decode(new Uint8Array(chunk), { stream: true });
    } else {
      throw new Error(`Unexpected chunk type from Readable stream: ${typeof chunk}`);
    }
    flushFrames();
  };

  const finishEnd = (): void => {
    if (ended) {
      return;
    }
    ended = true;
    buffer += decoder.decode();
    flushFrames();
    while (frameWaiters.length > 0) {
      const waiter = frameWaiters.shift();
      waiter?.reject(streamError ?? new Error('SSE stream ended before next frame'));
    }
    while (endWaiters.length > 0) {
      const waiter = endWaiters.shift();
      if (streamError !== null) {
        waiter?.reject(streamError);
      } else {
        waiter?.resolve();
      }
    }
  };

  let closed = false;

  const onClose = (): void => {
    closed = true;
    if (ended) {
      return;
    }
    // Waiters for end or frames must reject if the stream closes without an 'end' event.
    const closeError = streamError ?? new Error('SSE stream closed without end');
    while (frameWaiters.length > 0) {
      const waiter = frameWaiters.shift();
      waiter?.reject(closeError);
    }
    while (endWaiters.length > 0) {
      const waiter = endWaiters.shift();
      waiter?.reject(closeError);
    }
  };

  const onError = (error: Error): void => {
    streamError = error;
  };

  stream.on('data', onData);
  stream.on('end', finishEnd);
  stream.on('close', onClose);
  stream.on('error', onError);

  return {
    nextFrame: (): Promise<SseFrameType> => {
      const buffered = frames.shift();
      if (buffered !== undefined) {
        return Promise.resolve(buffered);
      }
      if (ended) {
        return Promise.reject(streamError ?? new Error('SSE stream already ended'));
      }
      if (closed) {
        return Promise.reject(streamError ?? new Error('SSE stream closed without end'));
      }
      return withSafetyTimeout(
        'Reading next SSE frame from Readable',
        new Promise<SseFrameType>((resolve, reject): void => {
          frameWaiters.push({ resolve, reject });
        }),
      );
    },
    waitForEnd: (): Promise<void> => {
      if (ended) {
        return streamError === null ? Promise.resolve() : Promise.reject(streamError);
      }
      if (closed) {
        return Promise.reject(streamError ?? new Error('SSE stream closed without end'));
      }
      return withSafetyTimeout(
        'Waiting for Readable SSE stream end',
        new Promise<void>((resolve, reject): void => {
          endWaiters.push({ resolve, reject });
        }),
      );
    },
    hasBufferedFrames: (): boolean => frames.length > 0,
    close: (): void => {
      stream.off('data', onData);
      stream.off('end', finishEnd);
      stream.off('close', onClose);
      stream.off('error', onError);
      if (!stream.destroyed) {
        stream.destroy();
      }
    },
  };
}

function waitForStreamClose(stream: Readable): Promise<void> {
  if (stream.closed) {
    // `closed` turns true before 'error' and 'close' fire on the next tick; setImmediate runs after both.
    return new Promise<void>((resolve): void => {
      setImmediate(resolve);
    });
  }
  return withSafetyTimeout(
    'Waiting for Readable stream close',
    new Promise<void>((resolve): void => {
      stream.once('close', (): void => {
        resolve();
      });
    }),
  );
}

type StreamLifecycleType = {
  events: string[];
  errors: Error[];
};

function recordStreamLifecycle(stream: Readable): StreamLifecycleType {
  const record: StreamLifecycleType = { events: [], errors: [] };
  stream.on('error', (error: Error): void => {
    record.errors.push(error);
    record.events.push('error');
  });
  stream.on('end', (): void => {
    record.events.push('end');
  });
  stream.on('close', (): void => {
    record.events.push('close');
  });
  return record;
}

function requireOpenStream(hub: SignalingHub, sessionId: string, openedStreams: Set<Readable>): Readable {
  const stream = hub.openStream(sessionId);
  if (stream === null) {
    throw new Error(`Expected open stream for session ${sessionId}, received null`);
  }
  openedStreams.add(stream);
  return stream;
}

function requireSessionView(view: SessionViewType | null, label: string): SessionViewType {
  if (view === null) {
    throw new Error(`Expected session view for ${label}, received null`);
  }
  return view;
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
  throw new Error('Expected pending offer promise to reject, but it resolved');
}

function createTestHub(
  clock: ManualClockType,
  overrides: Partial<{
    graceMs: number;
    offerTimeoutMs: number;
    pingMs: number;
    sweepMs: number;
    maxSessionsPerNetwork: number;
    maxWaitingListenersPerSession: number;
  }> = {},
): SignalingHub {
  return new SignalingHub({
    now: clock.now,
    setTimer: clock.setTimer,
    graceMs: overrides.graceMs ?? GRACE_MS,
    offerTimeoutMs: overrides.offerTimeoutMs ?? OFFER_TIMEOUT_MS,
    pingMs: overrides.pingMs ?? PING_MS,
    sweepMs: overrides.sweepMs ?? SWEEP_MS,
    maxSessionsPerNetwork: overrides.maxSessionsPerNetwork ?? DEFAULT_MAX_SESSIONS_PER_NETWORK,
    maxWaitingListenersPerSession: overrides.maxWaitingListenersPerSession ?? DEFAULT_MAX_WAITING_LISTENERS_PER_SESSION,
  });
}

function createSession(hub: SignalingHub, name = 'Living Room'): CreateSessionResponseType {
  return hub.sessions.create({
    name,
    platform: PlatformEnum.MACOS,
    discoverable: true,
    ip: '203.0.113.10',
  });
}

test.group('SignalingHub', (group): void => {
  let clock: ManualClockType;
  let hub: SignalingHub;
  let openedStreams: Set<Readable>;
  let readers: Set<ReadableSseReaderType>;

  group.each.setup((): void => {
    clock = createManualClock();
    hub = createTestHub(clock);
    openedStreams = new Set<Readable>();
    readers = new Set<ReadableSseReaderType>();
  });

  group.each.teardown((): void => {
    for (const reader of readers) {
      reader.close();
    }
    for (const stream of openedStreams) {
      if (!stream.destroyed) {
        stream.destroy();
      }
    }
    hub.close();
    clock.cancelAll();
  });

  test('writes a PING SSE frame immediately on openStream and repeats every pingMs', async ({
    assert,
  }): Promise<void> => {
    assert.isNull(hub.openStream('unknown-session'));

    const created = createSession(hub);
    const stream = requireOpenStream(hub, created.sessionId, openedStreams);
    const reader = createReadableSseReader(stream);
    readers.add(reader);

    const firstFrame = await reader.nextFrame();
    assert.equal(firstFrame.raw, 'event: PING\ndata: {}\n\n');
    assert.equal(firstFrame.event, SseEventEnum.PING);
    assert.deepEqual(parseJson(firstFrame.data), {});

    // No extra PING fires before pingMs elapses.
    clock.advanceBy(PING_MS - 1);
    assert.isFalse(reader.hasBufferedFrames());
    assert.isTrue(hub.send(created.sessionId, { event: SseEventEnum.VIEWER_LEFT, data: { viewerId: 'marker' } }));
    const markerFrame = await reader.nextFrame();
    assert.equal(markerFrame.event, SseEventEnum.VIEWER_LEFT);

    clock.advanceBy(1);
    const secondPing = await reader.nextFrame();
    assert.equal(secondPing.raw, 'event: PING\ndata: {}\n\n');

    clock.advanceBy(PING_MS);
    const thirdPing = await reader.nextFrame();
    assert.equal(thirdPing.raw, 'event: PING\ndata: {}\n\n');

    // Expired sessions cannot open a stream.
    const expired = createSession(hub, 'Expired');
    clock.advanceBy(GRACE_MS);
    assert.isNull(hub.openStream(expired.sessionId));
  });

  test('attaches sender on openStream and starts grace period and cancels ping timer on close', async ({
    assert,
  }): Promise<void> => {
    const created = createSession(hub);
    assert.equal(requireSessionView(hub.sessions.byId(created.sessionId), 'before open').expiresAt, created.expiresAt);

    const stream = requireOpenStream(hub, created.sessionId, openedStreams);
    const reader = createReadableSseReader(stream);
    readers.add(reader);
    await reader.nextFrame();

    assert.isNull(requireSessionView(hub.sessions.byId(created.sessionId), 'attached').expiresAt);

    // Attached sessions survive past graceMs and across sweeps.
    clock.advanceBy(GRACE_MS * 2);
    assert.isNull(requireSessionView(hub.sessions.byId(created.sessionId), 'long attached').expiresAt);

    // Drain the PINGs from the clock advance, so any frame seen after the close is a new one.
    while (reader.hasBufferedFrames()) {
      await reader.nextFrame();
    }

    const closedPromise = waitForStreamClose(stream);
    stream.destroy();
    await closedPromise;

    const detachedAt = clock.now();
    const detachedView = requireSessionView(hub.sessions.byId(created.sessionId), 'detached');
    assert.equal(detachedView.expiresAt, detachedAt + GRACE_MS);
    assert.isFalse(hub.send(created.sessionId, { event: SseEventEnum.VIEWER_LEFT, data: { viewerId: 'v1' } }));

    // Only the repeating sweep timer remains active after the stream ping timer is cancelled.
    assert.equal(clock.activeCount(), 1);
    clock.advanceBy(PING_MS);
    assert.isFalse(reader.hasBufferedFrames());

    clock.advanceBy(GRACE_MS - PING_MS - 1);
    assert.isNotNull(hub.sessions.byId(created.sessionId));

    clock.advanceBy(1);
    assert.isNull(hub.sessions.byId(created.sessionId));
  });

  test('ends the first stream on a second openStream without detaching the sender', async ({
    assert,
  }): Promise<void> => {
    const created = createSession(hub);
    const stream1 = requireOpenStream(hub, created.sessionId, openedStreams);
    const reader1 = createReadableSseReader(stream1);
    readers.add(reader1);
    await reader1.nextFrame();

    const stream2 = requireOpenStream(hub, created.sessionId, openedStreams);
    const reader2 = createReadableSseReader(stream2);
    readers.add(reader2);

    await reader1.waitForEnd();
    assert.isNull(requireSessionView(hub.sessions.byId(created.sessionId), 'still attached').expiresAt);

    const initialPing2 = await reader2.nextFrame();
    assert.equal(initialPing2.event, SseEventEnum.PING);

    // Advancing beyond graceMs must not expire the session because stream1 closing did not detach.
    clock.advanceBy(GRACE_MS + SWEEP_MS);
    assert.isNull(requireSessionView(hub.sessions.byId(created.sessionId), 'after grace').expiresAt);

    // Drain any PINGs emitted during the clock advance before asserting event delivery.
    while (reader2.hasBufferedFrames()) {
      await reader2.nextFrame();
    }

    assert.isTrue(hub.send(created.sessionId, { event: SseEventEnum.VIEWER_LEFT, data: { viewerId: 'viewer-2' } }));
    const frame2 = await reader2.nextFrame();
    assert.equal(frame2.event, SseEventEnum.VIEWER_LEFT);
    assert.deepEqual(parseJson(frame2.data), { viewerId: 'viewer-2' });
    assert.isFalse(reader1.hasBufferedFrames());

    // Only one ping timer + one sweep timer should be active.
    assert.equal(clock.activeCount(), 2);

    const closed2 = waitForStreamClose(stream2);
    stream2.destroy();
    await closed2;
    assert.equal(
      requireSessionView(hub.sessions.byId(created.sessionId), 'detached after stream2').expiresAt,
      clock.now() + GRACE_MS,
    );
  });

  test('preserves CRLF SDPs and non-ASCII names in send and returns false when disconnected', async ({
    assert,
  }): Promise<void> => {
    assert.isFalse(hub.send('unknown-session', { event: SseEventEnum.VIEWER_LEFT, data: { viewerId: 'v1' } }));

    const created = createSession(hub);
    assert.isFalse(hub.send(created.sessionId, { event: SseEventEnum.VIEWER_LEFT, data: { viewerId: 'v1' } }));

    const stream = requireOpenStream(hub, created.sessionId, openedStreams);
    const reader = createReadableSseReader(stream);
    readers.add(reader);
    await reader.nextFrame();

    const offerPayload: OfferEventType = {
      viewerId: 'viewer-utf8',
      sdp: 'v=0\r\no=- 123 2 IN IP4 127.0.0.1\r\ns=Airsong\r\nt=0 0\r\na=group:BUNDLE 0\r\n',
      viewerName: 'Élodie 🎧 日本語',
    };
    assert.isTrue(hub.send(created.sessionId, { event: SseEventEnum.OFFER, data: offerPayload }));

    const offerFrame = await reader.nextFrame();
    assert.equal(offerFrame.event, SseEventEnum.OFFER);
    assert.deepEqual(parseJson(offerFrame.data), offerPayload);

    const leftPayload = { viewerId: 'viewer-utf8' };
    assert.isTrue(hub.send(created.sessionId, { event: SseEventEnum.VIEWER_LEFT, data: leftPayload }));
    const leftFrame = await reader.nextFrame();
    assert.equal(leftFrame.event, SseEventEnum.VIEWER_LEFT);
    assert.deepEqual(parseJson(leftFrame.data), leftPayload);

    const closedPromise = waitForStreamClose(stream);
    stream.destroy();
    await closedPromise;

    assert.isFalse(hub.send(created.sessionId, { event: SseEventEnum.VIEWER_LEFT, data: { viewerId: 'v2' } }));
  });

  test('removeSession ends the open stream, rejects pending offers, and leaves other sessions untouched', async ({
    assert,
  }): Promise<void> => {
    const sessionA = createSession(hub, 'Session A');
    const sessionB = createSession(hub, 'Session B');

    const streamA = requireOpenStream(hub, sessionA.sessionId, openedStreams);
    const readerA = createReadableSseReader(streamA);
    readers.add(readerA);
    await readerA.nextFrame();

    const streamB = requireOpenStream(hub, sessionB.sessionId, openedStreams);
    const readerB = createReadableSseReader(streamB);
    readers.add(readerB);
    await readerB.nextFrame();

    const offerA1 = hub.offers.create(sessionA.sessionId);
    const offerA2 = hub.offers.create(sessionA.sessionId);
    const offerB1 = hub.offers.create(sessionB.sessionId);
    const rejectionA1 = capturePendingOfferError(offerA1.promise);
    const rejectionA2 = capturePendingOfferError(offerA2.promise);

    assert.isTrue(hub.removeSession(sessionA.sessionId));
    // The session is gone and its entry is out of the map, so a send must not push after EOF.
    assert.isFalse(hub.send(sessionA.sessionId, { event: SseEventEnum.VIEWER_LEFT, data: { viewerId: 'va' } }));
    await readerA.waitForEnd();

    const errorA1 = await rejectionA1;
    const errorA2 = await rejectionA2;
    assert.equal(errorA1.code, ErrorCodeEnum.SESSION_NOT_FOUND);
    assert.equal(errorA2.code, ErrorCodeEnum.SESSION_NOT_FOUND);
    assert.isNull(hub.sessions.byId(sessionA.sessionId));

    assert.isFalse(hub.removeSession(sessionA.sessionId));
    assert.isFalse(hub.removeSession('unknown-session'));

    // Session B and its stream and offer remain unaffected.
    assert.isNotNull(hub.sessions.byId(sessionB.sessionId));
    assert.isTrue(hub.send(sessionB.sessionId, { event: SseEventEnum.VIEWER_LEFT, data: { viewerId: 'vb' } }));
    const frameB = await readerB.nextFrame();
    assert.equal(frameB.event, SseEventEnum.VIEWER_LEFT);

    assert.isTrue(hub.offers.resolve(sessionB.sessionId, offerB1.viewerId, 'v=0\r\n'));
    assert.equal(await offerB1.promise, 'v=0\r\n');
  });

  test('sweeps repeatedly every sweepMs to remove expired sessions and reject their offers', async ({
    assert,
  }): Promise<void> => {
    const sessionA = createSession(hub, 'Session A');
    const offerA = hub.offers.create(sessionA.sessionId);
    const rejectionA = capturePendingOfferError(offerA.promise);

    const sessionB = createSession(hub, 'Session B');
    const streamB = requireOpenStream(hub, sessionB.sessionId, openedStreams);
    const readerB = createReadableSseReader(streamB);
    readers.add(readerB);
    await readerB.nextFrame();
    const offerB = hub.offers.create(sessionB.sessionId);

    // First two sweeps occur before graceMs elapses.
    clock.advanceBy(SWEEP_MS * 2);
    assert.isNotNull(hub.sessions.byId(sessionA.sessionId));
    assert.equal(hub.offers.size, 2);

    // Third sweep at graceMs evicts session A and rejects offer A.
    clock.advanceBy(SWEEP_MS);
    const errorA = await rejectionA;
    assert.equal(errorA.code, ErrorCodeEnum.SESSION_NOT_FOUND);
    assert.isNull(hub.sessions.byId(sessionA.sessionId));
    assert.isNotNull(hub.sessions.byId(sessionB.sessionId));

    // A later unattached session is caught by subsequent repeating sweeps.
    const sessionC = createSession(hub, 'Session C');
    const offerC = hub.offers.create(sessionC.sessionId);
    const rejectionC = capturePendingOfferError(offerC.promise);
    clock.advanceBy(GRACE_MS);
    const errorC = await rejectionC;
    assert.equal(errorC.code, ErrorCodeEnum.SESSION_NOT_FOUND);
    assert.isNull(hub.sessions.byId(sessionC.sessionId));

    // Detaching session B allows the repeating sweep to evict it once graceMs passes.
    const closedB = waitForStreamClose(streamB);
    streamB.destroy();
    await closedB;
    const rejectionB = capturePendingOfferError(offerB.promise);
    clock.advanceBy(GRACE_MS + SWEEP_MS);
    const errorB = await rejectionB;
    assert.equal(errorB.code, ErrorCodeEnum.SESSION_NOT_FOUND);
    assert.isNull(hub.sessions.byId(sessionB.sessionId));
  });

  test('close ends all streams, rejects all offers, cancels all timers, and rejects later openStream', async ({
    assert,
  }): Promise<void> => {
    const sessionA = createSession(hub, 'Session A');
    const sessionB = createSession(hub, 'Session B');
    const sessionC = createSession(hub, 'Session C');

    const streamA = requireOpenStream(hub, sessionA.sessionId, openedStreams);
    const readerA = createReadableSseReader(streamA);
    readers.add(readerA);
    await readerA.nextFrame();

    const streamB = requireOpenStream(hub, sessionB.sessionId, openedStreams);
    const readerB = createReadableSseReader(streamB);
    readers.add(readerB);
    await readerB.nextFrame();

    const offerA = hub.offers.create(sessionA.sessionId);
    const offerB = hub.offers.create(sessionB.sessionId);
    const offerC = hub.offers.create(sessionC.sessionId);
    const rejectionA = capturePendingOfferError(offerA.promise);
    const rejectionB = capturePendingOfferError(offerB.promise);
    const rejectionC = capturePendingOfferError(offerC.promise);

    assert.isAbove(clock.activeCount(), 0);
    hub.close();

    await readerA.waitForEnd();
    await readerB.waitForEnd();
    await waitForStreamClose(streamA);
    await waitForStreamClose(streamB);

    assert.equal(
      requireSessionView(hub.sessions.byId(sessionA.sessionId), 'sessionA after close').expiresAt,
      clock.now() + GRACE_MS,
    );
    assert.equal(
      requireSessionView(hub.sessions.byId(sessionB.sessionId), 'sessionB after close').expiresAt,
      clock.now() + GRACE_MS,
    );

    const rejectionAResult = await rejectionA;
    assert.equal(rejectionAResult.code, ErrorCodeEnum.SESSION_NOT_FOUND);
    const rejectionBResult = await rejectionB;
    assert.equal(rejectionBResult.code, ErrorCodeEnum.SESSION_NOT_FOUND);
    const rejectionCResult = await rejectionC;
    assert.equal(rejectionCResult.code, ErrorCodeEnum.SESSION_NOT_FOUND);
    assert.equal(clock.activeCount(), 0);

    // Calling close() a second time is harmless and leaves no active timers.
    hub.close();
    assert.equal(clock.activeCount(), 0);

    // openStream and send reject activity after close().
    assert.isNull(hub.openStream(sessionA.sessionId));
    assert.isNull(hub.openStream(sessionC.sessionId));
    assert.isFalse(hub.send(sessionA.sessionId, { event: SseEventEnum.VIEWER_LEFT, data: { viewerId: 'v1' } }));
  });

  test('drops a slow client past 1 MiB of unread data, destroys its stream, and detaches the sender', async ({
    assert,
  }): Promise<void> => {
    const created = createSession(hub);
    const stream = requireOpenStream(hub, created.sessionId, openedStreams);
    stream.on('error', (): void => undefined);

    const largeSdp = `v=0\r\n${'a'.repeat(16_000 - 5)}`;
    for (let index = 0; index < 20; index += 1) {
      const accepted = hub.send(created.sessionId, {
        event: SseEventEnum.OFFER,
        data: { viewerId: `burst-${index}`, sdp: largeSdp, viewerName: 'Viewer' },
      });
      assert.isTrue(accepted);
    }

    let dropped = false;
    for (let index = 20; index < 100; index += 1) {
      const accepted = hub.send(created.sessionId, {
        event: SseEventEnum.OFFER,
        data: { viewerId: `flood-${index}`, sdp: largeSdp, viewerName: 'Viewer' },
      });
      if (!accepted) {
        dropped = true;
        break;
      }
    }
    assert.isTrue(dropped);
    assert.isTrue(stream.destroyed);

    await waitForStreamClose(stream);
    assert.equal(
      requireSessionView(hub.sessions.byId(created.sessionId), 'detached slow client').expiresAt,
      clock.now() + GRACE_MS,
    );
    assert.equal(clock.activeCount(), 1);
    assert.isFalse(hub.send(created.sessionId, { event: SseEventEnum.VIEWER_LEFT, data: { viewerId: 'after-drop' } }));
  });

  test('destroys unread streams with an error on supersede, removeSession, and close while ending read streams normally', async ({
    assert,
  }): Promise<void> => {
    const supersededSession = createSession(hub, 'Superseded');
    const unreadSuperseded = requireOpenStream(hub, supersededSession.sessionId, openedStreams);
    const supersededLifecycle = recordStreamLifecycle(unreadSuperseded);

    const readStream = requireOpenStream(hub, supersededSession.sessionId, openedStreams);
    const readReader = createReadableSseReader(readStream);
    readers.add(readReader);
    await readReader.nextFrame();

    await waitForStreamClose(unreadSuperseded);
    assert.lengthOf(supersededLifecycle.errors, 1);
    assert.deepEqual(supersededLifecycle.events, ['error', 'close']);

    const removedSession = createSession(hub, 'Removed');
    const unreadRemoved = requireOpenStream(hub, removedSession.sessionId, openedStreams);
    const removedLifecycle = recordStreamLifecycle(unreadRemoved);

    assert.isTrue(hub.removeSession(removedSession.sessionId));
    await waitForStreamClose(unreadRemoved);
    assert.lengthOf(removedLifecycle.errors, 1);
    assert.deepEqual(removedLifecycle.events, ['error', 'close']);

    const closedSession = createSession(hub, 'Closed');
    const unreadClosed = requireOpenStream(hub, closedSession.sessionId, openedStreams);
    const closedLifecycle = recordStreamLifecycle(unreadClosed);

    const readLifecycle: string[] = [];
    readStream.on('end', (): void => {
      readLifecycle.push('end');
    });
    readStream.on('close', (): void => {
      readLifecycle.push('close');
    });

    hub.close();
    await waitForStreamClose(unreadClosed);
    await readReader.waitForEnd();
    await waitForStreamClose(readStream);

    assert.lengthOf(closedLifecycle.errors, 1);
    assert.deepEqual(closedLifecycle.events, ['error', 'close']);
    assert.deepEqual(readLifecycle, ['end', 'close']);
  });

  test('destroys paused streams with an error on removeSession, supersede, and close when readableLength is 0', async ({
    assert,
  }): Promise<void> => {
    const sinks: Writable[] = [];
    try {
      const cases: { label: string; endStream: (sessionId: string) => void }[] = [
        {
          label: 'Stalled Remove',
          endStream: (sessionId: string): void => {
            assert.isTrue(hub.removeSession(sessionId));
          },
        },
        {
          label: 'Stalled Supersede',
          endStream: (sessionId: string): void => {
            requireOpenStream(hub, sessionId, openedStreams);
          },
        },
        {
          label: 'Stalled Close',
          endStream: (): void => {
            hub.close();
          },
        },
      ];

      for (const testCase of cases) {
        const created = createSession(hub, testCase.label);
        const stream = requireOpenStream(hub, created.sessionId, openedStreams);
        const lifecycle = recordStreamLifecycle(stream);
        const sink = new Writable({
          highWaterMark: 1,
          // Never invoke the callback so backpressure stays active and the piped stream remains paused.
          write: (): void => undefined,
        });
        sinks.push(sink);
        stream.pipe(sink);

        // setImmediate runs after pipe() flows the initial PING into sink and pauses the hub stream.
        await new Promise<void>((resolve): void => {
          setImmediate(resolve);
        });
        assert.equal(stream.readableLength, 0);
        assert.isFalse(stream.readableFlowing);

        testCase.endStream(created.sessionId);
        await waitForStreamClose(stream);

        assert.lengthOf(lifecycle.errors, 1);
        assert.deepEqual(lifecycle.events, ['error', 'close']);
      }
    } finally {
      for (const sink of sinks) {
        if (!sink.destroyed) {
          sink.destroy();
        }
      }
    }
  });

  test('passes maxSessionsPerNetwork and maxWaitingListenersPerSession to their stores', async ({
    assert,
  }): Promise<void> => {
    const customHub = createTestHub(clock, { maxSessionsPerNetwork: 2, maxWaitingListenersPerSession: 2 });
    try {
      const first = createSession(customHub, 'First');
      createSession(customHub, 'Second');
      assert.throws((): void => {
        createSession(customHub, 'Overflow');
      }, SessionLimitError);

      const offer1 = customHub.offers.create(first.sessionId);
      const offer2 = customHub.offers.create(first.sessionId);
      assert.throws((): void => {
        customHub.offers.create(first.sessionId);
      }, PendingOfferLimitError);

      assert.isTrue(customHub.offers.resolve(first.sessionId, offer1.viewerId, 'v=0\r\n'));
      assert.isTrue(customHub.offers.resolve(first.sessionId, offer2.viewerId, 'v=0\r\n'));
      await offer1.promise;
      await offer2.promise;
    } finally {
      customHub.close();
    }
  });
});
