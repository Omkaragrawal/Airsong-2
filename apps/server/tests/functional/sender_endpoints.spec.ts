import { type Readable } from 'node:stream';
import { type Assert } from '@japa/assert';
import { test } from '@japa/runner';
import {
  createSessionResponseSchema,
  ErrorCodeEnum,
  NAME_MAX_LENGTH,
  PlatformEnum,
  SDP_MAX_BYTES,
  SseEventEnum,
  type CreateSessionResponseType,
  type OfferEventType,
} from '@airsong/protocol';

import { MAX_SESSIONS_PER_NETWORK } from '#config/limits';
import { PendingOfferError } from '#sessions/pending_offers';
import { type SessionViewType } from '#sessions/session_registry';
import { SignalingHub } from '#sessions/signaling_hub';

import { createManualClock, type ManualClockType } from '../helpers/manual_timers.js';
import { startTestApp, type TestAppType } from '../helpers/test_app.js';

const GRACE_MS = 30_000;
const OFFER_TIMEOUT_MS = 120_000;
const PING_MS = 15_000;
const SWEEP_MS = 10_000;
const SAFETY_TIMEOUT_MS = 5_000;
const ALLOWED_ORIGIN = 'https://sender.test';
const DISALLOWED_ORIGIN = 'https://evil.test';
const VALID_SDP = 'v=0\r\no=- 12345 2 IN IP4 127.0.0.1\r\ns=Airsong\r\nt=0 0\r\n';

type SseFrameType = {
  event: string;
  data: string;
};

type HttpSseClientType = {
  response: Response;
  nextFrame: () => Promise<SseFrameType>;
  readUntilEnd: () => Promise<void>;
  close: () => Promise<void>;
};

type OpenHttpSseOptionsType = {
  url: string;
  headers: Record<string, string>;
  openClients: Set<HttpSseClientType>;
};

type CreateSessionHttpOptionsType = {
  baseUrl: string;
  ip: string;
  body?: Record<string, unknown>;
  origin?: string;
};

let clientIpSequence = 0;

function nextClientIp(): string {
  clientIpSequence += 1;
  const thirdOctet = Math.floor(clientIpSequence / 250);
  const fourthOctet = (clientIpSequence % 250) + 1;
  return `198.51.${thirdOctet}.${fourthOctet}`;
}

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
  return { event: eventName, data: dataLines.join('\n') };
}

async function openHttpSse(options: OpenHttpSseOptionsType): Promise<HttpSseClientType> {
  const controller = new AbortController();
  const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(SAFETY_TIMEOUT_MS)]);
  const response = await fetch(options.url, { headers: options.headers, signal });
  if (response.status !== 200 || response.body === null) {
    await response.body?.cancel();
    throw new Error(`Expected 200 SSE stream from ${options.url}, received ${response.status}`);
  }

  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = '';
  const frames: SseFrameType[] = [];
  let closed = false;

  const parseBufferedFrames = (): void => {
    for (;;) {
      const separatorIndex = buffer.indexOf('\n\n');
      if (separatorIndex === -1) {
        break;
      }
      const rawFrame = buffer.slice(0, separatorIndex);
      buffer = buffer.slice(separatorIndex + 2);
      if (rawFrame.length > 0) {
        frames.push(parseSseFrame(rawFrame));
      }
    }
  };

  const nextFrame = async (): Promise<SseFrameType> => {
    while (frames.length === 0) {
      const chunk = await withSafetyTimeout('Reading SSE stream chunk', reader.read());
      if (chunk.done) {
        parseBufferedFrames();
        const remaining = frames.shift();
        if (remaining !== undefined) {
          return remaining;
        }
        throw new Error('SSE stream ended before receiving expected frame');
      }
      buffer += chunk.value;
      parseBufferedFrames();
    }
    const frame = frames.shift();
    if (frame === undefined) {
      throw new Error('Expected parsed SSE frame');
    }
    return frame;
  };

  const readUntilEnd = async (): Promise<void> => {
    for (;;) {
      const chunk = await withSafetyTimeout('Waiting for SSE stream end', reader.read());
      if (chunk.done) {
        return;
      }
    }
  };

  const close = async (): Promise<void> => {
    if (closed) {
      return;
    }
    closed = true;
    controller.abort();
    try {
      await reader.cancel();
    } catch {
      // Aborted streams reject cancel; nothing else to clean up.
    }
  };

  const client: HttpSseClientType = { response, nextFrame, readUntilEnd, close };
  options.openClients.add(client);
  return client;
}

async function sendRequest(
  url: string,
  init: {
    method: string;
    ip: string;
    headers?: Record<string, string>;
    body?: string;
  },
): Promise<Response> {
  return await fetch(url, {
    method: init.method,
    headers: {
      'x-forwarded-for': init.ip,
      ...init.headers,
    },
    body: init.body,
    signal: AbortSignal.timeout(SAFETY_TIMEOUT_MS),
  });
}

async function createSessionViaHttp(
  options: CreateSessionHttpOptionsType,
): Promise<{ response: Response; created: CreateSessionResponseType }> {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (options.origin !== undefined) {
    headers.origin = options.origin;
  }
  const response = await sendRequest(`${options.baseUrl}/api/sessions`, {
    method: 'POST',
    ip: options.ip,
    headers,
    body: JSON.stringify(
      options.body ?? {
        name: 'Living Room',
        platform: PlatformEnum.MACOS,
        discoverable: true,
      },
    ),
  });
  const json = await response.json();
  const created = createSessionResponseSchema.parse(json);
  return { response, created };
}

function assertErrorJsonText(
  assert: Assert,
  response: { status: number; text: string },
  expected: { status: number; code: ErrorCodeEnum },
): void {
  assert.equal(response.status, expected.status);
  const body = parseJson(response.text);
  assert.isObject(body);
  assert.isNotNull(body);
  const record = body as Record<string, unknown>;
  assert.sameMembers(Object.keys(record), ['code', 'message']);
  assert.equal(record.code, expected.code);
  assert.isString(record.message);
  if (typeof record.message !== 'string') {
    assert.fail('Expected error message to be a string');
  }
  assert.isAbove(record.message.trim().length, 0);
}

async function assertErrorBody(
  assert: Assert,
  response: Response,
  expected: { status: number; code: ErrorCodeEnum; forbiddenTokens?: readonly string[] },
): Promise<void> {
  assert.equal(response.status, expected.status);
  const body = await response.json();
  assert.isObject(body);
  assert.isNotNull(body);
  const record = body as Record<string, unknown>;
  assert.sameMembers(Object.keys(record), ['code', 'message']);
  assert.equal(record.code, expected.code);
  assert.isString(record.message);
  if (typeof record.message !== 'string') {
    assert.fail('Expected error message to be a string');
  }
  assert.isAbove(record.message.trim().length, 0);

  const serialized = JSON.stringify(record);
  for (const token of expected.forbiddenTokens ?? []) {
    assert.isFalse(serialized.includes(token), 'Error body must never contain a sender token');
  }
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

function splitHeaderValues(rawHeader: string | null): string[] {
  if (rawHeader === null) {
    return [];
  }
  return rawHeader
    .split(',')
    .map((entry): string => entry.trim().toLowerCase())
    .filter((entry): boolean => entry.length > 0);
}

test.group('Sender endpoints', (group): void => {
  let testApp: TestAppType;
  let clock: ManualClockType;
  let hub: SignalingHub;
  let openClients: Set<HttpSseClientType>;
  let clientIp: string;

  group.setup(async (): Promise<void> => {
    testApp = await startTestApp();
  });

  group.teardown(async (): Promise<void> => {
    await testApp.shutdown();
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

  test('POST /api/sessions creates a trimmed session using client IP and sets Cache-Control no-store', async ({
    assert,
  }): Promise<void> => {
    const { response, created } = await createSessionViaHttp({
      baseUrl: testApp.baseUrl,
      ip: clientIp,
      body: { name: '  Living Room  ', platform: PlatformEnum.MACOS, discoverable: true },
    });

    assert.equal(response.status, 201);
    assert.equal(response.headers.get('cache-control')?.toLowerCase(), 'no-store');
    assert.equal(created.expiresAt, clock.now() + GRACE_MS);

    const stored = requireSessionView(hub.sessions.byId(created.sessionId), 'created session');
    assert.equal(stored.name, 'Living Room');
    assert.equal(stored.platform, PlatformEnum.MACOS);
    assert.isTrue(stored.discoverable);
    assert.equal(stored.expiresAt, clock.now() + GRACE_MS);

    assert.deepEqual(hub.sessions.nearby(clientIp), [
      { code: created.code, name: 'Living Room', platform: PlatformEnum.MACOS },
    ]);
    assert.isEmpty(hub.sessions.nearby(nextClientIp()));
  });

  test('POST /api/sessions rejects invalid payloads with 400 BAD_REQUEST and creates no session', async ({
    assert,
  }): Promise<void> => {
    type CreateInputType = Parameters<typeof hub.sessions.create>[0];
    let createCalls = 0;
    const originalCreate = hub.sessions.create.bind(hub.sessions);
    hub.sessions.create = (input: CreateInputType): CreateSessionResponseType => {
      createCalls += 1;
      return originalCreate(input);
    };

    const invalidJsonPayloads: unknown[] = [
      { platform: PlatformEnum.WEB, discoverable: true },
      { name: 'Test', discoverable: true },
      { name: 'Test', platform: PlatformEnum.WEB },
      { name: 'Test', platform: 'SYMBIAN', discoverable: true },
      { name: '   ', platform: PlatformEnum.WEB, discoverable: true },
      { name: 'a'.repeat(NAME_MAX_LENGTH + 1), platform: PlatformEnum.WEB, discoverable: true },
    ];

    for (const payload of invalidJsonPayloads) {
      const response = await sendRequest(`${testApp.baseUrl}/api/sessions`, {
        method: 'POST',
        ip: clientIp,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      });
      await assertErrorBody(assert, response, { status: 400, code: ErrorCodeEnum.BAD_REQUEST });
    }

    const malformedJson = await sendRequest(`${testApp.baseUrl}/api/sessions`, {
      method: 'POST',
      ip: clientIp,
      headers: { 'content-type': 'application/json' },
      body: '{not-valid-json',
    });
    await assertErrorBody(assert, malformedJson, { status: 400, code: ErrorCodeEnum.BAD_REQUEST });

    const nonJsonBody = await sendRequest(`${testApp.baseUrl}/api/sessions`, {
      method: 'POST',
      ip: clientIp,
      headers: { 'content-type': 'text/plain' },
      body: 'plain text payload',
    });
    await assertErrorBody(assert, nonJsonBody, { status: 400, code: ErrorCodeEnum.BAD_REQUEST });

    const nonObjectIp = nextClientIp();
    for (const nonObjectJson of ['"hello"', '42']) {
      const response = await sendRequest(`${testApp.baseUrl}/api/sessions`, {
        method: 'POST',
        ip: nonObjectIp,
        headers: { 'content-type': 'application/json' },
        body: nonObjectJson,
      });
      await assertErrorBody(assert, response, { status: 400, code: ErrorCodeEnum.BAD_REQUEST });
    }

    assert.equal(createCalls, 0);
    assert.isEmpty(hub.sessions.nearby(clientIp));
    assert.isEmpty(hub.sessions.nearby(nonObjectIp));
    clock.advanceBy(GRACE_MS);
    assert.isEmpty(hub.sessions.sweep());
  });

  test('returns 404 SESSION_NOT_FOUND for unknown and expired sessions across all protected endpoints', async ({
    assert,
  }): Promise<void> => {
    const { created } = await createSessionViaHttp({ baseUrl: testApp.baseUrl, ip: clientIp });
    const expiredId = created.sessionId;
    const expiredToken = created.senderToken;
    clock.advanceBy(GRACE_MS);

    const targets = [
      { sessionId: '00000000-0000-0000-0000-000000000000', token: 'dummy-token' },
      { sessionId: expiredId, token: expiredToken },
    ];

    for (const target of targets) {
      const authHeader = { authorization: `Bearer ${target.token}` };
      const forbiddenTokens = [target.token];

      const eventsRes = await sendRequest(`${testApp.baseUrl}/api/sessions/${target.sessionId}/events`, {
        method: 'GET',
        ip: clientIp,
        headers: authHeader,
      });
      await assertErrorBody(assert, eventsRes, {
        status: 404,
        code: ErrorCodeEnum.SESSION_NOT_FOUND,
        forbiddenTokens,
      });

      const patchRes = await sendRequest(`${testApp.baseUrl}/api/sessions/${target.sessionId}`, {
        method: 'PATCH',
        ip: clientIp,
        headers: { ...authHeader, 'content-type': 'application/json' },
        body: JSON.stringify({ discoverable: false }),
      });
      await assertErrorBody(assert, patchRes, {
        status: 404,
        code: ErrorCodeEnum.SESSION_NOT_FOUND,
        forbiddenTokens,
      });

      const deleteRes = await sendRequest(`${testApp.baseUrl}/api/sessions/${target.sessionId}`, {
        method: 'DELETE',
        ip: clientIp,
        headers: authHeader,
      });
      await assertErrorBody(assert, deleteRes, {
        status: 404,
        code: ErrorCodeEnum.SESSION_NOT_FOUND,
        forbiddenTokens,
      });

      const answerRes = await sendRequest(`${testApp.baseUrl}/api/sessions/${target.sessionId}/answers/viewer-1`, {
        method: 'POST',
        ip: clientIp,
        headers: { ...authHeader, 'content-type': 'application/json' },
        body: JSON.stringify({ sdp: VALID_SDP }),
      });
      await assertErrorBody(assert, answerRes, {
        status: 404,
        code: ErrorCodeEnum.SESSION_NOT_FOUND,
        forbiddenTokens,
      });
    }
  });

  test('returns 401 UNAUTHORIZED for invalid auth headers and accepts case-insensitive Bearer schemes', async ({
    assert,
  }): Promise<void> => {
    const { created: sessionA } = await createSessionViaHttp({
      baseUrl: testApp.baseUrl,
      ip: clientIp,
      body: { name: 'Session A', platform: PlatformEnum.WINDOWS, discoverable: true },
    });
    const { created: sessionB } = await createSessionViaHttp({
      baseUrl: testApp.baseUrl,
      ip: clientIp,
      body: { name: 'Session B', platform: PlatformEnum.LINUX, discoverable: true },
    });

    const forbiddenTokens = [sessionA.senderToken, sessionB.senderToken];
    const invalidAuthHeaders: (string | undefined)[] = [
      undefined,
      'Basic dXNlcjpwYXNz',
      `Token ${sessionA.senderToken}`,
      sessionA.senderToken,
      'Bearer wrong-token-value',
      `Bearer ${sessionB.senderToken}`,
      `Bearer ${sessionA.senderToken} extra`,
    ];

    for (const authValue of invalidAuthHeaders) {
      const baseHeaders: Record<string, string> = authValue === undefined ? {} : { authorization: authValue };

      const eventsRes = await sendRequest(`${testApp.baseUrl}/api/sessions/${sessionA.sessionId}/events`, {
        method: 'GET',
        ip: clientIp,
        headers: baseHeaders,
      });
      await assertErrorBody(assert, eventsRes, {
        status: 401,
        code: ErrorCodeEnum.UNAUTHORIZED,
        forbiddenTokens,
      });
      assert.equal(eventsRes.headers.get('www-authenticate'), 'Bearer');

      const patchRes = await sendRequest(`${testApp.baseUrl}/api/sessions/${sessionA.sessionId}`, {
        method: 'PATCH',
        ip: clientIp,
        headers: { ...baseHeaders, 'content-type': 'application/json' },
        body: JSON.stringify({ discoverable: false }),
      });
      await assertErrorBody(assert, patchRes, {
        status: 401,
        code: ErrorCodeEnum.UNAUTHORIZED,
        forbiddenTokens,
      });
      assert.equal(patchRes.headers.get('www-authenticate'), 'Bearer');

      const deleteRes = await sendRequest(`${testApp.baseUrl}/api/sessions/${sessionA.sessionId}`, {
        method: 'DELETE',
        ip: clientIp,
        headers: baseHeaders,
      });
      await assertErrorBody(assert, deleteRes, {
        status: 401,
        code: ErrorCodeEnum.UNAUTHORIZED,
        forbiddenTokens,
      });
      assert.equal(deleteRes.headers.get('www-authenticate'), 'Bearer');

      const answerRes = await sendRequest(`${testApp.baseUrl}/api/sessions/${sessionA.sessionId}/answers/viewer-1`, {
        method: 'POST',
        ip: clientIp,
        headers: { ...baseHeaders, 'content-type': 'application/json' },
        body: JSON.stringify({ sdp: VALID_SDP }),
      });
      await assertErrorBody(assert, answerRes, {
        status: 401,
        code: ErrorCodeEnum.UNAUTHORIZED,
        forbiddenTokens,
      });
      assert.equal(answerRes.headers.get('www-authenticate'), 'Bearer');
    }

    // Case-insensitive Bearer scheme succeeds across all protected endpoints.
    const patchOk = await sendRequest(`${testApp.baseUrl}/api/sessions/${sessionA.sessionId}`, {
      method: 'PATCH',
      ip: clientIp,
      headers: { 'authorization': `bearer ${sessionA.senderToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ discoverable: false }),
    });
    assert.equal(patchOk.status, 204);
    assert.equal(await patchOk.text(), '');

    const doubleSpacePatch = await sendRequest(`${testApp.baseUrl}/api/sessions/${sessionA.sessionId}`, {
      method: 'PATCH',
      ip: clientIp,
      headers: { 'authorization': `Bearer  ${sessionA.senderToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ discoverable: true }),
    });
    assert.equal(doubleSpacePatch.status, 204);
    assert.equal(await doubleSpacePatch.text(), '');

    const sseClient = await openHttpSse({
      url: `${testApp.baseUrl}/api/sessions/${sessionA.sessionId}/events`,
      headers: { 'authorization': `BEARER ${sessionA.senderToken}`, 'x-forwarded-for': clientIp },
      openClients,
    });
    const initialPing = await sseClient.nextFrame();
    assert.equal(initialPing.event, SseEventEnum.PING);
    await sseClient.close();

    const offer = hub.offers.create(sessionA.sessionId);
    const answerUrl = `${testApp.baseUrl}/api/sessions/${sessionA.sessionId}/answers/${offer.viewerId}`;
    const answerOk = await sendRequest(answerUrl, {
      method: 'POST',
      ip: clientIp,
      headers: { 'authorization': `BeArEr ${sessionA.senderToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ sdp: VALID_SDP }),
    });
    assert.equal(answerOk.status, 204);
    assert.equal(await answerOk.text(), '');
    assert.equal(await offer.promise, VALID_SDP);

    const deleteOk = await sendRequest(`${testApp.baseUrl}/api/sessions/${sessionB.sessionId}`, {
      method: 'DELETE',
      ip: clientIp,
      headers: { authorization: `bEaReR ${sessionB.senderToken}` },
    });
    assert.equal(deleteOk.status, 204);
    assert.equal(await deleteOk.text(), '');
  });

  test('GET /api/sessions/:id/events streams pings and hub events and detaches when client disconnects', async ({
    assert,
  }): Promise<void> => {
    const { created } = await createSessionViaHttp({ baseUrl: testApp.baseUrl, ip: clientIp });

    const headRes = await sendRequest(`${testApp.baseUrl}/api/sessions/${created.sessionId}/events`, {
      method: 'HEAD',
      ip: clientIp,
      headers: { authorization: `Bearer ${created.senderToken}` },
    });
    await headRes.body?.cancel();
    assert.notEqual(headRes.status, 200);
    assert.equal(requireSessionView(hub.sessions.byId(created.sessionId), 'after HEAD').expiresAt, created.expiresAt);

    let resolveStreamClosed: (() => void) | null = null;
    const streamClosed = new Promise<void>((resolve): void => {
      resolveStreamClosed = resolve;
    });
    const originalOpenStream = hub.openStream.bind(hub);
    hub.openStream = (sessionId: string): Readable | null => {
      const opened = originalOpenStream(sessionId);
      if (opened !== null) {
        opened.once('close', (): void => {
          resolveStreamClosed?.();
        });
      }
      return opened;
    };

    const sseClient = await openHttpSse({
      url: `${testApp.baseUrl}/api/sessions/${created.sessionId}/events`,
      headers: { 'authorization': `Bearer ${created.senderToken}`, 'x-forwarded-for': clientIp },
      openClients,
    });

    assert.isTrue(sseClient.response.headers.get('content-type')?.toLowerCase().startsWith('text/event-stream'));
    assert.equal(sseClient.response.headers.get('cache-control')?.toLowerCase(), 'no-cache');
    assert.equal(sseClient.response.headers.get('x-accel-buffering')?.toLowerCase(), 'no');

    // First frame arrives immediately without any timer firing.
    const initialPing = await sseClient.nextFrame();
    assert.equal(initialPing.event, SseEventEnum.PING);
    assert.deepEqual(parseJson(initialPing.data), {});
    assert.isNull(requireSessionView(hub.sessions.byId(created.sessionId), 'connected').expiresAt);

    // Next PING arrives only after pingMs, not at pingMs - 1.
    clock.advanceBy(PING_MS - 1);
    assert.isTrue(hub.send(created.sessionId, { event: SseEventEnum.VIEWER_LEFT, data: { viewerId: 'v-marker' } }));
    const marker = await sseClient.nextFrame();
    assert.equal(marker.event, SseEventEnum.VIEWER_LEFT);

    clock.advanceBy(1);
    const secondPing = await sseClient.nextFrame();
    assert.equal(secondPing.event, SseEventEnum.PING);

    // Hub events sent through hub.send arrive on the HTTP stream.
    const offerPayload: OfferEventType = {
      viewerId: 'viewer-http',
      sdp: VALID_SDP,
      viewerName: 'Élodie 🎧',
    };
    assert.isTrue(hub.send(created.sessionId, { event: SseEventEnum.OFFER, data: offerPayload }));
    const offerFrame = await sseClient.nextFrame();
    assert.equal(offerFrame.event, SseEventEnum.OFFER);
    assert.deepEqual(parseJson(offerFrame.data), offerPayload);

    // Disconnecting the HTTP client detaches the sender via the hub stream close event.
    await sseClient.close();
    await withSafetyTimeout('Waiting for hub stream close barrier', streamClosed);

    const detached = requireSessionView(hub.sessions.byId(created.sessionId), 'after disconnect');
    assert.equal(detached.expiresAt, clock.now() + GRACE_MS);
  });

  test('PATCH /api/sessions/:id updates discoverable and rejects extra keys or wrong types', async ({
    assert,
  }): Promise<void> => {
    const { created } = await createSessionViaHttp({
      baseUrl: testApp.baseUrl,
      ip: clientIp,
      body: { name: 'Studio', platform: PlatformEnum.ANDROID, discoverable: true },
    });
    const sessionUrl = `${testApp.baseUrl}/api/sessions/${created.sessionId}`;
    const headers = { 'authorization': `Bearer ${created.senderToken}`, 'content-type': 'application/json' };

    const hideRes = await sendRequest(sessionUrl, {
      method: 'PATCH',
      ip: clientIp,
      headers,
      body: JSON.stringify({ discoverable: false }),
    });
    assert.equal(hideRes.status, 204);
    assert.equal(await hideRes.text(), '');
    assert.isFalse(requireSessionView(hub.sessions.byId(created.sessionId), 'hidden').discoverable);
    assert.isEmpty(hub.sessions.nearby(clientIp));

    const invalidPatches: Record<string, unknown>[] = [
      { discoverable: true, extra: 'nope' },
      { discoverable: 'true' },
      {},
    ];
    for (const invalidBody of invalidPatches) {
      const badRes = await sendRequest(sessionUrl, {
        method: 'PATCH',
        ip: clientIp,
        headers,
        body: JSON.stringify(invalidBody),
      });
      await assertErrorBody(assert, badRes, {
        status: 400,
        code: ErrorCodeEnum.BAD_REQUEST,
        forbiddenTokens: [created.senderToken],
      });
      assert.isFalse(requireSessionView(hub.sessions.byId(created.sessionId), 'unchanged').discoverable);
    }

    const showRes = await sendRequest(sessionUrl, {
      method: 'PATCH',
      ip: clientIp,
      headers,
      body: JSON.stringify({ discoverable: true }),
    });
    assert.equal(showRes.status, 204);
    assert.equal(await showRes.text(), '');
    assert.isTrue(requireSessionView(hub.sessions.byId(created.sessionId), 'visible').discoverable);
    assert.lengthOf(hub.sessions.nearby(clientIp), 1);
  });

  test('DELETE /api/sessions/:id ends the stream, removes the session, and returns 404 on repeat', async ({
    assert,
  }): Promise<void> => {
    const { created } = await createSessionViaHttp({ baseUrl: testApp.baseUrl, ip: clientIp });
    const sseClient = await openHttpSse({
      url: `${testApp.baseUrl}/api/sessions/${created.sessionId}/events`,
      headers: { 'authorization': `Bearer ${created.senderToken}`, 'x-forwarded-for': clientIp },
      openClients,
    });
    await sseClient.nextFrame();

    const offer = hub.offers.create(created.sessionId);
    const offerRejection = capturePendingOfferError(offer.promise);

    const deleteRes = await sendRequest(`${testApp.baseUrl}/api/sessions/${created.sessionId}`, {
      method: 'DELETE',
      ip: clientIp,
      headers: { authorization: `Bearer ${created.senderToken}` },
    });
    assert.equal(deleteRes.status, 204);
    assert.equal(await deleteRes.text(), '');

    await sseClient.readUntilEnd();
    const offerRejectionResult = await offerRejection;
    assert.equal(offerRejectionResult.code, ErrorCodeEnum.SESSION_NOT_FOUND);
    assert.isNull(hub.sessions.byId(created.sessionId));

    const secondDelete = await sendRequest(`${testApp.baseUrl}/api/sessions/${created.sessionId}`, {
      method: 'DELETE',
      ip: clientIp,
      headers: { authorization: `Bearer ${created.senderToken}` },
    });
    await assertErrorBody(assert, secondDelete, {
      status: 404,
      code: ErrorCodeEnum.SESSION_NOT_FOUND,
      forbiddenTokens: [created.senderToken],
    });
  });

  test('POST /api/sessions/:id/answers/:viewerId settles offers and checks body and session', async ({
    assert,
  }): Promise<void> => {
    const { created: sessionA } = await createSessionViaHttp({ baseUrl: testApp.baseUrl, ip: clientIp });
    const { created: sessionB } = await createSessionViaHttp({
      baseUrl: testApp.baseUrl,
      ip: clientIp,
      body: { name: 'Other', platform: PlatformEnum.IOS, discoverable: false },
    });

    const headersA = { 'authorization': `Bearer ${sessionA.senderToken}`, 'content-type': 'application/json' };

    // Valid SDP resolves the pending offer with exact bytes.
    const offer1 = hub.offers.create(sessionA.sessionId);
    const answerSdpRes = await sendRequest(
      `${testApp.baseUrl}/api/sessions/${sessionA.sessionId}/answers/${offer1.viewerId}`,
      { method: 'POST', ip: clientIp, headers: headersA, body: JSON.stringify({ sdp: VALID_SDP }) },
    );
    assert.equal(answerSdpRes.status, 204);
    assert.equal(await answerSdpRes.text(), '');
    assert.equal(await offer1.promise, VALID_SDP);

    // Valid error payload rejects the pending offer with that code.
    const offer2 = hub.offers.create(sessionA.sessionId);
    const rejection2 = capturePendingOfferError(offer2.promise);
    const answerErrRes = await sendRequest(
      `${testApp.baseUrl}/api/sessions/${sessionA.sessionId}/answers/${offer2.viewerId}`,
      { method: 'POST', ip: clientIp, headers: headersA, body: JSON.stringify({ error: ErrorCodeEnum.SESSION_FULL }) },
    );
    assert.equal(answerErrRes.status, 204);
    assert.equal(await answerErrRes.text(), '');
    const rejection2Result = await rejection2;
    assert.equal(rejection2Result.code, ErrorCodeEnum.SESSION_FULL);

    // Invalid SDP string -> 400 INVALID_SDP and offer stays pending.
    const offer3 = hub.offers.create(sessionA.sessionId);
    const offer3Url = `${testApp.baseUrl}/api/sessions/${sessionA.sessionId}/answers/${offer3.viewerId}`;

    const badPrefixRes = await sendRequest(offer3Url, {
      method: 'POST',
      ip: clientIp,
      headers: headersA,
      body: JSON.stringify({ sdp: 'not-an-sdp' }),
    });
    await assertErrorBody(assert, badPrefixRes, {
      status: 400,
      code: ErrorCodeEnum.INVALID_SDP,
      forbiddenTokens: [sessionA.senderToken],
    });

    const emptySdpRes = await sendRequest(offer3Url, {
      method: 'POST',
      ip: clientIp,
      headers: headersA,
      body: JSON.stringify({ sdp: '' }),
    });
    await assertErrorBody(assert, emptySdpRes, {
      status: 400,
      code: ErrorCodeEnum.INVALID_SDP,
      forbiddenTokens: [sessionA.senderToken],
    });

    const oversizedSdpRes = await sendRequest(offer3Url, {
      method: 'POST',
      ip: clientIp,
      headers: headersA,
      body: JSON.stringify({ sdp: `v=0\r\n${'a'.repeat(SDP_MAX_BYTES)}` }),
    });
    await assertErrorBody(assert, oversizedSdpRes, {
      status: 400,
      code: ErrorCodeEnum.INVALID_SDP,
      forbiddenTokens: [sessionA.senderToken],
    });

    // Other invalid bodies -> 400 BAD_REQUEST and offer still stays pending.
    const badBodies: unknown[] = [
      { sdp: VALID_SDP, error: ErrorCodeEnum.INTERNAL_ERROR },
      {},
      { error: 'UNKNOWN_ERROR_CODE' },
      { sdp: 123 },
      { sdp: VALID_SDP, extra: true },
    ];
    for (const badBody of badBodies) {
      const badRes = await sendRequest(offer3Url, {
        method: 'POST',
        ip: clientIp,
        headers: headersA,
        body: JSON.stringify(badBody),
      });
      await assertErrorBody(assert, badRes, {
        status: 400,
        code: ErrorCodeEnum.BAD_REQUEST,
        forbiddenTokens: [sessionA.senderToken],
      });
    }

    // Confirm offer3 is still pending and can now resolve.
    const resolveOffer3Res = await sendRequest(offer3Url, {
      method: 'POST',
      ip: clientIp,
      headers: headersA,
      body: JSON.stringify({ sdp: VALID_SDP }),
    });
    assert.equal(resolveOffer3Res.status, 204);
    assert.equal(await resolveOffer3Res.text(), '');
    assert.equal(await offer3.promise, VALID_SDP);

    // Unknown viewer -> 404 NOT_FOUND.
    const missingViewerRes = await sendRequest(
      `${testApp.baseUrl}/api/sessions/${sessionA.sessionId}/answers/missing-viewer`,
      { method: 'POST', ip: clientIp, headers: headersA, body: JSON.stringify({ sdp: VALID_SDP }) },
    );
    await assertErrorBody(assert, missingViewerRes, {
      status: 404,
      code: ErrorCodeEnum.NOT_FOUND,
      forbiddenTokens: [sessionA.senderToken],
    });

    // Viewer pending in another session -> 404 NOT_FOUND on sessionA, still pending in sessionB.
    const offerB = hub.offers.create(sessionB.sessionId);
    const wrongSessionRes = await sendRequest(
      `${testApp.baseUrl}/api/sessions/${sessionA.sessionId}/answers/${offerB.viewerId}`,
      { method: 'POST', ip: clientIp, headers: headersA, body: JSON.stringify({ sdp: VALID_SDP }) },
    );
    await assertErrorBody(assert, wrongSessionRes, {
      status: 404,
      code: ErrorCodeEnum.NOT_FOUND,
      forbiddenTokens: [sessionA.senderToken],
    });

    const rightSessionRes = await sendRequest(
      `${testApp.baseUrl}/api/sessions/${sessionB.sessionId}/answers/${offerB.viewerId}`,
      {
        method: 'POST',
        ip: clientIp,
        headers: { 'authorization': `Bearer ${sessionB.senderToken}`, 'content-type': 'application/json' },
        body: JSON.stringify({ sdp: VALID_SDP }),
      },
    );
    assert.equal(rightSessionRes.status, 204);
    assert.equal(await rightSessionRes.text(), '');
    assert.equal(await offerB.promise, VALID_SDP);
  });

  test('returns 413 PAYLOAD_TOO_LARGE for JSON bodies over 64 KB', async ({ assert }): Promise<void> => {
    const oversizedCreateBody = JSON.stringify({
      name: 'x'.repeat(65 * 1024),
      platform: PlatformEnum.WEB,
      discoverable: true,
    });
    const oversizedCreateRes = await sendRequest(`${testApp.baseUrl}/api/sessions`, {
      method: 'POST',
      ip: clientIp,
      headers: { 'content-type': 'application/json' },
      body: oversizedCreateBody,
    });
    await assertErrorBody(assert, oversizedCreateRes, { status: 413, code: ErrorCodeEnum.PAYLOAD_TOO_LARGE });
    assert.isEmpty(hub.sessions.nearby(clientIp));

    const { created } = await createSessionViaHttp({ baseUrl: testApp.baseUrl, ip: clientIp });
    const offer = hub.offers.create(created.sessionId);
    const oversizedAnswerBody = JSON.stringify({ sdp: `v=0\r\n${'b'.repeat(65 * 1024)}` });
    const oversizedAnswerRes = await sendRequest(
      `${testApp.baseUrl}/api/sessions/${created.sessionId}/answers/${offer.viewerId}`,
      {
        method: 'POST',
        ip: clientIp,
        headers: { 'authorization': `Bearer ${created.senderToken}`, 'content-type': 'application/json' },
        body: oversizedAnswerBody,
      },
    );
    await assertErrorBody(assert, oversizedAnswerRes, {
      status: 413,
      code: ErrorCodeEnum.PAYLOAD_TOO_LARGE,
      forbiddenTokens: [created.senderToken],
    });
    assert.isTrue(hub.offers.resolve(created.sessionId, offer.viewerId, VALID_SDP));
    assert.equal(await offer.promise, VALID_SDP);
  });

  test('rate limits POST /api/sessions per client IP and IPv6 /64 without limiting other endpoints', async ({
    assert,
  }): Promise<void> => {
    let firstCreated: CreateSessionResponseType | null = null;
    for (let index = 0; index < 10; index += 1) {
      const { response, created } = await createSessionViaHttp({
        baseUrl: testApp.baseUrl,
        ip: clientIp,
        body: { name: `Session ${index}`, platform: PlatformEnum.WEB, discoverable: true },
      });
      assert.equal(response.status, 201);
      firstCreated ??= created;
    }

    const limitedRes = await sendRequest(`${testApp.baseUrl}/api/sessions`, {
      method: 'POST',
      ip: clientIp,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Blocked', platform: PlatformEnum.WEB, discoverable: true }),
    });
    const retryAfter = limitedRes.headers.get('retry-after');
    await assertErrorBody(assert, limitedRes, { status: 429, code: ErrorCodeEnum.RATE_LIMITED });
    assert.isNotNull(retryAfter);
    assert.match(retryAfter ?? '', /^[1-9]\d*$/);
    assert.lengthOf(hub.sessions.nearby(clientIp), 10);

    // A different IPv4 client is not affected.
    const otherIp = nextClientIp();
    const otherRes = await createSessionViaHttp({ baseUrl: testApp.baseUrl, ip: otherIp });
    assert.equal(otherRes.response.status, 201);

    // Two IPv6 addresses in the same /64 share one limit; another /64 is independent.
    const ipv6SubnetA1 = '2001:db8:cafe:1001::1';
    const ipv6SubnetA2 = '2001:db8:cafe:1001::2';
    const ipv6SubnetA3 = '2001:db8:cafe:1001::3';
    const ipv6SubnetB = '2001:db8:cafe:1002::1';

    for (let index = 0; index < 6; index += 1) {
      const res = await createSessionViaHttp({ baseUrl: testApp.baseUrl, ip: ipv6SubnetA1 });
      assert.equal(res.response.status, 201);
    }
    for (let index = 0; index < 4; index += 1) {
      const res = await createSessionViaHttp({ baseUrl: testApp.baseUrl, ip: ipv6SubnetA2 });
      assert.equal(res.response.status, 201);
    }
    const ipv6Limited = await sendRequest(`${testApp.baseUrl}/api/sessions`, {
      method: 'POST',
      ip: ipv6SubnetA3,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Blocked v6', platform: PlatformEnum.WEB, discoverable: true }),
    });
    const ipv6RetryAfter = ipv6Limited.headers.get('retry-after');
    await assertErrorBody(assert, ipv6Limited, { status: 429, code: ErrorCodeEnum.RATE_LIMITED });
    assert.match(ipv6RetryAfter ?? '', /^[1-9]\d*$/);

    const otherSubnetRes = await createSessionViaHttp({ baseUrl: testApp.baseUrl, ip: ipv6SubnetB });
    assert.equal(otherSubnetRes.response.status, 201);

    // Only creation is rate-limited: PATCH, GET /events, POST /answers, and DELETE still succeed for clientIp.
    if (firstCreated === null) {
      throw new Error('Expected at least one created session');
    }
    const authHeader = { authorization: `Bearer ${firstCreated.senderToken}` };

    const patchRes = await sendRequest(`${testApp.baseUrl}/api/sessions/${firstCreated.sessionId}`, {
      method: 'PATCH',
      ip: clientIp,
      headers: { ...authHeader, 'content-type': 'application/json' },
      body: JSON.stringify({ discoverable: false }),
    });
    assert.equal(patchRes.status, 204);
    assert.equal(await patchRes.text(), '');

    const sseClient = await openHttpSse({
      url: `${testApp.baseUrl}/api/sessions/${firstCreated.sessionId}/events`,
      headers: { ...authHeader, 'x-forwarded-for': clientIp },
      openClients,
    });
    await sseClient.nextFrame();
    await sseClient.close();

    const offer = hub.offers.create(firstCreated.sessionId);
    const answerRes = await sendRequest(
      `${testApp.baseUrl}/api/sessions/${firstCreated.sessionId}/answers/${offer.viewerId}`,
      {
        method: 'POST',
        ip: clientIp,
        headers: { ...authHeader, 'content-type': 'application/json' },
        body: JSON.stringify({ sdp: VALID_SDP }),
      },
    );
    assert.equal(answerRes.status, 204);
    assert.equal(await answerRes.text(), '');
    assert.equal(await offer.promise, VALID_SDP);

    const deleteRes = await sendRequest(`${testApp.baseUrl}/api/sessions/${firstCreated.sessionId}`, {
      method: 'DELETE',
      ip: clientIp,
      headers: authHeader,
    });
    assert.equal(deleteRes.status, 204);
    assert.equal(await deleteRes.text(), '');
  });

  test('handles CORS preflights and Access-Control-Allow-Origin for allowed and disallowed origins', async ({
    assert,
  }): Promise<void> => {
    const { response: createRes, created } = await createSessionViaHttp({
      baseUrl: testApp.baseUrl,
      ip: clientIp,
      origin: ALLOWED_ORIGIN,
    });
    assert.equal(createRes.status, 201);
    assert.equal(createRes.headers.get('access-control-allow-origin'), ALLOWED_ORIGIN);

    const preflights = [
      { path: '/api/sessions', method: 'POST' },
      { path: `/api/sessions/${created.sessionId}`, method: 'PATCH' },
      { path: `/api/sessions/${created.sessionId}`, method: 'DELETE' },
      { path: `/api/sessions/${created.sessionId}/events`, method: 'GET' },
      { path: `/api/sessions/${created.sessionId}/answers/viewer-1`, method: 'POST' },
    ];

    for (const preflight of preflights) {
      const preflightRes = await sendRequest(`${testApp.baseUrl}${preflight.path}`, {
        method: 'OPTIONS',
        ip: clientIp,
        headers: {
          'origin': ALLOWED_ORIGIN,
          'access-control-request-method': preflight.method,
          'access-control-request-headers': 'authorization,content-type',
        },
      });
      assert.equal(preflightRes.status, 204);
      assert.equal(await preflightRes.text(), '');
      assert.equal(preflightRes.headers.get('access-control-allow-origin'), ALLOWED_ORIGIN);
      assert.include(
        splitHeaderValues(preflightRes.headers.get('access-control-allow-methods')),
        preflight.method.toLowerCase(),
      );
      const allowedHeaders = splitHeaderValues(preflightRes.headers.get('access-control-allow-headers'));
      assert.include(allowedHeaders, 'authorization');
      assert.include(allowedHeaders, 'content-type');
    }

    // SSE response carries Access-Control-Allow-Origin.
    const sseClient = await openHttpSse({
      url: `${testApp.baseUrl}/api/sessions/${created.sessionId}/events`,
      headers: {
        'authorization': `Bearer ${created.senderToken}`,
        'origin': ALLOWED_ORIGIN,
        'x-forwarded-for': clientIp,
      },
      openClients,
    });
    assert.equal(sseClient.response.headers.get('access-control-allow-origin'), ALLOWED_ORIGIN);
    await sseClient.nextFrame();
    await sseClient.close();

    // 401 response carries Access-Control-Allow-Origin.
    const unauthorizedRes = await sendRequest(`${testApp.baseUrl}/api/sessions/${created.sessionId}`, {
      method: 'PATCH',
      ip: clientIp,
      headers: { 'origin': ALLOWED_ORIGIN, 'content-type': 'application/json' },
      body: JSON.stringify({ discoverable: false }),
    });
    assert.equal(unauthorizedRes.headers.get('access-control-allow-origin'), ALLOWED_ORIGIN);
    await assertErrorBody(assert, unauthorizedRes, {
      status: 401,
      code: ErrorCodeEnum.UNAUTHORIZED,
      forbiddenTokens: [created.senderToken],
    });

    // Preflights do not count toward the creation rate limit, and 429 carries Access-Control-Allow-Origin.
    const rateIp = nextClientIp();
    for (let index = 0; index < 12; index += 1) {
      const res = await sendRequest(`${testApp.baseUrl}/api/sessions`, {
        method: 'OPTIONS',
        ip: rateIp,
        headers: {
          'origin': ALLOWED_ORIGIN,
          'access-control-request-method': 'POST',
          'access-control-request-headers': 'authorization,content-type',
        },
      });
      assert.equal(res.status, 204);
      assert.equal(await res.text(), '');
    }
    for (let index = 0; index < 10; index += 1) {
      const res = await createSessionViaHttp({ baseUrl: testApp.baseUrl, ip: rateIp, origin: ALLOWED_ORIGIN });
      assert.equal(res.response.status, 201);
      assert.equal(res.response.headers.get('access-control-allow-origin'), ALLOWED_ORIGIN);
    }
    const rateLimitedRes = await sendRequest(`${testApp.baseUrl}/api/sessions`, {
      method: 'POST',
      ip: rateIp,
      headers: { 'origin': ALLOWED_ORIGIN, 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Rate Limited', platform: PlatformEnum.WEB, discoverable: true }),
    });
    assert.equal(rateLimitedRes.headers.get('access-control-allow-origin'), ALLOWED_ORIGIN);
    // Browsers hide Retry-After from cross-origin code unless the server exposes it.
    assert.include(rateLimitedRes.headers.get('access-control-expose-headers')?.toLowerCase() ?? '', 'retry-after');
    await assertErrorBody(assert, rateLimitedRes, { status: 429, code: ErrorCodeEnum.RATE_LIMITED });

    // Malformed JSON and 413 bodies from an allowed origin carry Access-Control-Allow-Origin.
    const errorCorsIp = nextClientIp();
    const malformedCorsRes = await sendRequest(`${testApp.baseUrl}/api/sessions`, {
      method: 'POST',
      ip: errorCorsIp,
      headers: { 'origin': ALLOWED_ORIGIN, 'content-type': 'application/json' },
      body: '{not-valid-json',
    });
    assert.equal(malformedCorsRes.headers.get('access-control-allow-origin'), ALLOWED_ORIGIN);
    await assertErrorBody(assert, malformedCorsRes, { status: 400, code: ErrorCodeEnum.BAD_REQUEST });

    const oversizedCorsRes = await sendRequest(`${testApp.baseUrl}/api/sessions`, {
      method: 'POST',
      ip: errorCorsIp,
      headers: { 'origin': ALLOWED_ORIGIN, 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'x'.repeat(65 * 1024), platform: PlatformEnum.WEB, discoverable: true }),
    });
    assert.equal(oversizedCorsRes.headers.get('access-control-allow-origin'), ALLOWED_ORIGIN);
    await assertErrorBody(assert, oversizedCorsRes, { status: 413, code: ErrorCodeEnum.PAYLOAD_TOO_LARGE });

    // Unlisted origins receive no Access-Control-Allow-Origin header on preflight or real requests.
    const evilIp = nextClientIp();
    const evilPreflight = await sendRequest(`${testApp.baseUrl}/api/sessions`, {
      method: 'OPTIONS',
      ip: evilIp,
      headers: {
        'origin': DISALLOWED_ORIGIN,
        'access-control-request-method': 'POST',
        'access-control-request-headers': 'authorization,content-type',
      },
    });
    assert.isNull(evilPreflight.headers.get('access-control-allow-origin'));
    await evilPreflight.body?.cancel();

    const evilCreate = await createSessionViaHttp({
      baseUrl: testApp.baseUrl,
      ip: evilIp,
      origin: DISALLOWED_ORIGIN,
    });
    assert.equal(evilCreate.response.status, 201);
    assert.isNull(evilCreate.response.headers.get('access-control-allow-origin'));

    const evilUnauthorized = await sendRequest(`${testApp.baseUrl}/api/sessions/${evilCreate.created.sessionId}`, {
      method: 'PATCH',
      ip: evilIp,
      headers: { 'origin': DISALLOWED_ORIGIN, 'content-type': 'application/json' },
      body: JSON.stringify({ discoverable: false }),
    });
    assert.isNull(evilUnauthorized.headers.get('access-control-allow-origin'));
    await assertErrorBody(assert, evilUnauthorized, {
      status: 401,
      code: ErrorCodeEnum.UNAUTHORIZED,
      forbiddenTokens: [evilCreate.created.senderToken],
    });
  });

  test('omits request body and unknown path markers from malformed JSON and 404 error responses', async ({
    assert,
  }): Promise<void> => {
    const bodyMarker = 'airsong-malformed-marker-83a1';
    const malformedRes = await sendRequest(`${testApp.baseUrl}/api/sessions`, {
      method: 'POST',
      ip: clientIp,
      headers: { 'content-type': 'application/json' },
      body: `{"name":"${bodyMarker}`,
    });
    const malformedText = await malformedRes.text();
    assert.isFalse(malformedText.includes(bodyMarker));
    assertErrorJsonText(
      assert,
      { status: malformedRes.status, text: malformedText },
      { status: 400, code: ErrorCodeEnum.BAD_REQUEST },
    );

    const pathMarker = 'airsong-unknown-path-marker-47c2';
    const unknownPathRes = await sendRequest(`${testApp.baseUrl}/api/${pathMarker}`, {
      method: 'POST',
      ip: clientIp,
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    const unknownPathText = await unknownPathRes.text();
    assert.isFalse(unknownPathText.includes(pathMarker));
    assertErrorJsonText(
      assert,
      { status: unknownPathRes.status, text: unknownPathText },
      { status: 404, code: ErrorCodeEnum.NOT_FOUND },
    );
  });

  test('PATCH and DELETE return 404 SESSION_NOT_FOUND when the session expires after token check', async ({
    assert,
  }): Promise<void> => {
    const originalIsSenderToken = hub.sessions.isSenderToken.bind(hub.sessions);
    hub.sessions.isSenderToken = (sessionId: string, token: string): boolean => {
      const matched = originalIsSenderToken(sessionId, token);
      if (matched) {
        clock.advanceBy(GRACE_MS);
      }
      return matched;
    };

    const { created: session1 } = await createSessionViaHttp({ baseUrl: testApp.baseUrl, ip: clientIp });
    const patchRes = await sendRequest(`${testApp.baseUrl}/api/sessions/${session1.sessionId}`, {
      method: 'PATCH',
      ip: clientIp,
      headers: { 'authorization': `Bearer ${session1.senderToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ discoverable: false }),
    });
    await assertErrorBody(assert, patchRes, {
      status: 404,
      code: ErrorCodeEnum.SESSION_NOT_FOUND,
      forbiddenTokens: [session1.senderToken],
    });

    const { created: session2 } = await createSessionViaHttp({ baseUrl: testApp.baseUrl, ip: clientIp });
    const deleteRes = await sendRequest(`${testApp.baseUrl}/api/sessions/${session2.sessionId}`, {
      method: 'DELETE',
      ip: clientIp,
      headers: { authorization: `Bearer ${session2.senderToken}` },
    });
    await assertErrorBody(assert, deleteRes, {
      status: 404,
      code: ErrorCodeEnum.SESSION_NOT_FOUND,
      forbiddenTokens: [session2.senderToken],
    });
  });

  test('POST /api/sessions returns 429 RATE_LIMITED without Retry-After when the network limit is full', async ({
    assert,
  }): Promise<void> => {
    // Seed directly on the hub so the HTTP creation rate limiter does not answer before the network limit.
    const seeded: CreateSessionResponseType[] = [];
    for (let index = 0; index < MAX_SESSIONS_PER_NETWORK; index += 1) {
      seeded.push(
        hub.sessions.create({
          name: `Seeded ${index}`,
          platform: PlatformEnum.WEB,
          discoverable: true,
          ip: clientIp,
        }),
      );
    }

    const limitedRes = await sendRequest(`${testApp.baseUrl}/api/sessions`, {
      method: 'POST',
      ip: clientIp,
      headers: { 'origin': ALLOWED_ORIGIN, 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Over Network Limit', platform: PlatformEnum.WEB, discoverable: true }),
    });
    assert.isNull(limitedRes.headers.get('retry-after'));
    assert.equal(limitedRes.headers.get('access-control-allow-origin'), ALLOWED_ORIGIN);
    await assertErrorBody(assert, limitedRes, { status: 429, code: ErrorCodeEnum.RATE_LIMITED });

    // Another client IP can still create while the first network is full.
    const otherRes = await createSessionViaHttp({
      baseUrl: testApp.baseUrl,
      ip: nextClientIp(),
      origin: ALLOWED_ORIGIN,
    });
    assert.equal(otherRes.response.status, 201);

    const [firstSeeded] = seeded;
    if (firstSeeded === undefined) {
      throw new Error('Expected at least one seeded session');
    }
    const deleteRes = await sendRequest(`${testApp.baseUrl}/api/sessions/${firstSeeded.sessionId}`, {
      method: 'DELETE',
      ip: clientIp,
      headers: { authorization: `Bearer ${firstSeeded.senderToken}` },
    });
    assert.equal(deleteRes.status, 204);
    assert.equal(await deleteRes.text(), '');

    const afterDeleteRes = await createSessionViaHttp({
      baseUrl: testApp.baseUrl,
      ip: clientIp,
      origin: ALLOWED_ORIGIN,
    });
    assert.equal(afterDeleteRes.response.status, 201);
  });
});
