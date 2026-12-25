import { createConnection, type Socket } from 'node:net';
import { type Assert } from '@japa/assert';
import {
  createSessionResponseSchema,
  type CreateSessionResponseType,
  type ErrorCodeEnum,
  PlatformEnum,
} from '@airsong/protocol';

const SAFETY_TIMEOUT_MS = 5_000;

/**
 * Per-test timeout for the functional suites, shared so there is one copy. Generous, so a slow machine
 * running a suite's many back-to-back requests never trips Japa's 2 s default; the inner SAFETY_TIMEOUT_MS
 * waits are unchanged and still report a genuine hang quickly and by name.
 */
export const TEST_TIMEOUT_MS = 20_000;

export type SseFrameType = {
  event: string;
  data: string;
};

export type HttpSseClientType = {
  response: Response;
  nextFrame: () => Promise<SseFrameType>;
  readUntilEnd: () => Promise<void>;
  close: () => Promise<void>;
};

export type OpenHttpSseOptionsType = {
  url: string;
  headers: Record<string, string>;
  openClients: Set<HttpSseClientType>;
};

export type CreateSessionHttpOptionsType = {
  baseUrl: string;
  ip: string;
  body?: Record<string, unknown>;
  origin?: string;
};

export type SendPipelinedGetsOptionsType = {
  baseUrl: string;
  path: string;
  ip: string;
  count: number;
  timeoutMs?: number;
};

let clientIpSequence = 0;

export function nextClientIp(): string {
  clientIpSequence += 1;
  const thirdOctet = Math.floor(clientIpSequence / 250);
  const fourthOctet = (clientIpSequence % 250) + 1;
  return `198.51.${thirdOctet}.${fourthOctet}`;
}

export function withSafetyTimeout<ResultType>(label: string, promise: Promise<ResultType>): Promise<ResultType> {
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

export function parseJson(text: string): unknown {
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

export async function openHttpSse(options: OpenHttpSseOptionsType): Promise<HttpSseClientType> {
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

export async function sendRequest(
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

export async function createSessionViaHttp(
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

export function assertErrorJsonText(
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

export async function assertErrorBody(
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

/**
 * Opens one raw TCP connection, writes `count` pipelined GET requests to `path` in a single write — each
 * carrying X-Forwarded-For, and the last asking the server to close — then resolves with the HTTP status
 * codes in the order the responses arrive, read from their `HTTP/1.1 <status>` status lines. It collects
 * bytes until the socket closes rather than parsing response framing, so it never depends on body length.
 */
export function sendPipelinedGets(options: SendPipelinedGetsOptionsType): Promise<number[]> {
  const { baseUrl, path, ip, count } = options;
  if (count <= 0) {
    return Promise.resolve([]);
  }

  const url = new URL(baseUrl);
  const port = Number.parseInt(url.port, 10);
  if (!Number.isInteger(port) || port <= 0) {
    throw new Error(`Expected explicit port in baseUrl, received ${baseUrl}`);
  }

  const timeoutMs = options.timeoutMs ?? SAFETY_TIMEOUT_MS;
  const payload = Array.from({ length: count }, (_unused, index): string => {
    const connection = index === count - 1 ? 'close' : 'keep-alive';
    return `GET ${path} HTTP/1.1\r\nHost: ${url.host}\r\nX-Forwarded-For: ${ip}\r\nConnection: ${connection}\r\n\r\n`;
  }).join('');

  return new Promise<number[]>((resolve, reject): void => {
    const socket: Socket = createConnection({ host: url.hostname, port });
    let data = '';
    let settled = false;
    const signal = AbortSignal.timeout(timeoutMs);

    const finish = (action: () => void): void => {
      if (settled) {
        return;
      }
      settled = true;
      signal.removeEventListener('abort', onAbort);
      socket.removeAllListeners('connect');
      socket.removeAllListeners('data');
      socket.removeAllListeners('close');
      // Keep an error listener attached so destroying the socket never raises an unhandled error event.
      socket.removeAllListeners('error');
      socket.on('error', (): void => undefined);
      if (!socket.destroyed) {
        socket.destroy();
      }
      action();
    };

    const onAbort = (): void => {
      finish((): void => reject(new Error(`Pipelined GET batch timed out after ${timeoutMs} ms`)));
    };

    signal.addEventListener('abort', onAbort, { once: true });

    socket.on('error', (error: Error): void => {
      finish((): void => reject(new Error('Pipelined GET socket error', { cause: error })));
    });

    socket.once('connect', (): void => {
      socket.write(payload);
    });

    socket.on('data', (chunk: Buffer): void => {
      data += chunk.toString('latin1');
    });

    socket.once('close', (): void => {
      // Pipelined responses are concatenated with no separator, so match each status line wherever it
      // falls rather than anchoring to a line start — a JSON error body carries no trailing newline.
      const statuses = Array.from(data.matchAll(/HTTP\/\d\.\d (\d{3})/g), (match): number =>
        Number.parseInt(match[1] ?? '0', 10),
      );
      finish((): void => resolve(statuses));
    });
  });
}
