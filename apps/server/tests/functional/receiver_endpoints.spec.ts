import { randomUUID } from 'node:crypto';
import { createConnection } from 'node:net';
import { type Assert } from '@japa/assert';
import { test } from '@japa/runner';
import {
  ErrorCodeEnum,
  NAME_MAX_LENGTH,
  nearbySessionSchema,
  offerEventSchema,
  PlatformEnum,
  SDP_MAX_BYTES,
  sessionSummarySchema,
  SseEventEnum,
  type CreateSessionResponseType,
  type OfferEventType,
  type ViewerLeftEventType,
} from '@airsong/protocol';

import {
  DEFAULT_MAX_SESSIONS_PER_NETWORK,
  DEFAULT_MAX_WAITING_LISTENERS_PER_SESSION,
  MAX_FAILED_LOOKUPS,
} from '#config/limits';
import { SignalingHub } from '#sessions/signaling_hub';

import {
  assertErrorBody,
  createSessionViaHttp,
  nextClientIp,
  openHttpSse,
  parseJson,
  sendPipelinedGets,
  sendRequest,
  TEST_TIMEOUT_MS,
  withSafetyTimeout,
  type HttpSseClientType,
  type SseFrameType,
} from '../helpers/http.js';
import { createManualClock, type ManualClockType } from '../helpers/manual_timers.js';
import { startTestApp, type TestAppType } from '../helpers/test_app.js';

const GRACE_MS = 30_000;
const OFFER_TIMEOUT_MS = 120_000;
const PING_MS = 15_000;
const SWEEP_MS = 10_000;
const SAFETY_TIMEOUT_MS = 5_000;
const VALID_SDP = 'v=0\r\no=- 12345 2 IN IP4 127.0.0.1\r\ns=Airsong\r\nt=0 0\r\n';
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type SettledFetchType = { ok: true; response: Response } | { ok: false; error: unknown };

async function nextNonPingFrame(client: HttpSseClientType): Promise<SseFrameType> {
  for (;;) {
    const frame = await client.nextFrame();
    if (frame.event !== (SseEventEnum.PING as string)) {
      return frame;
    }
  }
}

async function openSenderStream(options: {
  baseUrl: string;
  sessionId: string;
  senderToken: string;
  ip: string;
  openClients: Set<HttpSseClientType>;
}): Promise<HttpSseClientType> {
  const client = await openHttpSse({
    url: `${options.baseUrl}/api/sessions/${options.sessionId}/events`,
    headers: { 'authorization': `Bearer ${options.senderToken}`, 'x-forwarded-for': options.ip },
    openClients: options.openClients,
  });
  const initial = await client.nextFrame();
  if (initial.event !== (SseEventEnum.PING as string)) {
    throw new Error(`Expected initial PING frame, received ${initial.event}`);
  }
  return client;
}

async function readOfferFrame(assert: Assert, client: HttpSseClientType): Promise<OfferEventType> {
  const frame = await nextNonPingFrame(client);
  assert.equal(frame.event, SseEventEnum.OFFER);
  const raw = parseJson(frame.data);
  assert.isObject(raw);
  assert.isNotNull(raw);
  const parsed = offerEventSchema.parse(raw);
  // Schema parsing trims viewerName itself, so compare the raw JSON value to catch untrimmed payloads.
  assert.equal((raw as Record<string, unknown>).viewerName, parsed.viewerName);
  return parsed;
}

async function readViewerLeftFrame(assert: Assert, client: HttpSseClientType): Promise<ViewerLeftEventType> {
  const frame = await nextNonPingFrame(client);
  assert.equal(frame.event, SseEventEnum.VIEWER_LEFT);
  const parsed = parseJson(frame.data);
  assert.isObject(parsed);
  assert.isNotNull(parsed);
  const record = parsed as Record<string, unknown>;
  assert.sameMembers(Object.keys(record), ['viewerId']);
  assert.isString(record.viewerId);
  if (typeof record.viewerId !== 'string') {
    assert.fail('Expected viewerId to be a string');
  }
  return { viewerId: record.viewerId };
}

async function assertNoPriorSseEvents(options: {
  assert: Assert;
  hub: SignalingHub;
  sessionId: string;
  sseClient: HttpSseClientType;
}): Promise<void> {
  const markerId = `marker-${randomUUID()}`;
  const sent = options.hub.send(options.sessionId, {
    event: SseEventEnum.VIEWER_LEFT,
    data: { viewerId: markerId },
  });
  options.assert.isTrue(sent);
  const next = await readViewerLeftFrame(options.assert, options.sseClient);
  options.assert.equal(next.viewerId, markerId);
}

function startWhepPost(options: {
  baseUrl: string;
  codePath: string;
  ip: string;
  sdp?: string;
  headers?: Record<string, string>;
  query?: string;
  signal?: AbortSignal;
}): Promise<SettledFetchType> {
  const suffix = options.query === undefined ? '' : `?${options.query}`;
  const signal =
    options.signal === undefined
      ? AbortSignal.timeout(SAFETY_TIMEOUT_MS)
      : AbortSignal.any([options.signal, AbortSignal.timeout(SAFETY_TIMEOUT_MS)]);
  return fetch(`${options.baseUrl}/api/sessions/${options.codePath}/whep${suffix}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/sdp',
      'x-forwarded-for': options.ip,
      ...options.headers,
    },
    body: options.sdp,
    signal,
  }).then(
    (response): SettledFetchType => ({ ok: true, response }),
    (error: unknown): SettledFetchType => ({ ok: false, error }),
  );
}

function requireFetchResponse(result: SettledFetchType, label: string): Response {
  if (!result.ok) {
    throw new Error(`Expected HTTP response for ${label}, but fetch rejected`, { cause: result.error });
  }
  return result.response;
}

async function answerOfferViaHttp(options: {
  baseUrl: string;
  sessionId: string;
  senderToken: string;
  viewerId: string;
  ip: string;
  body: { sdp: string } | { error: ErrorCodeEnum };
}): Promise<Response> {
  return await sendRequest(`${options.baseUrl}/api/sessions/${options.sessionId}/answers/${options.viewerId}`, {
    method: 'POST',
    ip: options.ip,
    headers: { 'authorization': `Bearer ${options.senderToken}`, 'content-type': 'application/json' },
    body: JSON.stringify(options.body),
  });
}

function unusedSessionCode(hub: SignalingHub): string {
  const candidates = ['AAAAAA', 'BBBBBB', 'CCCCCC', 'DDDDDD'];
  for (const candidate of candidates) {
    if (hub.sessions.byCode(candidate) === null) {
      return candidate;
    }
  }
  throw new Error('Could not pick an unused session code');
}

function formatMixedCode(code: string): string {
  return ` ${code.slice(0, 2).toLowerCase()}-${code.slice(2, 4)} ${code.slice(4).toLowerCase()} `;
}

function assertRetryAfterHeader(assert: Assert, response: Response): void {
  const retryAfter = response.headers.get('retry-after');
  assert.isNotNull(retryAfter);
  assert.match(retryAfter ?? '', /^[1-9]\d*$/);
}

async function createStreamedSession(options: {
  baseUrl: string;
  ip: string;
  openClients: Set<HttpSseClientType>;
  body?: Record<string, unknown>;
}): Promise<{ created: CreateSessionResponseType; sseClient: HttpSseClientType }> {
  const { response, created } = await createSessionViaHttp({
    baseUrl: options.baseUrl,
    ip: options.ip,
    body: options.body,
  });
  if (response.status !== 201) {
    throw new Error(`Expected 201 creating session, got ${response.status}`);
  }
  const sseClient = await openSenderStream({
    baseUrl: options.baseUrl,
    sessionId: created.sessionId,
    senderToken: created.senderToken,
    ip: options.ip,
    openClients: options.openClients,
  });
  return { created, sseClient };
}

test.group('Receiver endpoints', (group): void => {
  group.each.timeout(TEST_TIMEOUT_MS);

  let testApp: TestAppType;
  let clock: ManualClockType;
  let hub: SignalingHub;
  let openClients: Set<HttpSseClientType>;
  let clientIp: string;

  group.setup(async (): Promise<void> => {
    testApp = await startTestApp();
  });

  group.each.setup((): void => {
    clock = createManualClock();
    hub = new SignalingHub({
      now: clock.now,
      setTimer: clock.setTimer,
      graceMs: GRACE_MS,
      offerTimeoutMs: OFFER_TIMEOUT_MS,
      pingMs: PING_MS,
      sweepMs: SWEEP_MS,
      maxSessionsPerNetwork: DEFAULT_MAX_SESSIONS_PER_NETWORK,
      maxWaitingListenersPerSession: DEFAULT_MAX_WAITING_LISTENERS_PER_SESSION,
    });
    testApp.swapHub(hub);
    openClients = new Set<HttpSseClientType>();
    clientIp = nextClientIp();
  });

  group.each.teardown(async (): Promise<void> => {
    for (const client of openClients) {
      await client.close();
    }
    hub.close();
    clock.cancelAll();
    testApp.restoreHub();
  });

  test('GET /api/sessions/nearby lists discoverable live sessions on caller network', async ({
    assert,
  }): Promise<void> => {
    // Checking nearby before any session exists confirms the literal path is not treated as a code.
    const emptyRes = await sendRequest(`${testApp.baseUrl}/api/sessions/nearby`, {
      method: 'GET',
      ip: clientIp,
    });
    assert.equal(emptyRes.status, 200);
    assert.equal(emptyRes.headers.get('cache-control')?.toLowerCase(), 'no-store');
    assert.deepEqual(parseJson(await emptyRes.text()), []);

    const { created: liveDiscoverable } = await createStreamedSession({
      baseUrl: testApp.baseUrl,
      ip: clientIp,
      openClients,
      body: { name: 'Living Room', platform: PlatformEnum.MACOS, discoverable: true },
    });

    const { created: privateSession } = await createStreamedSession({
      baseUrl: testApp.baseUrl,
      ip: clientIp,
      openClients,
      body: { name: 'Private Room', platform: PlatformEnum.WINDOWS, discoverable: false },
    });

    const { created: hiddenLater } = await createStreamedSession({
      baseUrl: testApp.baseUrl,
      ip: clientIp,
      openClients,
      body: { name: 'Kitchen', platform: PlatformEnum.LINUX, discoverable: true },
    });
    const patchRes = await sendRequest(`${testApp.baseUrl}/api/sessions/${hiddenLater.sessionId}`, {
      method: 'PATCH',
      ip: clientIp,
      headers: { 'authorization': `Bearer ${hiddenLater.senderToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ discoverable: false }),
    });
    assert.equal(patchRes.status, 204);

    await createSessionViaHttp({
      baseUrl: testApp.baseUrl,
      ip: clientIp,
      body: { name: 'Expiring', platform: PlatformEnum.WEB, discoverable: true },
    });

    const otherIp = nextClientIp();
    await createSessionViaHttp({
      baseUrl: testApp.baseUrl,
      ip: otherIp,
      body: { name: 'Neighbor', platform: PlatformEnum.ANDROID, discoverable: true },
    });

    // Expire the unattached session while keeping the streamed session live.
    clock.advanceBy(GRACE_MS);

    assert.isNotNull(hub.sessions.byId(privateSession.sessionId));
    assert.isNotNull(hub.sessions.byId(hiddenLater.sessionId));

    const nearbyRes = await sendRequest(`${testApp.baseUrl}/api/sessions/nearby`, {
      method: 'GET',
      ip: clientIp,
    });
    assert.equal(nearbyRes.status, 200);
    assert.equal(nearbyRes.headers.get('cache-control')?.toLowerCase(), 'no-store');
    const nearbyJson = parseJson(await nearbyRes.text());
    assert.isArray(nearbyJson);
    const nearbyList = nearbyJson as unknown[];
    assert.lengthOf(nearbyList, 1);

    const first = nearbyList[0];
    assert.isObject(first);
    assert.isNotNull(first);
    assert.sameMembers(Object.keys(first as Record<string, unknown>), ['code', 'name', 'platform']);
    assert.deepEqual(nearbySessionSchema.parse(first), {
      code: liveDiscoverable.code,
      name: 'Living Room',
      platform: PlatformEnum.MACOS,
    });

    const thirdIp = nextClientIp();
    const thirdRes = await sendRequest(`${testApp.baseUrl}/api/sessions/nearby`, {
      method: 'GET',
      ip: thirdIp,
    });
    assert.equal(thirdRes.status, 200);
    assert.deepEqual(parseJson(await thirdRes.text()), []);

    // IPv6 clients sharing a /64 prefix see each other's discoverable sessions; a different /64 sees [].
    const { created: v6Session } = await createSessionViaHttp({
      baseUrl: testApp.baseUrl,
      ip: '2001:db8:cafe:3001::1',
      body: { name: 'IPv6 Studio', platform: PlatformEnum.IOS, discoverable: true },
    });
    const sameSlash64Res = await sendRequest(`${testApp.baseUrl}/api/sessions/nearby`, {
      method: 'GET',
      ip: '2001:db8:cafe:3001::2',
    });
    assert.equal(sameSlash64Res.status, 200);
    assert.deepEqual(parseJson(await sameSlash64Res.text()), [
      { code: v6Session.code, name: 'IPv6 Studio', platform: PlatformEnum.IOS },
    ]);

    const otherSlash64Res = await sendRequest(`${testApp.baseUrl}/api/sessions/nearby`, {
      method: 'GET',
      ip: '2001:db8:cafe:3002::1',
    });
    assert.equal(otherSlash64Res.status, 200);
    assert.deepEqual(parseJson(await otherSlash64Res.text()), []);
  });

  test('GET /api/sessions/:code returns summary for typed codes and 404 for bad codes', async ({
    assert,
  }): Promise<void> => {
    const { created: hiddenSession } = await createSessionViaHttp({
      baseUrl: testApp.baseUrl,
      ip: clientIp,
      body: { name: 'Private Mac', platform: PlatformEnum.MACOS, discoverable: false },
    });

    const typedForms = [
      hiddenSession.code,
      hiddenSession.code.toLowerCase(),
      `${hiddenSession.code.slice(0, 3)}-${hiddenSession.code.slice(3)}`,
      `${hiddenSession.code.slice(0, 3)}%20${hiddenSession.code.slice(3)}`,
      encodeURIComponent(formatMixedCode(hiddenSession.code)),
    ];

    for (const codeForm of typedForms) {
      const res = await sendRequest(`${testApp.baseUrl}/api/sessions/${codeForm}`, {
        method: 'GET',
        ip: clientIp,
      });
      assert.equal(res.status, 200);
      assert.equal(res.headers.get('cache-control')?.toLowerCase(), 'no-store');
      const body = parseJson(await res.text());
      assert.isObject(body);
      assert.isNotNull(body);
      assert.sameMembers(Object.keys(body as Record<string, unknown>), ['name', 'platform']);
      assert.deepEqual(sessionSummarySchema.parse(body), {
        name: 'Private Mac',
        platform: PlatformEnum.MACOS,
      });
    }

    const { created: expiredSession } = await createSessionViaHttp({
      baseUrl: testApp.baseUrl,
      ip: clientIp,
      body: { name: 'Soon Gone', platform: PlatformEnum.WEB, discoverable: true },
    });
    const { created: deletedSession } = await createSessionViaHttp({
      baseUrl: testApp.baseUrl,
      ip: clientIp,
      body: { name: 'Deleted', platform: PlatformEnum.LINUX, discoverable: true },
    });
    const deleteRes = await sendRequest(`${testApp.baseUrl}/api/sessions/${deletedSession.sessionId}`, {
      method: 'DELETE',
      ip: clientIp,
      headers: { authorization: `Bearer ${deletedSession.senderToken}` },
    });
    assert.equal(deleteRes.status, 204);

    clock.advanceBy(GRACE_MS);

    const missingCodes = [
      unusedSessionCode(hub),
      'ABC',
      'ABCDEFG',
      'OIL012',
      'AB_DEF',
      expiredSession.code,
      deletedSession.code,
    ];
    for (const badCode of missingCodes) {
      // Use a fresh IP per failed lookup so the rate limiter never masks a 404.
      const res = await sendRequest(`${testApp.baseUrl}/api/sessions/${badCode}`, {
        method: 'GET',
        ip: nextClientIp(),
      });
      await assertErrorBody(assert, res, { status: 404, code: ErrorCodeEnum.SESSION_NOT_FOUND });
    }
  });

  test('POST /api/sessions/:code/whep relays OFFER and answers 201 with exact SDP and Location', async ({
    assert,
  }): Promise<void> => {
    const { created, sseClient } = await createStreamedSession({
      baseUrl: testApp.baseUrl,
      ip: clientIp,
      openClients,
    });

    const offerSdp = 'v=0\r\no=- 101 2 IN IP4 127.0.0.1\r\ns=Airsong Élodie 🎧 日本語\r\nt=0 0\r\n';
    const answerSdp = 'v=0\r\no=- 202 2 IN IP4 127.0.0.1\r\ns=Réponse 🔊 中文\r\nt=0 0\r\n';
    const mixedCode = encodeURIComponent(formatMixedCode(created.code));

    const receiverIp = nextClientIp();
    const whepPromise1 = startWhepPost({
      baseUrl: testApp.baseUrl,
      codePath: mixedCode,
      ip: receiverIp,
      sdp: offerSdp,
    });

    const offer1 = await readOfferFrame(assert, sseClient);
    assert.match(offer1.viewerId, UUID_PATTERN);
    assert.equal(offer1.sdp, offerSdp);
    assert.equal(offer1.viewerName, 'Listener');

    const answerRes1 = await answerOfferViaHttp({
      baseUrl: testApp.baseUrl,
      sessionId: created.sessionId,
      senderToken: created.senderToken,
      viewerId: offer1.viewerId,
      ip: clientIp,
      body: { sdp: answerSdp },
    });
    assert.equal(answerRes1.status, 204);

    const whepRes1 = requireFetchResponse(await whepPromise1, 'first WHEP answer');
    assert.equal(whepRes1.status, 201);
    assert.equal(whepRes1.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase(), 'application/sdp');
    assert.equal(whepRes1.headers.get('cache-control')?.toLowerCase(), 'no-store');
    assert.equal(whepRes1.headers.get('location'), `/api/sessions/${created.code}/whep/${offer1.viewerId}`);
    assert.equal(await whepRes1.text(), answerSdp);
    assert.equal(hub.offers.size, 0);

    // No VIEWER_LEFT is sent after a 201 answer.
    await assertNoPriorSseEvents({ assert, hub, sessionId: created.sessionId, sseClient });

    // A second offer receives a fresh viewerId.
    const whepPromise2 = startWhepPost({
      baseUrl: testApp.baseUrl,
      codePath: created.code,
      ip: receiverIp,
      sdp: VALID_SDP,
    });
    const offer2 = await readOfferFrame(assert, sseClient);
    assert.match(offer2.viewerId, UUID_PATTERN);
    assert.notEqual(offer2.viewerId, offer1.viewerId);

    const answerRes2 = await answerOfferViaHttp({
      baseUrl: testApp.baseUrl,
      sessionId: created.sessionId,
      senderToken: created.senderToken,
      viewerId: offer2.viewerId,
      ip: clientIp,
      body: { sdp: VALID_SDP },
    });
    assert.equal(answerRes2.status, 204);
    const whepRes2 = requireFetchResponse(await whepPromise2, 'second WHEP answer');
    assert.equal(whepRes2.status, 201);
  });

  test('POST /api/sessions/:code/whep trims valid names and defaults invalid ones to Listener', async ({
    assert,
  }): Promise<void> => {
    const { created, sseClient } = await createStreamedSession({
      baseUrl: testApp.baseUrl,
      ip: clientIp,
      openClients,
    });

    const maxEmojiName = '🎧'.repeat(NAME_MAX_LENGTH);
    const cases: { query: string | undefined; expectedName: string }[] = [
      { query: 'name=%20%20Living%20Room%20%20', expectedName: 'Living Room' },
      { query: `name=${encodeURIComponent(maxEmojiName)}`, expectedName: maxEmojiName },
      { query: undefined, expectedName: 'Listener' },
      { query: 'name=', expectedName: 'Listener' },
      { query: 'name=%20%20%20', expectedName: 'Listener' },
      { query: `name=${'a'.repeat(NAME_MAX_LENGTH + 1)}`, expectedName: 'Listener' },
      { query: `name=${encodeURIComponent('Bad\u0000Name')}`, expectedName: 'Listener' },
      { query: 'name=Alice&name=Bob', expectedName: 'Listener' },
    ];

    for (const testCase of cases) {
      const whepPromise = startWhepPost({
        baseUrl: testApp.baseUrl,
        codePath: created.code,
        ip: nextClientIp(),
        sdp: VALID_SDP,
        query: testCase.query,
      });

      const offer = await readOfferFrame(assert, sseClient);
      assert.equal(offer.viewerName, testCase.expectedName);

      const answerRes = await answerOfferViaHttp({
        baseUrl: testApp.baseUrl,
        sessionId: created.sessionId,
        senderToken: created.senderToken,
        viewerId: offer.viewerId,
        ip: clientIp,
        body: { sdp: VALID_SDP },
      });
      assert.equal(answerRes.status, 204);

      const whepRes = requireFetchResponse(await whepPromise, `WHEP name ${testCase.query ?? 'missing'}`);
      assert.equal(whepRes.status, 201);
    }
  });

  test('POST /api/sessions/:code/whep rejects invalid SDPs with 400 and >64 KB bodies with 413', async ({
    assert,
  }): Promise<void> => {
    const { created, sseClient } = await createStreamedSession({
      baseUrl: testApp.baseUrl,
      ip: clientIp,
      openClients,
    });

    const invalidCases: { headers: Record<string, string>; body: string | undefined }[] = [
      { headers: { 'content-type': 'application/sdp' }, body: undefined },
      { headers: { 'content-type': 'application/sdp' }, body: '' },
      { headers: { 'content-type': 'application/sdp' }, body: 'not-an-sdp' },
      { headers: { 'content-type': 'application/sdp' }, body: `v=0\r\n${'a'.repeat(SDP_MAX_BYTES)}` },
      { headers: { 'content-type': 'application/sdp' }, body: JSON.stringify({ sdp: VALID_SDP }) },
      { headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sdp: VALID_SDP }) },
      { headers: { 'content-type': 'application/json' }, body: JSON.stringify({}) },
    ];

    for (const invalidCase of invalidCases) {
      const res = await sendRequest(`${testApp.baseUrl}/api/sessions/${created.code}/whep`, {
        method: 'POST',
        ip: nextClientIp(),
        headers: invalidCase.headers,
        body: invalidCase.body,
      });
      await assertErrorBody(assert, res, { status: 400, code: ErrorCodeEnum.INVALID_SDP });
      assert.equal(hub.offers.size, 0);
    }

    const oversizedRes = await sendRequest(`${testApp.baseUrl}/api/sessions/${created.code}/whep`, {
      method: 'POST',
      ip: nextClientIp(),
      headers: { 'content-type': 'application/sdp' },
      body: `v=0\r\n${'b'.repeat(65 * 1024)}`,
    });
    await assertErrorBody(assert, oversizedRes, { status: 413, code: ErrorCodeEnum.PAYLOAD_TOO_LARGE });
    assert.equal(hub.offers.size, 0);

    await assertNoPriorSseEvents({ assert, hub, sessionId: created.sessionId, sseClient });
  });

  test('POST /api/sessions/:code/whep returns 404 for bad codes and unstreamed sessions', async ({
    assert,
  }): Promise<void> => {
    const { created: expiredSession } = await createSessionViaHttp({
      baseUrl: testApp.baseUrl,
      ip: clientIp,
    });
    clock.advanceBy(GRACE_MS);

    const badCodes = [unusedSessionCode(hub), 'ABC', 'OIL012', expiredSession.code];
    const bodies = [VALID_SDP, 'not-an-sdp', ''];
    for (const badCode of badCodes) {
      for (const body of bodies) {
        const res = await sendRequest(`${testApp.baseUrl}/api/sessions/${badCode}/whep`, {
          method: 'POST',
          ip: nextClientIp(),
          headers: { 'content-type': 'application/sdp' },
          body,
        });
        await assertErrorBody(assert, res, { status: 404, code: ErrorCodeEnum.SESSION_NOT_FOUND });
        assert.equal(hub.offers.size, 0);
      }
    }

    // Live session whose sender never opened the SSE stream rejects immediately without queuing an offer.
    const { created: unattached } = await createSessionViaHttp({
      baseUrl: testApp.baseUrl,
      ip: clientIp,
    });
    const unattachedRes = await sendRequest(`${testApp.baseUrl}/api/sessions/${unattached.code}/whep`, {
      method: 'POST',
      ip: nextClientIp(),
      headers: { 'content-type': 'application/sdp' },
      body: VALID_SDP,
    });
    await assertErrorBody(assert, unattachedRes, { status: 404, code: ErrorCodeEnum.SESSION_NOT_FOUND });
    assert.equal(hub.offers.size, 0);

    // Live session whose sender disconnected (still inside grace) also rejects immediately.
    let resolveStreamClosed: (() => void) | null = null;
    const streamClosed = new Promise<void>((resolve): void => {
      resolveStreamClosed = resolve;
    });
    const originalOpenStream = hub.openStream.bind(hub);
    hub.openStream = (sessionId: string): ReturnType<SignalingHub['openStream']> => {
      const opened = originalOpenStream(sessionId);
      if (opened !== null) {
        opened.once('close', (): void => {
          resolveStreamClosed?.();
        });
      }
      return opened;
    };

    const { created: detached, sseClient } = await createStreamedSession({
      baseUrl: testApp.baseUrl,
      ip: clientIp,
      openClients,
    });
    await sseClient.close();
    await withSafetyTimeout('Waiting for hub stream close barrier', streamClosed);
    assert.isNotNull(hub.sessions.byId(detached.sessionId));

    const detachedRes = await sendRequest(`${testApp.baseUrl}/api/sessions/${detached.code}/whep`, {
      method: 'POST',
      ip: nextClientIp(),
      headers: { 'content-type': 'application/sdp' },
      body: VALID_SDP,
    });
    await assertErrorBody(assert, detachedRes, { status: 404, code: ErrorCodeEnum.SESSION_NOT_FOUND });
    assert.equal(hub.offers.size, 0);
  });

  test('POST /api/sessions/:code/whep times out with 504 SENDER_TIMEOUT and VIEWER_LEFT', async ({
    assert,
  }): Promise<void> => {
    const { created, sseClient } = await createStreamedSession({
      baseUrl: testApp.baseUrl,
      ip: clientIp,
      openClients,
    });

    const whepPromise = startWhepPost({
      baseUrl: testApp.baseUrl,
      codePath: created.code,
      ip: nextClientIp(),
      sdp: VALID_SDP,
    });

    const offer = await readOfferFrame(assert, sseClient);
    assert.equal(hub.offers.size, 1);

    clock.advanceBy(OFFER_TIMEOUT_MS - 1);
    assert.equal(hub.offers.size, 1);

    clock.advanceBy(1);
    const whepRes = requireFetchResponse(await whepPromise, 'timed out WHEP offer');
    await assertErrorBody(assert, whepRes, { status: 504, code: ErrorCodeEnum.SENDER_TIMEOUT });

    const leftEvent = await readViewerLeftFrame(assert, sseClient);
    assert.equal(leftEvent.viewerId, offer.viewerId);
    assert.equal(hub.offers.size, 0);
    await assertNoPriorSseEvents({ assert, hub, sessionId: created.sessionId, sseClient });
  });

  test('POST /api/sessions/:code/whep maps sender errors without emitting VIEWER_LEFT', async ({
    assert,
  }): Promise<void> => {
    const { created, sseClient } = await createStreamedSession({
      baseUrl: testApp.baseUrl,
      ip: clientIp,
      openClients,
    });

    const cases: { senderError: ErrorCodeEnum; expectedStatus: number; expectedCode: ErrorCodeEnum }[] = [
      { senderError: ErrorCodeEnum.SESSION_FULL, expectedStatus: 409, expectedCode: ErrorCodeEnum.SESSION_FULL },
      { senderError: ErrorCodeEnum.INVALID_SDP, expectedStatus: 400, expectedCode: ErrorCodeEnum.INVALID_SDP },
      {
        senderError: ErrorCodeEnum.SESSION_NOT_FOUND,
        expectedStatus: 404,
        expectedCode: ErrorCodeEnum.SESSION_NOT_FOUND,
      },
      { senderError: ErrorCodeEnum.INTERNAL_ERROR, expectedStatus: 500, expectedCode: ErrorCodeEnum.INTERNAL_ERROR },
      { senderError: ErrorCodeEnum.UNAUTHORIZED, expectedStatus: 500, expectedCode: ErrorCodeEnum.INTERNAL_ERROR },
      { senderError: ErrorCodeEnum.RATE_LIMITED, expectedStatus: 500, expectedCode: ErrorCodeEnum.INTERNAL_ERROR },
      { senderError: ErrorCodeEnum.NOT_FOUND, expectedStatus: 500, expectedCode: ErrorCodeEnum.INTERNAL_ERROR },
      { senderError: ErrorCodeEnum.BAD_REQUEST, expectedStatus: 500, expectedCode: ErrorCodeEnum.INTERNAL_ERROR },
      { senderError: ErrorCodeEnum.PAYLOAD_TOO_LARGE, expectedStatus: 500, expectedCode: ErrorCodeEnum.INTERNAL_ERROR },
    ];

    for (const testCase of cases) {
      const whepPromise = startWhepPost({
        baseUrl: testApp.baseUrl,
        codePath: created.code,
        ip: nextClientIp(),
        sdp: VALID_SDP,
      });

      const offer = await readOfferFrame(assert, sseClient);
      const answerRes = await answerOfferViaHttp({
        baseUrl: testApp.baseUrl,
        sessionId: created.sessionId,
        senderToken: created.senderToken,
        viewerId: offer.viewerId,
        ip: clientIp,
        body: { error: testCase.senderError },
      });
      assert.equal(answerRes.status, 204);

      const whepRes = requireFetchResponse(await whepPromise, `sender answer ${testCase.senderError}`);
      await assertErrorBody(assert, whepRes, { status: testCase.expectedStatus, code: testCase.expectedCode });
      assert.equal(hub.offers.size, 0);
    }

    await assertNoPriorSseEvents({ assert, hub, sessionId: created.sessionId, sseClient });
  });

  test('POST /api/sessions/:code/whep returns 404 when the session is removed while waiting', async ({
    assert,
  }): Promise<void> => {
    const { created, sseClient } = await createStreamedSession({
      baseUrl: testApp.baseUrl,
      ip: clientIp,
      openClients,
    });

    const whepPromise = startWhepPost({
      baseUrl: testApp.baseUrl,
      codePath: created.code,
      ip: nextClientIp(),
      sdp: VALID_SDP,
    });
    await readOfferFrame(assert, sseClient);

    const deleteRes = await sendRequest(`${testApp.baseUrl}/api/sessions/${created.sessionId}`, {
      method: 'DELETE',
      ip: clientIp,
      headers: { authorization: `Bearer ${created.senderToken}` },
    });
    assert.equal(deleteRes.status, 204);
    await sseClient.readUntilEnd();

    const whepRes = requireFetchResponse(await whepPromise, 'session removed while waiting');
    await assertErrorBody(assert, whepRes, { status: 404, code: ErrorCodeEnum.SESSION_NOT_FOUND });
    assert.equal(hub.offers.size, 0);
  });

  test('POST /api/sessions/:code/whep emits VIEWER_LEFT and drops offer on disconnect', async ({
    assert,
  }): Promise<void> => {
    const { created, sseClient } = await createStreamedSession({
      baseUrl: testApp.baseUrl,
      ip: clientIp,
      openClients,
    });

    const controller = new AbortController();
    const whepPromise = startWhepPost({
      baseUrl: testApp.baseUrl,
      codePath: created.code,
      ip: nextClientIp(),
      sdp: VALID_SDP,
      signal: controller.signal,
    });

    const offer = await readOfferFrame(assert, sseClient);
    assert.equal(hub.offers.size, 1);

    controller.abort();
    const settled = await whepPromise;
    assert.isFalse(settled.ok);

    const leftEvent = await readViewerLeftFrame(assert, sseClient);
    assert.equal(leftEvent.viewerId, offer.viewerId);
    assert.equal(hub.offers.size, 0);

    const lateAnswer = await answerOfferViaHttp({
      baseUrl: testApp.baseUrl,
      sessionId: created.sessionId,
      senderToken: created.senderToken,
      viewerId: offer.viewerId,
      ip: clientIp,
      body: { sdp: VALID_SDP },
    });
    await assertErrorBody(assert, lateAnswer, { status: 404, code: ErrorCodeEnum.NOT_FOUND });

    // Advance past the offer timeout before checking the stream so any uncancelled timer would surface.
    clock.advanceBy(OFFER_TIMEOUT_MS + 1);
    await assertNoPriorSseEvents({ assert, hub, sessionId: created.sessionId, sseClient });
  });

  test('POST /api/sessions/:code/whep delivers concurrent answers to each waiting receiver', async ({
    assert,
  }): Promise<void> => {
    const { created, sseClient } = await createStreamedSession({
      baseUrl: testApp.baseUrl,
      ip: clientIp,
      openClients,
    });

    const sdpAlice = 'v=0\r\no=- 11 2 IN IP4 127.0.0.1\r\ns=Alice Offer\r\nt=0 0\r\n';
    const sdpBob = 'v=0\r\no=- 22 2 IN IP4 127.0.0.1\r\ns=Bob Offer\r\nt=0 0\r\n';
    const answerAlice = 'v=0\r\no=- 11 3 IN IP4 127.0.0.1\r\ns=Alice Answer\r\nt=0 0\r\n';
    const answerBob = 'v=0\r\no=- 22 3 IN IP4 127.0.0.1\r\ns=Bob Answer\r\nt=0 0\r\n';

    const alicePromise = startWhepPost({
      baseUrl: testApp.baseUrl,
      codePath: created.code,
      ip: nextClientIp(),
      sdp: sdpAlice,
      query: 'name=Alice',
    });
    const bobPromise = startWhepPost({
      baseUrl: testApp.baseUrl,
      codePath: created.code,
      ip: nextClientIp(),
      sdp: sdpBob,
      query: 'name=Bob',
    });

    const firstOffer = await readOfferFrame(assert, sseClient);
    const secondOffer = await readOfferFrame(assert, sseClient);
    assert.notEqual(firstOffer.viewerId, secondOffer.viewerId);
    assert.equal(hub.offers.size, 2);

    const offersByName = new Map<string, OfferEventType>([
      [firstOffer.viewerName, firstOffer],
      [secondOffer.viewerName, secondOffer],
    ]);
    const aliceOffer = offersByName.get('Alice');
    const bobOffer = offersByName.get('Bob');
    if (aliceOffer === undefined || bobOffer === undefined) {
      assert.fail('Expected OFFER events for both Alice and Bob');
      return;
    }
    assert.equal(aliceOffer.sdp, sdpAlice);
    assert.equal(bobOffer.sdp, sdpBob);

    // Answer out of order to confirm each receiver receives its own SDP and Location.
    const bobAnswerRes = await answerOfferViaHttp({
      baseUrl: testApp.baseUrl,
      sessionId: created.sessionId,
      senderToken: created.senderToken,
      viewerId: bobOffer.viewerId,
      ip: clientIp,
      body: { sdp: answerBob },
    });
    assert.equal(bobAnswerRes.status, 204);

    const aliceAnswerRes = await answerOfferViaHttp({
      baseUrl: testApp.baseUrl,
      sessionId: created.sessionId,
      senderToken: created.senderToken,
      viewerId: aliceOffer.viewerId,
      ip: clientIp,
      body: { sdp: answerAlice },
    });
    assert.equal(aliceAnswerRes.status, 204);

    const bobRes = requireFetchResponse(await bobPromise, 'Bob concurrent WHEP');
    const aliceRes = requireFetchResponse(await alicePromise, 'Alice concurrent WHEP');
    assert.equal(bobRes.status, 201);
    assert.equal(bobRes.headers.get('location'), `/api/sessions/${created.code}/whep/${bobOffer.viewerId}`);
    assert.equal(await bobRes.text(), answerBob);

    assert.equal(aliceRes.status, 201);
    assert.equal(aliceRes.headers.get('location'), `/api/sessions/${created.code}/whep/${aliceOffer.viewerId}`);
    assert.equal(await aliceRes.text(), answerAlice);
    assert.equal(hub.offers.size, 0);
  });

  test('DELETE /api/sessions/:code/whep/:viewerId returns 204 and notifies only live UUIDs', async ({
    assert,
  }): Promise<void> => {
    const { created, sseClient } = await createStreamedSession({
      baseUrl: testApp.baseUrl,
      ip: clientIp,
      openClients,
    });

    const viewerId = randomUUID();
    const mixedCode = encodeURIComponent(formatMixedCode(created.code));
    const deleteOk = await sendRequest(`${testApp.baseUrl}/api/sessions/${mixedCode}/whep/${viewerId}`, {
      method: 'DELETE',
      ip: nextClientIp(),
    });
    assert.equal(deleteOk.status, 204);
    assert.equal(await deleteOk.text(), '');

    const leftEvent = await readViewerLeftFrame(assert, sseClient);
    assert.equal(leftEvent.viewerId, viewerId);

    const repeatDelete = await sendRequest(`${testApp.baseUrl}/api/sessions/${created.code}/whep/${viewerId}`, {
      method: 'DELETE',
      ip: nextClientIp(),
    });
    assert.equal(repeatDelete.status, 204);
    assert.equal(await repeatDelete.text(), '');
    // Consume any repeat VIEWER_LEFT emitted for the second call before testing non-notifying deletes.
    const markerBeforeNoOps = `marker-${randomUUID()}`;
    assert.isTrue(
      hub.send(created.sessionId, { event: SseEventEnum.VIEWER_LEFT, data: { viewerId: markerBeforeNoOps } }),
    );
    for (;;) {
      const frame = await readViewerLeftFrame(assert, sseClient);
      if (frame.viewerId === markerBeforeNoOps) {
        break;
      }
      assert.equal(frame.viewerId, viewerId);
    }

    const { created: unattached } = await createSessionViaHttp({
      baseUrl: testApp.baseUrl,
      ip: clientIp,
    });
    const unattachedDelete = await sendRequest(
      `${testApp.baseUrl}/api/sessions/${unattached.code}/whep/${randomUUID()}`,
      { method: 'DELETE', ip: nextClientIp() },
    );
    assert.equal(unattachedDelete.status, 204);
    assert.equal(await unattachedDelete.text(), '');

    const { created: expired } = await createSessionViaHttp({
      baseUrl: testApp.baseUrl,
      ip: clientIp,
    });
    clock.advanceBy(GRACE_MS);

    const nonNotifyingTargets = [
      `${created.code}/whep/not-a-uuid`,
      `${created.code}/whep/viewer-1`,
      `${unusedSessionCode(hub)}/whep/${randomUUID()}`,
      `ABC/whep/${randomUUID()}`,
      `${expired.code}/whep/${randomUUID()}`,
    ];
    for (const target of nonNotifyingTargets) {
      const res = await sendRequest(`${testApp.baseUrl}/api/sessions/${target}`, {
        method: 'DELETE',
        ip: nextClientIp(),
      });
      assert.equal(res.status, 204);
      assert.equal(await res.text(), '');
    }

    await assertNoPriorSseEvents({ assert, hub, sessionId: created.sessionId, sseClient });
  });

  test('rate limits failed code lookups per network and IPv6 /64 across summary and WHEP', async ({
    assert,
  }): Promise<void> => {
    const creatorIp = nextClientIp();
    const { created: liveSession, sseClient } = await createStreamedSession({
      baseUrl: testApp.baseUrl,
      ip: creatorIp,
      openClients,
    });
    const { created: expiredSession } = await createSessionViaHttp({
      baseUrl: testApp.baseUrl,
      ip: creatorIp,
    });
    clock.advanceBy(GRACE_MS);
    const { created: noStreamSession } = await createSessionViaHttp({
      baseUrl: testApp.baseUrl,
      ip: creatorIp,
    });

    const badCode = unusedSessionCode(hub);

    // Exhaust failed lookups across both GET /:code and POST /:code/whep on ip1.
    const ip1 = nextClientIp();
    for (let index = 0; index < MAX_FAILED_LOOKUPS; index += 1) {
      const res =
        index % 2 === 0
          ? await sendRequest(`${testApp.baseUrl}/api/sessions/${index === 0 ? badCode : expiredSession.code}`, {
              method: 'GET',
              ip: ip1,
            })
          : await sendRequest(`${testApp.baseUrl}/api/sessions/OIL012/whep`, {
              method: 'POST',
              ip: ip1,
              headers: { 'content-type': 'application/sdp' },
              body: 'not-an-sdp',
            });
      await assertErrorBody(assert, res, { status: 404, code: ErrorCodeEnum.SESSION_NOT_FOUND });
    }

    // Once exhausted, even a valid code returns 429 RATE_LIMITED with a positive integer Retry-After.
    const limitedSummary = await sendRequest(`${testApp.baseUrl}/api/sessions/${liveSession.code}`, {
      method: 'GET',
      ip: ip1,
    });
    assertRetryAfterHeader(assert, limitedSummary);
    await assertErrorBody(assert, limitedSummary, { status: 429, code: ErrorCodeEnum.RATE_LIMITED });

    const limitedWhep = await sendRequest(`${testApp.baseUrl}/api/sessions/${liveSession.code}/whep`, {
      method: 'POST',
      ip: ip1,
      headers: { 'content-type': 'application/sdp' },
      body: VALID_SDP,
    });
    assertRetryAfterHeader(assert, limitedWhep);
    await assertErrorBody(assert, limitedWhep, { status: 429, code: ErrorCodeEnum.RATE_LIMITED });
    assert.equal(hub.offers.size, 0);
    await assertNoPriorSseEvents({ assert, hub, sessionId: liveSession.sessionId, sseClient });

    const limitedBadCode = await sendRequest(`${testApp.baseUrl}/api/sessions/${badCode}`, {
      method: 'GET',
      ip: ip1,
    });
    assertRetryAfterHeader(assert, limitedBadCode);
    await assertErrorBody(assert, limitedBadCode, { status: 429, code: ErrorCodeEnum.RATE_LIMITED });

    // Nearby and viewer-leave endpoints remain available while lookups are limited.
    const nearbyWhileLimited = await sendRequest(`${testApp.baseUrl}/api/sessions/nearby`, {
      method: 'GET',
      ip: ip1,
    });
    assert.equal(nearbyWhileLimited.status, 200);

    const leaveWhileLimited = await sendRequest(
      `${testApp.baseUrl}/api/sessions/${liveSession.code}/whep/${randomUUID()}`,
      { method: 'DELETE', ip: ip1 },
    );
    assert.equal(leaveWhileLimited.status, 204);
    await readViewerLeftFrame(assert, sseClient);

    // Another IPv4 network is unaffected and can also hit the limit solely via WHEP failed lookups.
    const ip2 = nextClientIp();
    const otherOk = await sendRequest(`${testApp.baseUrl}/api/sessions/${liveSession.code}`, {
      method: 'GET',
      ip: ip2,
    });
    assert.equal(otherOk.status, 200);

    for (let index = 0; index < MAX_FAILED_LOOKUPS; index += 1) {
      const res = await sendRequest(`${testApp.baseUrl}/api/sessions/${badCode}/whep`, {
        method: 'POST',
        ip: ip2,
        headers: { 'content-type': 'application/sdp' },
        body: VALID_SDP,
      });
      await assertErrorBody(assert, res, { status: 404, code: ErrorCodeEnum.SESSION_NOT_FOUND });
    }
    const ip2Limited = await sendRequest(`${testApp.baseUrl}/api/sessions/${liveSession.code}`, {
      method: 'GET',
      ip: ip2,
    });
    assertRetryAfterHeader(assert, ip2Limited);
    await assertErrorBody(assert, ip2Limited, { status: 429, code: ErrorCodeEnum.RATE_LIMITED });

    // Valid lookups and unstreamed-session 404s never exhaust the limit.
    const ip3 = nextClientIp();
    for (let index = 0; index < MAX_FAILED_LOOKUPS + 2; index += 1) {
      const noStreamRes = await sendRequest(`${testApp.baseUrl}/api/sessions/${noStreamSession.code}/whep`, {
        method: 'POST',
        ip: ip3,
        headers: { 'content-type': 'application/sdp' },
        body: VALID_SDP,
      });
      await assertErrorBody(assert, noStreamRes, { status: 404, code: ErrorCodeEnum.SESSION_NOT_FOUND });

      const summaryOk = await sendRequest(`${testApp.baseUrl}/api/sessions/${liveSession.code}`, {
        method: 'GET',
        ip: ip3,
      });
      assert.equal(summaryOk.status, 200);
    }

    // Valid lookups and unstreamed-session 404s neither add to nor reset an existing count.
    const ip4 = nextClientIp();
    const firstBatch = Math.floor(MAX_FAILED_LOOKUPS / 2);
    const secondBatch = MAX_FAILED_LOOKUPS - firstBatch;

    for (let index = 0; index < firstBatch; index += 1) {
      const res = await sendRequest(`${testApp.baseUrl}/api/sessions/${badCode}`, { method: 'GET', ip: ip4 });
      await assertErrorBody(assert, res, { status: 404, code: ErrorCodeEnum.SESSION_NOT_FOUND });
    }

    const midSummary = await sendRequest(`${testApp.baseUrl}/api/sessions/${liveSession.code}`, {
      method: 'GET',
      ip: ip4,
    });
    assert.equal(midSummary.status, 200);

    const midWhepPromise = startWhepPost({
      baseUrl: testApp.baseUrl,
      codePath: liveSession.code,
      ip: ip4,
      sdp: VALID_SDP,
    });
    const midOffer = await readOfferFrame(assert, sseClient);
    const midAnswer = await answerOfferViaHttp({
      baseUrl: testApp.baseUrl,
      sessionId: liveSession.sessionId,
      senderToken: liveSession.senderToken,
      viewerId: midOffer.viewerId,
      ip: creatorIp,
      body: { sdp: VALID_SDP },
    });
    assert.equal(midAnswer.status, 204);
    const midWhepRes = requireFetchResponse(await midWhepPromise, 'mid-count valid WHEP');
    assert.equal(midWhepRes.status, 201);

    const midNoStream = await sendRequest(`${testApp.baseUrl}/api/sessions/${noStreamSession.code}/whep`, {
      method: 'POST',
      ip: ip4,
      headers: { 'content-type': 'application/sdp' },
      body: VALID_SDP,
    });
    await assertErrorBody(assert, midNoStream, { status: 404, code: ErrorCodeEnum.SESSION_NOT_FOUND });

    for (let index = 0; index < secondBatch; index += 1) {
      const res = await sendRequest(`${testApp.baseUrl}/api/sessions/${badCode}/whep`, {
        method: 'POST',
        ip: ip4,
        headers: { 'content-type': 'application/sdp' },
        body: VALID_SDP,
      });
      await assertErrorBody(assert, res, { status: 404, code: ErrorCodeEnum.SESSION_NOT_FOUND });
    }

    const ip4Limited = await sendRequest(`${testApp.baseUrl}/api/sessions/${liveSession.code}`, {
      method: 'GET',
      ip: ip4,
    });
    assertRetryAfterHeader(assert, ip4Limited);
    await assertErrorBody(assert, ip4Limited, { status: 429, code: ErrorCodeEnum.RATE_LIMITED });

    // Two IPv6 addresses in one /64 share the failed-lookup count; another /64 stays unaffected.
    const ipv6SubnetA1 = '2001:db8:cafe:2001::1';
    const ipv6SubnetA2 = '2001:db8:cafe:2001::2';
    const ipv6SubnetA3 = '2001:db8:cafe:2001::3';
    const ipv6SubnetB = '2001:db8:cafe:2002::1';

    for (let index = 0; index < firstBatch; index += 1) {
      const res = await sendRequest(`${testApp.baseUrl}/api/sessions/${badCode}`, {
        method: 'GET',
        ip: ipv6SubnetA1,
      });
      await assertErrorBody(assert, res, { status: 404, code: ErrorCodeEnum.SESSION_NOT_FOUND });
    }
    for (let index = 0; index < secondBatch; index += 1) {
      const res = await sendRequest(`${testApp.baseUrl}/api/sessions/${badCode}/whep`, {
        method: 'POST',
        ip: ipv6SubnetA2,
        headers: { 'content-type': 'application/sdp' },
        body: VALID_SDP,
      });
      await assertErrorBody(assert, res, { status: 404, code: ErrorCodeEnum.SESSION_NOT_FOUND });
    }

    const ipv6SummaryLimited = await sendRequest(`${testApp.baseUrl}/api/sessions/${liveSession.code}`, {
      method: 'GET',
      ip: ipv6SubnetA3,
    });
    assertRetryAfterHeader(assert, ipv6SummaryLimited);
    await assertErrorBody(assert, ipv6SummaryLimited, { status: 429, code: ErrorCodeEnum.RATE_LIMITED });

    const ipv6WhepLimited = await sendRequest(`${testApp.baseUrl}/api/sessions/${liveSession.code}/whep`, {
      method: 'POST',
      ip: ipv6SubnetA3,
      headers: { 'content-type': 'application/sdp' },
      body: VALID_SDP,
    });
    assertRetryAfterHeader(assert, ipv6WhepLimited);
    await assertErrorBody(assert, ipv6WhepLimited, { status: 429, code: ErrorCodeEnum.RATE_LIMITED });

    const ipv6OtherSubnet = await sendRequest(`${testApp.baseUrl}/api/sessions/${liveSession.code}`, {
      method: 'GET',
      ip: ipv6SubnetB,
    });
    assert.equal(ipv6OtherSubnet.status, 200);
  });

  test('POST /api/sessions/:code/whep returns 404 SESSION_NOT_FOUND when hub closes while waiting', async ({
    assert,
  }): Promise<void> => {
    const { created, sseClient } = await createStreamedSession({
      baseUrl: testApp.baseUrl,
      ip: clientIp,
      openClients,
    });

    const whepPromise = startWhepPost({
      baseUrl: testApp.baseUrl,
      codePath: created.code,
      ip: nextClientIp(),
      sdp: VALID_SDP,
    });

    await readOfferFrame(assert, sseClient);
    assert.equal(hub.offers.size, 1);

    hub.close();

    const whepRes = requireFetchResponse(await whepPromise, 'hub closed while waiting');
    await assertErrorBody(assert, whepRes, { status: 404, code: ErrorCodeEnum.SESSION_NOT_FOUND });
    assert.equal(hub.offers.size, 0);
    await sseClient.readUntilEnd();
  });

  test('rate limits pipelined failed code lookups in a single burst', async ({ assert }): Promise<void> => {
    const { created } = await createStreamedSession({
      baseUrl: testApp.baseUrl,
      ip: clientIp,
      openClients,
    });

    const badCode = unusedSessionCode(hub);
    const burstIp = nextClientIp();
    const totalRequests = 3 * MAX_FAILED_LOOKUPS;
    const statuses = await sendPipelinedGets({
      baseUrl: testApp.baseUrl,
      path: `/api/sessions/${badCode}`,
      ip: burstIp,
      count: totalRequests,
    });
    assert.lengthOf(statuses, totalRequests);

    const notFoundCount = statuses.filter((status): boolean => status === 404).length;
    const limitedCount = statuses.filter((status): boolean => status === 429).length;
    assert.equal(notFoundCount, MAX_FAILED_LOOKUPS);
    assert.equal(limitedCount, totalRequests - MAX_FAILED_LOOKUPS);

    const afterBurst = await sendRequest(`${testApp.baseUrl}/api/sessions/${created.code}`, {
      method: 'GET',
      ip: burstIp,
    });
    assertRetryAfterHeader(assert, afterBurst);
    await assertErrorBody(assert, afterBurst, { status: 429, code: ErrorCodeEnum.RATE_LIMITED });
  });

  test('pipelined valid code lookups do not consume failed-lookup budget', async ({ assert }): Promise<void> => {
    const { created } = await createStreamedSession({
      baseUrl: testApp.baseUrl,
      ip: clientIp,
      openClients,
    });

    const burstIp = nextClientIp();
    const statuses = await sendPipelinedGets({
      baseUrl: testApp.baseUrl,
      path: `/api/sessions/${created.code}`,
      ip: burstIp,
      count: MAX_FAILED_LOOKUPS,
    });
    assert.lengthOf(statuses, MAX_FAILED_LOOKUPS);
    for (const status of statuses) {
      assert.equal(status, 200);
    }

    const badCode = unusedSessionCode(hub);
    for (let index = 0; index < MAX_FAILED_LOOKUPS; index += 1) {
      const res = await sendRequest(`${testApp.baseUrl}/api/sessions/${badCode}`, {
        method: 'GET',
        ip: burstIp,
      });
      await assertErrorBody(assert, res, { status: 404, code: ErrorCodeEnum.SESSION_NOT_FOUND });
    }

    const overLimit = await sendRequest(`${testApp.baseUrl}/api/sessions/${badCode}`, {
      method: 'GET',
      ip: burstIp,
    });
    assertRetryAfterHeader(assert, overLimit);
    await assertErrorBody(assert, overLimit, { status: 429, code: ErrorCodeEnum.RATE_LIMITED });
  });

  test('POST /api/sessions/:code/whep creates no offer when receiver disconnects before controller starts', async ({
    assert,
  }): Promise<void> => {
    const { created, sseClient } = await createStreamedSession({
      baseUrl: testApp.baseUrl,
      ip: clientIp,
      openClients,
    });

    let resolveEntered: (() => void) | null = null;
    const factoryEntered = new Promise<void>((resolve): void => {
      resolveEntered = resolve;
    });

    // Initialised to a no-op, not null: the executor below runs synchronously and overwrites it, but the
    // main flow can't see that assignment (it happens in a closure), so a nullable type would narrow to
    // null here and make the later resolveGate() calls uncallable.
    let resolveGate: () => void = (): void => undefined;
    const gate = new Promise<void>((resolve): void => {
      resolveGate = resolve;
    });

    testApp.swapHub(async (): Promise<SignalingHub> => {
      resolveEntered?.();
      await withSafetyTimeout('Waiting for receiver disconnect gate', gate);
      return hub;
    });

    const url = new URL(testApp.baseUrl);
    const port = Number.parseInt(url.port, 10);
    const receiverIp = nextClientIp();
    const socket = createConnection({ host: url.hostname, port });
    socket.on('error', (): void => undefined);

    try {
      await withSafetyTimeout(
        'Waiting for raw WHEP socket to connect',
        new Promise<void>((resolve, reject): void => {
          const onError = (error: Error): void => {
            socket.off('connect', onConnect);
            reject(error);
          };
          const onConnect = (): void => {
            socket.off('error', onError);
            resolve();
          };
          socket.once('error', onError);
          socket.once('connect', onConnect);
        }),
      );

      const clientLocalPort = socket.localPort;
      if (typeof clientLocalPort !== 'number') {
        throw new Error('Expected connected socket to have a numeric localPort');
      }

      const rawRequest = [
        `POST /api/sessions/${created.code}/whep HTTP/1.1`,
        `Host: ${url.host}`,
        `X-Forwarded-For: ${receiverIp}`,
        'Content-Type: application/sdp',
        `Content-Length: ${Buffer.byteLength(VALID_SDP, 'utf8')}`,
        'Connection: close',
        '',
        VALID_SDP,
      ].join('\r\n');
      socket.write(rawRequest);

      await withSafetyTimeout('Waiting for hub factory to be entered', factoryEntered);

      socket.destroy();
      await testApp.waitForSocketClose(clientLocalPort);

      resolveGate();
      testApp.swapHub(hub);

      // An HTTP round-trip only finishes after current microtasks and event-loop check turns drain, so the
      // resumed controller has already executed before the marker is pushed to the sender stream.
      const healthRes = await sendRequest(`${testApp.baseUrl}/api/health`, {
        method: 'GET',
        ip: nextClientIp(),
      });
      assert.equal(healthRes.status, 200);

      await assertNoPriorSseEvents({ assert, hub, sessionId: created.sessionId, sseClient });
      assert.equal(hub.offers.size, 0);
    } finally {
      resolveGate();
      if (!socket.destroyed) {
        socket.destroy();
      }
    }
  });

  test('POST /api/sessions/:code/whep returns 429 RATE_LIMITED at once above limit without notifying sender or affecting waiting listeners', async ({
    assert,
  }): Promise<void> => {
    const maxWaitingListenersPerSession = 2;
    hub.close();
    hub = new SignalingHub({
      now: clock.now,
      setTimer: clock.setTimer,
      graceMs: GRACE_MS,
      offerTimeoutMs: OFFER_TIMEOUT_MS,
      pingMs: PING_MS,
      sweepMs: SWEEP_MS,
      maxSessionsPerNetwork: DEFAULT_MAX_SESSIONS_PER_NETWORK,
      maxWaitingListenersPerSession,
    });
    testApp.swapHub(hub);

    const { created, sseClient } = await createStreamedSession({
      baseUrl: testApp.baseUrl,
      ip: clientIp,
      openClients,
    });

    const whepPromise1 = startWhepPost({
      baseUrl: testApp.baseUrl,
      codePath: created.code,
      ip: nextClientIp(),
      sdp: VALID_SDP,
    });
    const offer1 = await readOfferFrame(assert, sseClient);

    const whepPromise2 = startWhepPost({
      baseUrl: testApp.baseUrl,
      codePath: created.code,
      ip: nextClientIp(),
      sdp: VALID_SDP,
    });
    const offer2 = await readOfferFrame(assert, sseClient);
    assert.equal(hub.offers.size, maxWaitingListenersPerSession);

    const overflowRes = requireFetchResponse(
      await startWhepPost({
        baseUrl: testApp.baseUrl,
        codePath: created.code,
        ip: nextClientIp(),
        sdp: VALID_SDP,
      }),
      'over-limit WHEP',
    );
    await assertErrorBody(assert, overflowRes, { status: 429, code: ErrorCodeEnum.RATE_LIMITED });
    assert.equal(hub.offers.size, maxWaitingListenersPerSession);
    await assertNoPriorSseEvents({ assert, hub, sessionId: created.sessionId, sseClient });

    // With no place free, a bad SDP is still 400 INVALID_SDP: the SDP check runs before the limit, so the
    // 429 never masks it, and nothing is queued (offers.size is unchanged).
    const badSdpWhileFull = requireFetchResponse(
      await startWhepPost({
        baseUrl: testApp.baseUrl,
        codePath: created.code,
        ip: nextClientIp(),
        sdp: 'not-an-sdp',
      }),
      'bad SDP while over limit',
    );
    await assertErrorBody(assert, badSdpWhileFull, { status: 400, code: ErrorCodeEnum.INVALID_SDP });
    assert.equal(hub.offers.size, maxWaitingListenersPerSession);

    const answer1Sdp = 'v=0\r\no=- 1 2 IN IP4 127.0.0.1\r\ns=Answer 1\r\nt=0 0\r\n';
    const answer1Res = await answerOfferViaHttp({
      baseUrl: testApp.baseUrl,
      sessionId: created.sessionId,
      senderToken: created.senderToken,
      viewerId: offer1.viewerId,
      ip: clientIp,
      body: { sdp: answer1Sdp },
    });
    assert.equal(answer1Res.status, 204);
    const whepRes1 = requireFetchResponse(await whepPromise1, 'first waiting listener');
    assert.equal(whepRes1.status, 201);
    assert.equal(await whepRes1.text(), answer1Sdp);

    // The freed place accepts the next listener while offer2 is still waiting.
    const whepPromise3 = startWhepPost({
      baseUrl: testApp.baseUrl,
      codePath: created.code,
      ip: nextClientIp(),
      sdp: VALID_SDP,
    });
    const offer3 = await readOfferFrame(assert, sseClient);
    assert.equal(hub.offers.size, maxWaitingListenersPerSession);

    const answer2Sdp = 'v=0\r\no=- 2 2 IN IP4 127.0.0.1\r\ns=Answer 2\r\nt=0 0\r\n';
    const answer3Sdp = 'v=0\r\no=- 3 2 IN IP4 127.0.0.1\r\ns=Answer 3\r\nt=0 0\r\n';
    const answer2Res = await answerOfferViaHttp({
      baseUrl: testApp.baseUrl,
      sessionId: created.sessionId,
      senderToken: created.senderToken,
      viewerId: offer2.viewerId,
      ip: clientIp,
      body: { sdp: answer2Sdp },
    });
    assert.equal(answer2Res.status, 204);
    const answer3Res = await answerOfferViaHttp({
      baseUrl: testApp.baseUrl,
      sessionId: created.sessionId,
      senderToken: created.senderToken,
      viewerId: offer3.viewerId,
      ip: clientIp,
      body: { sdp: answer3Sdp },
    });
    assert.equal(answer3Res.status, 204);

    const whepRes2 = requireFetchResponse(await whepPromise2, 'second waiting listener');
    assert.equal(whepRes2.status, 201);
    assert.equal(await whepRes2.text(), answer2Sdp);

    const whepRes3 = requireFetchResponse(await whepPromise3, 'listener after freed slot');
    assert.equal(whepRes3.status, 201);
    assert.equal(await whepRes3.text(), answer3Sdp);
    assert.equal(hub.offers.size, 0);
  });

  test('POST /api/sessions/:code/whep waiting-listener rejections do not count toward failed code lookups', async ({
    assert,
  }): Promise<void> => {
    const maxWaitingListenersPerSession = 2;
    hub.close();
    hub = new SignalingHub({
      now: clock.now,
      setTimer: clock.setTimer,
      graceMs: GRACE_MS,
      offerTimeoutMs: OFFER_TIMEOUT_MS,
      pingMs: PING_MS,
      sweepMs: SWEEP_MS,
      maxSessionsPerNetwork: DEFAULT_MAX_SESSIONS_PER_NETWORK,
      maxWaitingListenersPerSession,
    });
    testApp.swapHub(hub);

    const { created, sseClient } = await createStreamedSession({
      baseUrl: testApp.baseUrl,
      ip: clientIp,
      openClients,
    });

    const whepPromise1 = startWhepPost({
      baseUrl: testApp.baseUrl,
      codePath: created.code,
      ip: nextClientIp(),
      sdp: VALID_SDP,
    });
    const offer1 = await readOfferFrame(assert, sseClient);

    const whepPromise2 = startWhepPost({
      baseUrl: testApp.baseUrl,
      codePath: created.code,
      ip: nextClientIp(),
      sdp: VALID_SDP,
    });
    const offer2 = await readOfferFrame(assert, sseClient);

    const badCode = unusedSessionCode(hub);
    const probeIp = nextClientIp();
    for (let index = 0; index < MAX_FAILED_LOOKUPS + 1; index += 1) {
      const overLimitRes = requireFetchResponse(
        await startWhepPost({
          baseUrl: testApp.baseUrl,
          codePath: created.code,
          ip: probeIp,
          sdp: VALID_SDP,
        }),
        `over-limit WHEP ${index}`,
      );
      await assertErrorBody(assert, overLimitRes, { status: 429, code: ErrorCodeEnum.RATE_LIMITED });
    }

    const summaryAfterOverLimit = await sendRequest(`${testApp.baseUrl}/api/sessions/${created.code}`, {
      method: 'GET',
      ip: probeIp,
    });
    assert.equal(summaryAfterOverLimit.status, 200);

    for (let index = 0; index < MAX_FAILED_LOOKUPS; index += 1) {
      const missRes = await sendRequest(`${testApp.baseUrl}/api/sessions/${badCode}`, {
        method: 'GET',
        ip: probeIp,
      });
      await assertErrorBody(assert, missRes, { status: 404, code: ErrorCodeEnum.SESSION_NOT_FOUND });
    }
    const probeExhausted = await sendRequest(`${testApp.baseUrl}/api/sessions/${badCode}`, {
      method: 'GET',
      ip: probeIp,
    });
    assertRetryAfterHeader(assert, probeExhausted);
    await assertErrorBody(assert, probeExhausted, { status: 429, code: ErrorCodeEnum.RATE_LIMITED });

    // Waiting-listener rejections neither add to nor reset an existing failed-lookup count.
    const midIp = nextClientIp();
    const firstBatch = Math.floor(MAX_FAILED_LOOKUPS / 2);
    const secondBatch = MAX_FAILED_LOOKUPS - firstBatch;
    for (let index = 0; index < firstBatch; index += 1) {
      const missRes = await sendRequest(`${testApp.baseUrl}/api/sessions/${badCode}`, {
        method: 'GET',
        ip: midIp,
      });
      await assertErrorBody(assert, missRes, { status: 404, code: ErrorCodeEnum.SESSION_NOT_FOUND });
    }
    const midOverLimitRes = requireFetchResponse(
      await startWhepPost({
        baseUrl: testApp.baseUrl,
        codePath: created.code,
        ip: midIp,
        sdp: VALID_SDP,
      }),
      'mid-count over-limit WHEP',
    );
    await assertErrorBody(assert, midOverLimitRes, { status: 429, code: ErrorCodeEnum.RATE_LIMITED });
    for (let index = 0; index < secondBatch; index += 1) {
      const missRes = await sendRequest(`${testApp.baseUrl}/api/sessions/${badCode}`, {
        method: 'GET',
        ip: midIp,
      });
      await assertErrorBody(assert, missRes, { status: 404, code: ErrorCodeEnum.SESSION_NOT_FOUND });
    }
    const midExhausted = await sendRequest(`${testApp.baseUrl}/api/sessions/${badCode}`, {
      method: 'GET',
      ip: midIp,
    });
    assertRetryAfterHeader(assert, midExhausted);
    await assertErrorBody(assert, midExhausted, { status: 429, code: ErrorCodeEnum.RATE_LIMITED });

    const answer1Res = await answerOfferViaHttp({
      baseUrl: testApp.baseUrl,
      sessionId: created.sessionId,
      senderToken: created.senderToken,
      viewerId: offer1.viewerId,
      ip: clientIp,
      body: { sdp: VALID_SDP },
    });
    assert.equal(answer1Res.status, 204);
    const answer2Res = await answerOfferViaHttp({
      baseUrl: testApp.baseUrl,
      sessionId: created.sessionId,
      senderToken: created.senderToken,
      viewerId: offer2.viewerId,
      ip: clientIp,
      body: { sdp: VALID_SDP },
    });
    assert.equal(answer2Res.status, 204);
    const whepRes1 = requireFetchResponse(await whepPromise1, 'waiting listener 1');
    assert.equal(whepRes1.status, 201);
    const whepRes2 = requireFetchResponse(await whepPromise2, 'waiting listener 2');
    assert.equal(whepRes2.status, 201);
  });

  test('POST /api/sessions/:code/whep accepts the next listener after a waiting listener disconnects or times out', async ({
    assert,
  }): Promise<void> => {
    hub.close();
    hub = new SignalingHub({
      now: clock.now,
      setTimer: clock.setTimer,
      graceMs: GRACE_MS,
      offerTimeoutMs: OFFER_TIMEOUT_MS,
      pingMs: PING_MS,
      sweepMs: SWEEP_MS,
      maxSessionsPerNetwork: DEFAULT_MAX_SESSIONS_PER_NETWORK,
      maxWaitingListenersPerSession: 1,
    });
    testApp.swapHub(hub);

    const { created, sseClient } = await createStreamedSession({
      baseUrl: testApp.baseUrl,
      ip: clientIp,
      openClients,
    });

    const controller = new AbortController();
    const disconnectedPromise = startWhepPost({
      baseUrl: testApp.baseUrl,
      codePath: created.code,
      ip: nextClientIp(),
      sdp: VALID_SDP,
      signal: controller.signal,
    });
    const offer1 = await readOfferFrame(assert, sseClient);

    const blockedOnDisconnect = requireFetchResponse(
      await startWhepPost({
        baseUrl: testApp.baseUrl,
        codePath: created.code,
        ip: nextClientIp(),
        sdp: VALID_SDP,
      }),
      'blocked while listener 1 connected',
    );
    await assertErrorBody(assert, blockedOnDisconnect, { status: 429, code: ErrorCodeEnum.RATE_LIMITED });

    controller.abort();
    const disconnectedResult = await disconnectedPromise;
    assert.isFalse(disconnectedResult.ok);
    const leftAfterDisconnect = await readViewerLeftFrame(assert, sseClient);
    assert.equal(leftAfterDisconnect.viewerId, offer1.viewerId);

    const afterDisconnectPromise = startWhepPost({
      baseUrl: testApp.baseUrl,
      codePath: created.code,
      ip: nextClientIp(),
      sdp: VALID_SDP,
    });
    const offer2 = await readOfferFrame(assert, sseClient);
    const answer2Res = await answerOfferViaHttp({
      baseUrl: testApp.baseUrl,
      sessionId: created.sessionId,
      senderToken: created.senderToken,
      viewerId: offer2.viewerId,
      ip: clientIp,
      body: { sdp: VALID_SDP },
    });
    assert.equal(answer2Res.status, 204);
    const afterDisconnectRes = requireFetchResponse(await afterDisconnectPromise, 'listener after disconnect');
    assert.equal(afterDisconnectRes.status, 201);

    const timedOutPromise = startWhepPost({
      baseUrl: testApp.baseUrl,
      codePath: created.code,
      ip: nextClientIp(),
      sdp: VALID_SDP,
    });
    const offer3 = await readOfferFrame(assert, sseClient);

    const blockedOnTimeout = requireFetchResponse(
      await startWhepPost({
        baseUrl: testApp.baseUrl,
        codePath: created.code,
        ip: nextClientIp(),
        sdp: VALID_SDP,
      }),
      'blocked while listener 3 waiting',
    );
    await assertErrorBody(assert, blockedOnTimeout, { status: 429, code: ErrorCodeEnum.RATE_LIMITED });

    clock.advanceBy(OFFER_TIMEOUT_MS);
    const timedOutRes = requireFetchResponse(await timedOutPromise, 'timed out listener');
    await assertErrorBody(assert, timedOutRes, { status: 504, code: ErrorCodeEnum.SENDER_TIMEOUT });
    const leftAfterTimeout = await readViewerLeftFrame(assert, sseClient);
    assert.equal(leftAfterTimeout.viewerId, offer3.viewerId);

    const afterTimeoutPromise = startWhepPost({
      baseUrl: testApp.baseUrl,
      codePath: created.code,
      ip: nextClientIp(),
      sdp: VALID_SDP,
    });
    const offer4 = await readOfferFrame(assert, sseClient);
    const answer4Res = await answerOfferViaHttp({
      baseUrl: testApp.baseUrl,
      sessionId: created.sessionId,
      senderToken: created.senderToken,
      viewerId: offer4.viewerId,
      ip: clientIp,
      body: { sdp: VALID_SDP },
    });
    assert.equal(answer4Res.status, 204);
    const afterTimeoutRes = requireFetchResponse(await afterTimeoutPromise, 'listener after timeout');
    assert.equal(afterTimeoutRes.status, 201);
  });
});
