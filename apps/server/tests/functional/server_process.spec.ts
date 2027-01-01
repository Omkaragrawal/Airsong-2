import { spawn, type ChildProcessByStdio } from 'node:child_process';
import { createHmac } from 'node:crypto';
import { Agent as HttpAgent, request as httpRequest } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import { type Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { test } from '@japa/runner';
import {
  createSessionResponseSchema,
  ErrorCodeEnum,
  iceServersResponseSchema,
  offerEventSchema,
  PlatformEnum,
  SseEventEnum,
  type CreateSessionResponseType,
  type IceServersResponseType,
} from '@airsong/protocol';

import { assertErrorBody, TEST_TIMEOUT_MS } from '../helpers/http.js';

const TEST_APP_KEY = 'test-only-app-key-do-not-use-in-production-0000';
const SERVER_ROOT = fileURLToPath(new URL('../../', import.meta.url));
const TESTS_DIR = fileURLToPath(new URL('../', import.meta.url));
const HEALTH_TIMEOUT_MS = 10_000;
const HEALTH_POLL_INTERVAL_MS = 50;
const SHUTDOWN_TIMEOUT_MS = 4_000;
const FAST_SHUTDOWN_TIMEOUT_MS = 2_000;
const REQUEST_TIMEOUT_MS = 4_000;
const VALID_SDP = 'v=0\r\no=- 12345 2 IN IP4 127.0.0.1\r\ns=Airsong\r\nt=0 0\r\n';

type ExitResultType = {
  code: number | null;
  signal: NodeJS.Signals | null;
};

type KeepAliveResponseType = {
  status: number;
  body: string;
};

type SettledKeepAliveResultType = { ok: true; response: KeepAliveResponseType } | { ok: false; error: unknown };

type SseFrameType = {
  event: string;
  data: string;
};

type SseStreamClientType = {
  nextFrame: () => Promise<SseFrameType>;
  readUntilEnd: () => Promise<void>;
  close: () => Promise<void>;
};

type SpawnedServerType = {
  baseUrl: string;
  sendSigterm: () => boolean;
  waitForClose: (timeoutMs: number) => Promise<ExitResultType>;
  logs: () => string;
  killAndWait: () => Promise<void>;
};

function delay(ms: number): Promise<void> {
  return new Promise<void>((resolve): void => {
    setTimeout(resolve, ms);
  });
}

function withTimeout<ResultType>(label: string, ms: number, promise: Promise<ResultType>): Promise<ResultType> {
  const signal = AbortSignal.timeout(ms);
  return new Promise<ResultType>((resolve, reject): void => {
    if (signal.aborted) {
      reject(new Error(`${label} timed out after ${ms} ms`));
      return;
    }
    const onAbort = (): void => {
      reject(new Error(`${label} timed out after ${ms} ms`));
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

function findFreePort(): Promise<number> {
  return new Promise<number>((resolve, reject): void => {
    const probe = createNetServer();
    probe.unref();
    probe.once('error', (error: Error): void => {
      reject(error);
    });
    probe.listen(0, '127.0.0.1', (): void => {
      const address = probe.address();
      if (address === null || typeof address === 'string') {
        probe.close((): void => {
          reject(new Error('Expected numeric TCP port from loopback probe server'));
        });
        return;
      }
      const { port } = address;
      probe.close((closeError): void => {
        if (closeError !== undefined) {
          reject(closeError);
          return;
        }
        resolve(port);
      });
    });
  });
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

async function openSseStream(
  url: string,
  token: string,
  openClients: Set<SseStreamClientType>,
): Promise<SseStreamClientType> {
  const controller = new AbortController();
  const response = await withTimeout(
    `Opening SSE stream ${url}`,
    REQUEST_TIMEOUT_MS,
    fetch(url, {
      headers: { authorization: `Bearer ${token}` },
      signal: controller.signal,
    }),
  );
  if (response.status !== 200 || response.body === null) {
    await response.body?.cancel();
    throw new Error(`Expected 200 SSE stream from ${url}, received ${response.status}`);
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
      const chunk = await withTimeout('Reading SSE stream chunk', REQUEST_TIMEOUT_MS, reader.read());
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
      const chunk = await withTimeout('Waiting for SSE stream end', SHUTDOWN_TIMEOUT_MS, reader.read());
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

  const client: SseStreamClientType = { nextFrame, readUntilEnd, close };
  openClients.add(client);
  return client;
}

async function waitForHealth(baseUrl: string, hasExited: () => boolean, logs: () => string): Promise<void> {
  const deadline = Date.now() + HEALTH_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (hasExited()) {
      throw new Error(`Server exited before answering /api/health. Logs:\n${logs()}`);
    }
    try {
      const response = await fetch(`${baseUrl}/api/health`, { signal: AbortSignal.timeout(500) });
      await response.body?.cancel();
      if (response.status === 200) {
        return;
      }
    } catch {
      // Server may still be listening-up; keep polling until the deadline.
    }
    await delay(HEALTH_POLL_INTERVAL_MS);
  }
  throw new Error(`Server did not answer GET /api/health within ${HEALTH_TIMEOUT_MS} ms. Logs:\n${logs()}`);
}

type SpawnHandleType = {
  spawned: SpawnedServerType;
  hasExited: () => boolean;
};

type IceFetchResultType = {
  status: number;
  cacheControl: string | null;
  beforeMs: number;
  afterMs: number;
  body: IceServersResponseType;
};

async function spawnServerProcess(extraEnv: Record<string, string> = {}): Promise<SpawnHandleType> {
  const port = await findFreePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const env: NodeJS.ProcessEnv = {
    ...(process.env.PATH !== undefined ? { PATH: process.env.PATH } : {}),
    NODE_ENV: 'production',
    HOST: '127.0.0.1',
    PORT: String(port),
    LOG_LEVEL: 'info',
    APP_KEY: TEST_APP_KEY,
    APP_URL: baseUrl,
    TRUST_PROXY: 'loopback',
    ALLOWED_ORIGINS: '',
    // Point dot-env at the .env-free tests folder, so the spawned server ignores a developer's apps/server/.env.
    ENV_PATH: TESTS_DIR,
    ...extraEnv,
  };

  const child: ChildProcessByStdio<null, Readable, Readable> = spawn(
    process.execPath,
    ['--import=@poppinss/ts-exec', 'bin/server.ts'],
    {
      cwd: SERVER_ROOT,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );

  const stdoutChunks: Uint8Array[] = [];
  const stderrChunks: Uint8Array[] = [];
  const collectChunk = (target: Uint8Array[], chunk: unknown): void => {
    if (chunk instanceof Uint8Array) {
      target.push(chunk);
    } else if (typeof chunk === 'string') {
      target.push(Buffer.from(chunk, 'utf8'));
    }
  };
  child.stdout.on('data', (chunk: unknown): void => {
    collectChunk(stdoutChunks, chunk);
  });
  child.stderr.on('data', (chunk: unknown): void => {
    collectChunk(stderrChunks, chunk);
  });

  let exited = false;
  child.once('exit', (): void => {
    exited = true;
  });

  const closePromise = new Promise<ExitResultType>((resolve, reject): void => {
    child.once('error', (error: Error): void => {
      exited = true;
      reject(error);
    });
    child.once('close', (code: number | null, signal: NodeJS.Signals | null): void => {
      exited = true;
      resolve({ code, signal });
    });
  });

  const logs = (): string => {
    const stdout = Buffer.concat(stdoutChunks).toString('utf8');
    const stderr = Buffer.concat(stderrChunks).toString('utf8');
    return `${stdout}\n${stderr}`;
  };

  const waitForClose = (timeoutMs: number): Promise<ExitResultType> => {
    return withTimeout('Waiting for server process to close', timeoutMs, closePromise);
  };

  const killAndWait = async (): Promise<void> => {
    if (!exited) {
      child.kill('SIGKILL');
    }
    try {
      await waitForClose(SHUTDOWN_TIMEOUT_MS);
    } catch {
      // Ensure teardown does not mask an earlier test failure if SIGKILL close timed out.
    }
  };

  const spawned: SpawnedServerType = {
    baseUrl,
    sendSigterm: (): boolean => child.kill('SIGTERM'),
    waitForClose,
    logs,
    killAndWait,
  };

  return { spawned, hasExited: (): boolean => exited };
}

async function startServerProcess(extraEnv: Record<string, string> = {}): Promise<SpawnedServerType> {
  const { spawned, hasExited } = await spawnServerProcess(extraEnv);
  try {
    await waitForHealth(spawned.baseUrl, hasExited, spawned.logs);
  } catch (error: unknown) {
    await spawned.killAndWait();
    throw error;
  }
  return spawned;
}

async function fetchIceServers(baseUrl: string): Promise<IceFetchResultType> {
  const beforeMs = Date.now();
  const response = await fetch(`${baseUrl}/api/ice-servers`, {
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  const afterMs = Date.now();
  const rawBody: unknown = await response.json();
  const body = iceServersResponseSchema.parse(rawBody);
  return {
    status: response.status,
    cacheControl: response.headers.get('cache-control'),
    beforeMs,
    afterMs,
    body,
  };
}

async function createSession(baseUrl: string): Promise<CreateSessionResponseType> {
  const response = await fetch(`${baseUrl}/api/sessions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      name: 'Process Test',
      platform: PlatformEnum.LINUX,
      discoverable: false,
    }),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (response.status !== 201) {
    const text = await response.text();
    throw new Error(`Expected 201 creating session, got ${response.status}: ${text}`);
  }
  return createSessionResponseSchema.parse(await response.json());
}

function startWhepPostWithAgent(options: {
  baseUrl: string;
  code: string;
  sdp: string;
  agent: HttpAgent;
}): Promise<SettledKeepAliveResultType> {
  return new Promise<SettledKeepAliveResultType>((resolve): void => {
    let settled = false;
    const finish = (result: SettledKeepAliveResultType): void => {
      if (settled) {
        return;
      }
      settled = true;
      resolve(result);
    };

    const req = httpRequest(
      `${options.baseUrl}/api/sessions/${options.code}/whep`,
      {
        method: 'POST',
        agent: options.agent,
        headers: {
          'content-type': 'application/sdp',
          'content-length': String(Buffer.byteLength(options.sdp, 'utf8')),
        },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      },
      (res): void => {
        const chunks: Uint8Array[] = [];
        res.on('data', (chunk: unknown): void => {
          if (chunk instanceof Uint8Array) {
            chunks.push(chunk);
          } else if (typeof chunk === 'string') {
            chunks.push(Buffer.from(chunk, 'utf8'));
          }
        });
        res.on('error', (error: Error): void => {
          finish({ ok: false, error });
        });
        res.once('end', (): void => {
          finish({
            ok: true,
            response: {
              status: res.statusCode ?? 0,
              body: Buffer.concat(chunks).toString('utf8'),
            },
          });
        });
      },
    );

    req.on('error', (error: Error): void => {
      finish({ ok: false, error });
    });
    req.end(options.sdp);
  });
}

test.group('Server process', (group): void => {
  group.each.timeout(TEST_TIMEOUT_MS);

  let activeServer: SpawnedServerType | null = null;
  let openClients: Set<SseStreamClientType>;

  group.each.setup((): void => {
    openClients = new Set<SseStreamClientType>();
  });

  group.each.teardown(async (): Promise<void> => {
    for (const client of openClients) {
      await client.close();
    }
    if (activeServer !== null) {
      await activeServer.killAndWait();
      activeServer = null;
    }
  });

  test('streams PING on a real child server and exits with code 0 on SIGTERM', async ({ assert }): Promise<void> => {
    activeServer = await startServerProcess();
    const created = await createSession(activeServer.baseUrl);
    const sse = await openSseStream(
      `${activeServer.baseUrl}/api/sessions/${created.sessionId}/events`,
      created.senderToken,
      openClients,
    );

    const firstFrame = await sse.nextFrame();
    assert.equal(firstFrame.event, SseEventEnum.PING);
    assert.deepEqual(JSON.parse(firstFrame.data) as unknown, {});

    assert.isTrue(activeServer.sendSigterm());
    await sse.readUntilEnd();

    const exitResult = await activeServer.waitForClose(SHUTDOWN_TIMEOUT_MS);
    assert.equal(exitResult.code, 0);
    assert.isNull(exitResult.signal);
  });

  test('writes no markers, sender tokens, or session codes to stdout or stderr', async ({ assert }): Promise<void> => {
    activeServer = await startServerProcess();
    const created = await createSession(activeServer.baseUrl);

    const bodyMarker = 'airsong-log-marker-json-91a2';
    const pathMarker = 'airsong-log-marker-path-48b3';
    const tokenMarker = 'airsong-log-marker-auth-73c4';
    const sdpMarker = 'airsong-log-marker-sdp-65d5';

    const malformedRes = await fetch(`${activeServer.baseUrl}/api/sessions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: `{"name":"${bodyMarker}`,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    await malformedRes.body?.cancel();
    assert.equal(malformedRes.status, 400);

    const unknownPathRes = await fetch(`${activeServer.baseUrl}/api/${pathMarker}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    await unknownPathRes.body?.cancel();
    assert.equal(unknownPathRes.status, 404);

    const badTokenRes = await fetch(`${activeServer.baseUrl}/api/sessions/${created.sessionId}`, {
      method: 'PATCH',
      headers: { 'authorization': `Bearer ${tokenMarker}`, 'content-type': 'application/json' },
      body: JSON.stringify({ discoverable: false }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    await badTokenRes.body?.cancel();
    assert.equal(badTokenRes.status, 401);

    const badSdpRes = await fetch(`${activeServer.baseUrl}/api/sessions/${created.sessionId}/answers/viewer-1`, {
      method: 'POST',
      headers: { 'authorization': `Bearer ${created.senderToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ sdp: `not-an-sdp-${sdpMarker}` }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    await badSdpRes.body?.cancel();
    assert.equal(badSdpRes.status, 400);

    assert.isTrue(activeServer.sendSigterm());
    const exitResult = await activeServer.waitForClose(SHUTDOWN_TIMEOUT_MS);
    assert.equal(exitResult.code, 0);

    const output = activeServer.logs();
    assert.isFalse(output.includes(bodyMarker), 'Server logs must not contain malformed request body marker');
    assert.isFalse(output.includes(pathMarker), 'Server logs must not contain unknown path marker');
    assert.isFalse(output.includes(tokenMarker), 'Server logs must not contain invalid bearer token marker');
    assert.isFalse(output.includes(sdpMarker), 'Server logs must not contain invalid SDP marker');
    assert.isFalse(output.includes(created.senderToken), 'Server logs must not contain session senderToken');
    assert.isFalse(output.includes(created.code), 'Server logs must not contain session code');
  });

  test('answers waiting keep-alive WHEP receiver with 404 and exits within 2 seconds on SIGTERM', async ({
    assert,
  }): Promise<void> => {
    activeServer = await startServerProcess();
    const created = await createSession(activeServer.baseUrl);
    const sse = await openSseStream(
      `${activeServer.baseUrl}/api/sessions/${created.sessionId}/events`,
      created.senderToken,
      openClients,
    );

    const firstFrame = await sse.nextFrame();
    assert.equal(firstFrame.event, SseEventEnum.PING);

    // Use a keep-alive agent so the client keeps the socket open rather than masking a shutdown hang.
    const agent = new HttpAgent({ keepAlive: true });
    let whepPromise: Promise<SettledKeepAliveResultType> | null = null;
    try {
      whepPromise = startWhepPostWithAgent({
        baseUrl: activeServer.baseUrl,
        code: created.code,
        sdp: VALID_SDP,
        agent,
      });

      let offerFrame = await sse.nextFrame();
      for (;;) {
        if (offerFrame.event !== (SseEventEnum.PING as string)) {
          break;
        }
        offerFrame = await sse.nextFrame();
      }
      assert.equal(offerFrame.event, SseEventEnum.OFFER);

      assert.isTrue(activeServer.sendSigterm());

      const settled = await whepPromise;
      if (!settled.ok) {
        throw new Error('Expected 404 response for waiting WHEP receiver on SIGTERM', { cause: settled.error });
      }
      assert.equal(settled.response.status, 404);
      const parsedBody: unknown = JSON.parse(settled.response.body);
      assert.isObject(parsedBody);
      assert.isNotNull(parsedBody);
      const record = parsedBody as Record<string, unknown>;
      assert.sameMembers(Object.keys(record), ['code', 'message']);
      assert.equal(record.code, ErrorCodeEnum.SESSION_NOT_FOUND);
      assert.isString(record.message);

      await sse.readUntilEnd();

      // Waiting for 2 seconds proves exit happens cleanly without needing the 5-second connection backstop.
      const exitResult = await activeServer.waitForClose(FAST_SHUTDOWN_TIMEOUT_MS);
      assert.equal(exitResult.code, 0);
      assert.isNull(exitResult.signal);
    } finally {
      agent.destroy();
      if (whepPromise !== null) {
        await whepPromise;
      }
    }
  });

  test('mints unique verifiable TURN HMAC credentials per request and keeps secrets out of logs', async ({
    assert,
  }): Promise<void> => {
    const turnSecret = 'process-turn-secret-marker-84f2';
    const turnTtlSeconds = 600;
    const turnUrls = 'turn:turn.example.com:3478?transport=udp, turns:turn.example.com:5349?transport=tcp';
    activeServer = await startServerProcess({
      TURN_URLS: turnUrls,
      TURN_SECRET: turnSecret,
      TURN_TTL: String(turnTtlSeconds),
    });

    const first = await fetchIceServers(activeServer.baseUrl);
    const second = await fetchIceServers(activeServer.baseUrl);
    const samples = [first, second];
    const seenUsernames: string[] = [];
    const issuedCredentials: string[] = [];

    for (const sample of samples) {
      assert.equal(sample.status, 200);
      assert.equal(sample.cacheControl, 'no-store');
      assert.equal(sample.body.ttl, turnTtlSeconds);
      assert.lengthOf(sample.body.iceServers, 2);

      const [stunServer, turnServer] = sample.body.iceServers;
      if (stunServer === undefined || turnServer === undefined) {
        throw new Error('Expected STUN and TURN server entries in response');
      }
      assert.deepEqual(stunServer, { urls: ['stun:stun.l.google.com:19302'] });
      assert.deepEqual(turnServer.urls, [
        'turn:turn.example.com:3478?transport=udp',
        'turns:turn.example.com:5349?transport=tcp',
      ]);

      const { username, credential } = turnServer;
      if (username === undefined || credential === undefined) {
        throw new Error('Expected TURN username and credential to be present');
      }
      const parts = username.split(':');
      assert.lengthOf(parts, 2);
      const [expiryText, randomPart] = parts;
      if (expiryText === undefined || randomPart === undefined) {
        throw new Error('Expected <expiry>:<random> username format');
      }
      assert.isAbove(randomPart.length, 0);

      const expiry = Number.parseInt(expiryText, 10);
      assert.isTrue(Number.isInteger(expiry));
      assert.equal(String(expiry), expiryText);

      const minExpiry = Math.floor(sample.beforeMs / 1000) + turnTtlSeconds;
      const maxExpiry = Math.floor(sample.afterMs / 1000) + turnTtlSeconds;
      assert.isAtLeast(expiry, minExpiry);
      assert.isAtMost(expiry, maxExpiry);

      const expectedCredential = createHmac('sha1', turnSecret).update(username).digest('base64');
      assert.equal(credential, expectedCredential);
      assert.isFalse(JSON.stringify(sample.body).includes(turnSecret));

      seenUsernames.push(username);
      issuedCredentials.push(credential);
    }

    const [firstUsername, secondUsername] = seenUsernames;
    const [firstCredential, secondCredential] = issuedCredentials;
    if (
      firstUsername === undefined ||
      secondUsername === undefined ||
      firstCredential === undefined ||
      secondCredential === undefined
    ) {
      throw new Error('Expected two TURN credential samples');
    }
    assert.notEqual(firstUsername, secondUsername);

    assert.isTrue(activeServer.sendSigterm());
    const exitResult = await activeServer.waitForClose(SHUTDOWN_TIMEOUT_MS);
    assert.equal(exitResult.code, 0);

    const output = activeServer.logs();
    assert.isFalse(output.includes(turnSecret), 'Server logs must not contain TURN_SECRET');
    assert.isFalse(output.includes(firstCredential), 'Server logs must not contain issued TURN credential');
    assert.isFalse(output.includes(secondCredential), 'Server logs must not contain issued TURN credential');
  });

  test('passes fixed TURN credentials through and keeps TURN_CREDENTIAL out of logs', async ({
    assert,
  }): Promise<void> => {
    const turnUsername = 'fixed-process-user';
    const turnCredential = 'process-turn-cred-marker-61e9';
    activeServer = await startServerProcess({
      STUN_URLS: 'stun:custom.example.com',
      TURN_URLS: 'turn:turn.example.com:3478',
      TURN_USERNAME: turnUsername,
      TURN_CREDENTIAL: turnCredential,
    });

    const sample = await fetchIceServers(activeServer.baseUrl);
    assert.equal(sample.status, 200);
    assert.equal(sample.cacheControl, 'no-store');
    assert.lengthOf(sample.body.iceServers, 2);

    const [stunServer, turnServer] = sample.body.iceServers;
    if (stunServer === undefined || turnServer === undefined) {
      throw new Error('Expected STUN and TURN server entries in response');
    }
    assert.deepEqual(stunServer, { urls: ['stun:custom.example.com'] });
    assert.equal(turnServer.username, turnUsername);
    assert.equal(turnServer.credential, turnCredential);

    assert.isTrue(activeServer.sendSigterm());
    const exitResult = await activeServer.waitForClose(SHUTDOWN_TIMEOUT_MS);
    assert.equal(exitResult.code, 0);

    const output = activeServer.logs();
    assert.isFalse(output.includes(turnCredential), 'Server logs must not contain TURN_CREDENTIAL');
  });

  test('exits non-zero with TURN_URLS named and TURN_SECRET omitted when TURN_URLS has slashes', async ({
    assert,
  }): Promise<void> => {
    const secretMarker = 'process-startup-secret-marker-37b1';
    // Bypass waitForHealth so a failed startup exit can be inspected directly instead of throwing.
    const { spawned } = await spawnServerProcess({
      TURN_URLS: 'turn://turn.example.com',
      TURN_SECRET: secretMarker,
    });
    activeServer = spawned;

    const exitResult = await spawned.waitForClose(HEALTH_TIMEOUT_MS);
    assert.isNull(exitResult.signal);
    assert.isNumber(exitResult.code);
    assert.notEqual(exitResult.code, 0);

    const output = spawned.logs();
    assert.isTrue(output.includes('TURN_URLS'), 'Startup failure output must name TURN_URLS');
    assert.isFalse(output.includes(secretMarker), 'Startup failure output must not contain TURN_SECRET');
  });

  test('refuses a second session on the same network when MAX_SESSIONS_PER_NETWORK is 1', async ({
    assert,
  }): Promise<void> => {
    activeServer = await startServerProcess({ MAX_SESSIONS_PER_NETWORK: '1' });
    await createSession(activeServer.baseUrl);

    const secondRes = await fetch(`${activeServer.baseUrl}/api/sessions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'Second Session',
        platform: PlatformEnum.LINUX,
        discoverable: false,
      }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    await assertErrorBody(assert, secondRes, { status: 429, code: ErrorCodeEnum.RATE_LIMITED });

    assert.isTrue(activeServer.sendSigterm());
    const exitResult = await activeServer.waitForClose(SHUTDOWN_TIMEOUT_MS);
    assert.equal(exitResult.code, 0);
  });

  test('refuses a second waiting listener when MAX_WAITING_LISTENERS_PER_SESSION is 1 while answering the first', async ({
    assert,
  }): Promise<void> => {
    activeServer = await startServerProcess({ MAX_WAITING_LISTENERS_PER_SESSION: '1' });
    const created = await createSession(activeServer.baseUrl);
    const sse = await openSseStream(
      `${activeServer.baseUrl}/api/sessions/${created.sessionId}/events`,
      created.senderToken,
      openClients,
    );

    const firstFrame = await sse.nextFrame();
    assert.equal(firstFrame.event, SseEventEnum.PING);

    const firstWhepPromise = fetch(`${activeServer.baseUrl}/api/sessions/${created.code}/whep`, {
      method: 'POST',
      headers: { 'content-type': 'application/sdp' },
      body: VALID_SDP,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });

    let offerFrame = await sse.nextFrame();
    for (;;) {
      if (offerFrame.event !== (SseEventEnum.PING as string)) {
        break;
      }
      offerFrame = await sse.nextFrame();
    }
    assert.equal(offerFrame.event, SseEventEnum.OFFER);
    const offer = offerEventSchema.parse(JSON.parse(offerFrame.data) as unknown);

    const secondWhepRes = await fetch(`${activeServer.baseUrl}/api/sessions/${created.code}/whep`, {
      method: 'POST',
      headers: { 'content-type': 'application/sdp' },
      body: VALID_SDP,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    await assertErrorBody(assert, secondWhepRes, { status: 429, code: ErrorCodeEnum.RATE_LIMITED });

    const answerSdp = 'v=0\r\no=- 999 2 IN IP4 127.0.0.1\r\ns=Answer\r\nt=0 0\r\n';
    const answerRes = await fetch(
      `${activeServer.baseUrl}/api/sessions/${created.sessionId}/answers/${offer.viewerId}`,
      {
        method: 'POST',
        headers: { 'authorization': `Bearer ${created.senderToken}`, 'content-type': 'application/json' },
        body: JSON.stringify({ sdp: answerSdp }),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      },
    );
    await answerRes.body?.cancel();
    assert.equal(answerRes.status, 204);

    const firstWhepRes = await firstWhepPromise;
    assert.equal(firstWhepRes.status, 201);
    assert.equal(await firstWhepRes.text(), answerSdp);

    assert.isTrue(activeServer.sendSigterm());
    await sse.readUntilEnd();
    const exitResult = await activeServer.waitForClose(SHUTDOWN_TIMEOUT_MS);
    assert.equal(exitResult.code, 0);
  });

  test('accepts two sessions when MAX_SESSIONS_PER_NETWORK and MAX_WAITING_LISTENERS_PER_SESSION are empty', async ({
    assert,
  }): Promise<void> => {
    activeServer = await startServerProcess({
      MAX_SESSIONS_PER_NETWORK: '',
      MAX_WAITING_LISTENERS_PER_SESSION: '',
    });

    const first = await createSession(activeServer.baseUrl);
    const second = await createSession(activeServer.baseUrl);
    assert.notEqual(first.sessionId, second.sessionId);

    assert.isTrue(activeServer.sendSigterm());
    const exitResult = await activeServer.waitForClose(SHUTDOWN_TIMEOUT_MS);
    assert.equal(exitResult.code, 0);
  });

  test('exits non-zero with MAX_SESSIONS_PER_NETWORK named when given an invalid value', async ({
    assert,
  }): Promise<void> => {
    // Bypass waitForHealth so a failed startup exit can be inspected directly instead of throwing.
    const { spawned } = await spawnServerProcess({ MAX_SESSIONS_PER_NETWORK: '0' });
    activeServer = spawned;

    const exitResult = await spawned.waitForClose(HEALTH_TIMEOUT_MS);
    assert.isNull(exitResult.signal);
    assert.isNumber(exitResult.code);
    assert.notEqual(exitResult.code, 0);

    const output = spawned.logs();
    assert.isTrue(
      output.includes('MAX_SESSIONS_PER_NETWORK'),
      'Startup failure output must name MAX_SESSIONS_PER_NETWORK',
    );
  });

  test('exits non-zero with MAX_WAITING_LISTENERS_PER_SESSION named when given an invalid value', async ({
    assert,
  }): Promise<void> => {
    // Bypass waitForHealth so a failed startup exit can be inspected directly instead of throwing.
    const { spawned } = await spawnServerProcess({ MAX_WAITING_LISTENERS_PER_SESSION: '1.5' });
    activeServer = spawned;

    const exitResult = await spawned.waitForClose(HEALTH_TIMEOUT_MS);
    assert.isNull(exitResult.signal);
    assert.isNumber(exitResult.code);
    assert.notEqual(exitResult.code, 0);

    const output = spawned.logs();
    assert.isTrue(
      output.includes('MAX_WAITING_LISTENERS_PER_SESSION'),
      'Startup failure output must name MAX_WAITING_LISTENERS_PER_SESSION',
    );
  });
});
