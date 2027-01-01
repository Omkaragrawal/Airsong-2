import { ErrorCodeEnum, type CreateSessionResponseType } from '@airsong/protocol';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { SenderWebErrorEnum, userMessageFor } from '../src/errors.js';

type DeferredType<ValueType> = {
  promise: Promise<ValueType>;
  resolve: (value: ValueType) => void;
  reject: (reason?: unknown) => void;
};

type PatchRecordType = {
  url: string;
  authorization: string | null;
  contentType: string | null;
  body: unknown;
};

type PendingSseType = {
  resolve: (response: Response) => void;
  signal: AbortSignal | undefined;
};

type FetchHarnessType = {
  createBodies: unknown[];
  patchRecords: PatchRecordType[];
  setPatchHandler: (handler: () => Promise<Response>) => void;
  openSseStream: () => void;
};

const FIXED_EXPIRES_AT = 1_800_000_000_000;
const originalMediaDevices = Object.getOwnPropertyDescriptor(navigator, 'mediaDevices');

function createDeferred<ValueType>(): DeferredType<ValueType> {
  let resolveFn: (value: ValueType) => void = (): void => undefined;
  let rejectFn: (reason?: unknown) => void = (): void => undefined;
  const promise = new Promise<ValueType>((resolve, reject): void => {
    resolveFn = resolve;
    rejectFn = reject;
  });
  return { promise, resolve: resolveFn, reject: rejectFn };
}

async function flushMicrotasks(): Promise<void> {
  for (let step = 0; step < 15; step += 1) {
    await Promise.resolve();
  }
}

function getRequestUrl(input: RequestInfo | URL): string {
  if (typeof input === 'string') {
    return input;
  }
  return 'href' in input ? input.href : input.url;
}

function findButtonByText(root: Element, label: string): HTMLButtonElement {
  const match = [...root.querySelectorAll('button')].find((btn): boolean => btn.textContent === label);
  if (match === undefined) {
    throw new Error(`Expected button "${label}" to exist`);
  }
  return match;
}

function findCheckboxByLabel(root: Element, labelText: string): HTMLInputElement {
  const match = [...root.querySelectorAll('label')].find((label): boolean => label.textContent.includes(labelText));
  if (match === undefined) {
    throw new Error(`Expected label "${labelText}" to exist`);
  }
  const input = match.querySelector<HTMLInputElement>('input[type="checkbox"]');
  if (input === null) {
    throw new Error(`Expected checkbox inside label "${labelText}"`);
  }
  return input;
}

function assertSharingErrorAndRevertedToggle(root: HTMLElement, expectedChecked: boolean): void {
  expect(root.querySelector('.code')?.textContent).toBe('ABCDEF');
  expect(root.querySelector('.status')).not.toBeNull();
  expect(findButtonByText(root, 'Stop').textContent).toBe('Stop');
  expect(findCheckboxByLabel(root, 'Visible to nearby devices').checked).toBe(expectedChecked);

  const expectedMessage = userMessageFor(SenderWebErrorEnum.VISIBILITY_UPDATE_FAILED);
  expect(expectedMessage.trim().length).toBeGreaterThan(0);
  const errorEl = root.querySelector('.error, [role="alert"]');
  expect(errorEl).not.toBeNull();
  expect((errorEl?.textContent ?? '').trim()).toBe(expectedMessage);
}

function createSseResponse(signal?: AbortSignal): Response {
  let streamController: ReadableStreamDefaultController<Uint8Array> | null = null;
  const stream = new ReadableStream<Uint8Array>({
    start(controller): void {
      streamController = controller;
    },
  });
  signal?.addEventListener('abort', (): void => {
    try {
      streamController?.error(new DOMException('Aborted', 'AbortError'));
    } catch {
      // Stream already closed.
    }
  });
  return new Response(stream, {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  });
}

function installSessionFetchHarness(): FetchHarnessType {
  const createBodies: unknown[] = [];
  const patchRecords: PatchRecordType[] = [];
  const pendingSse: PendingSseType[] = [];
  let patchHandler: () => Promise<Response> = (): Promise<Response> =>
    Promise.resolve(new Response(null, { status: 204 }));

  const mockFetch = vi.fn<typeof fetch>((input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = getRequestUrl(input);
    const method = (init?.method ?? 'GET').toUpperCase();

    if (method === 'POST' && url === '/api/sessions') {
      const raw = typeof init?.body === 'string' ? init.body : '';
      createBodies.push(JSON.parse(raw) as unknown);
      const created: CreateSessionResponseType = {
        sessionId: 'sess-1',
        code: 'ABCDEF',
        senderToken: 'tok-secret',
        expiresAt: FIXED_EXPIRES_AT,
      };
      return Promise.resolve(
        new Response(JSON.stringify(created), {
          status: 201,
          headers: { 'content-type': 'application/json' },
        }),
      );
    }

    if (method === 'GET' && url === '/api/sessions/sess-1/events') {
      const signal = init?.signal ?? undefined;
      return new Promise<Response>((resolve, reject): void => {
        if (signal?.aborted === true) {
          reject(new DOMException('Aborted', 'AbortError'));
          return;
        }
        signal?.addEventListener('abort', (): void => {
          reject(new DOMException('Aborted', 'AbortError'));
        });
        pendingSse.push({ resolve, signal });
      });
    }

    if (method === 'PATCH' && url === '/api/sessions/sess-1') {
      const headers = new Headers(init?.headers);
      const raw = typeof init?.body === 'string' ? init.body : '';
      patchRecords.push({
        url,
        authorization: headers.get('authorization'),
        contentType: headers.get('content-type'),
        body: JSON.parse(raw) as unknown,
      });
      return patchHandler();
    }

    if (method === 'DELETE' && url === '/api/sessions/sess-1') {
      return Promise.resolve(new Response(null, { status: 204 }));
    }

    return Promise.resolve(new Response(null, { status: 404 }));
  });

  vi.stubGlobal('fetch', mockFetch);

  const openSseStream = (): void => {
    const next = pendingSse.shift();
    if (next !== undefined && next.signal?.aborted !== true) {
      next.resolve(createSseResponse(next.signal));
    }
  };

  return {
    createBodies,
    patchRecords,
    setPatchHandler: (handler: () => Promise<Response>): void => {
      patchHandler = handler;
    },
    openSseStream,
  };
}

async function bootAppAndStart(options: { initialDiscoverable?: boolean } = {}): Promise<{
  root: HTMLElement;
  harness: FetchHarnessType;
}> {
  const harness = installSessionFetchHarness();
  const root = document.getElementById('app');
  if (root === null) {
    throw new Error('Expected #app root element');
  }
  await import('../src/main.js');

  if (options.initialDiscoverable === false) {
    const startToggle = findCheckboxByLabel(root, 'Visible to nearby devices');
    startToggle.click();
  }

  findButtonByText(root, 'Start sharing').click();
  await flushMicrotasks();

  expect(root.querySelector('.code')?.textContent).toBe('ABCDEF');
  return { root, harness };
}

describe('session visibility toggle', (): void => {
  beforeEach((): void => {
    vi.resetModules();
    vi.stubGlobal('__AIRSONG_TEST_TONE__', true);
    const fakeTrack = {
      kind: 'audio',
      stop: vi.fn<() => void>(),
      addEventListener: vi.fn<() => void>(),
    } as unknown as MediaStreamTrack;
    const fakeStream = {
      getVideoTracks: (): MediaStreamTrack[] => [],
      getAudioTracks: (): MediaStreamTrack[] => [fakeTrack],
      getTracks: (): MediaStreamTrack[] => [fakeTrack],
    } as unknown as MediaStream;
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      writable: true,
      value: {
        getDisplayMedia: vi.fn<() => Promise<MediaStream>>().mockResolvedValue(fakeStream),
      },
    });
    vi.stubGlobal('RTCPeerConnection', vi.fn<() => void>());

    const root = document.createElement('main');
    root.id = 'app';
    document.body.replaceChildren(root);
  });

  afterEach((): void => {
    if (originalMediaDevices === undefined) {
      Reflect.deleteProperty(navigator, 'mediaDevices');
    } else {
      Object.defineProperty(navigator, 'mediaDevices', originalMediaDevices);
    }
    document.body.replaceChildren();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('shows the Visible to nearby devices toggle on sharing screen with initial value', async (): Promise<void> => {
    const { root, harness } = await bootAppAndStart({ initialDiscoverable: false });

    expect(harness.createBodies).toEqual([expect.objectContaining({ discoverable: false })]);
    const sharingToggle = findCheckboxByLabel(root, 'Visible to nearby devices');
    expect(sharingToggle.checked).toBe(false);

    findButtonByText(root, 'Stop').click();
    await flushMicrotasks();
  });

  it('sends PATCH with Bearer token when toggled during sharing and keeps state on 204', async (): Promise<void> => {
    const { root, harness } = await bootAppAndStart({ initialDiscoverable: true });

    const toggle = findCheckboxByLabel(root, 'Visible to nearby devices');
    expect(toggle.checked).toBe(true);

    toggle.click();
    await flushMicrotasks();

    expect(harness.patchRecords).toHaveLength(1);
    const firstPatch = harness.patchRecords[0];
    expect(firstPatch?.url).toBe('/api/sessions/sess-1');
    expect(firstPatch?.authorization).toBe('Bearer tok-secret');
    expect(firstPatch?.contentType).toContain('application/json');
    expect(firstPatch?.body).toEqual({ discoverable: false });
    expect(findCheckboxByLabel(root, 'Visible to nearby devices').checked).toBe(false);
    expect(root.querySelector('.error, [role="alert"]')).toBeNull();

    // Ensure state survives a subsequent sharing-screen re-render (e.g. SSE opening).
    harness.openSseStream();
    await flushMicrotasks();
    expect(root.querySelector('.status')?.textContent).toBe('Live');
    expect(findCheckboxByLabel(root, 'Visible to nearby devices').checked).toBe(false);

    findCheckboxByLabel(root, 'Visible to nearby devices').click();
    await flushMicrotasks();

    expect(harness.patchRecords).toHaveLength(2);
    expect(harness.patchRecords[1]?.body).toEqual({ discoverable: true });
    expect(findCheckboxByLabel(root, 'Visible to nearby devices').checked).toBe(true);

    findButtonByText(root, 'Stop').click();
    await flushMicrotasks();
  });

  it('reverts toggle to true and shows a specific error when PATCH fails with 500 or error', async (): Promise<void> => {
    const { root, harness } = await bootAppAndStart({ initialDiscoverable: true });

    harness.setPatchHandler((): Promise<Response> =>
      Promise.resolve(
        new Response(JSON.stringify({ code: ErrorCodeEnum.INTERNAL_ERROR, message: 'Server error' }), {
          status: 500,
          headers: { 'content-type': 'application/json' },
        }),
      ),
    );

    findCheckboxByLabel(root, 'Visible to nearby devices').click();
    await flushMicrotasks();

    expect(harness.patchRecords).toHaveLength(1);
    expect(harness.patchRecords[0]?.body).toEqual({ discoverable: false });
    assertSharingErrorAndRevertedToggle(root, true);

    harness.setPatchHandler((): Promise<Response> => Promise.reject(new Error('Network down')));
    findCheckboxByLabel(root, 'Visible to nearby devices').click();
    await flushMicrotasks();

    expect(harness.patchRecords).toHaveLength(2);
    expect(harness.patchRecords[1]?.body).toEqual({ discoverable: false });
    assertSharingErrorAndRevertedToggle(root, true);

    // A subsequent succeeding update clears the error and applies the new state.
    harness.setPatchHandler((): Promise<Response> => Promise.resolve(new Response(null, { status: 204 })));
    findCheckboxByLabel(root, 'Visible to nearby devices').click();
    await flushMicrotasks();

    expect(root.querySelector('.code')?.textContent).toBe('ABCDEF');
    expect(findCheckboxByLabel(root, 'Visible to nearby devices').checked).toBe(false);
    expect(root.querySelector('.error, [role="alert"]')).toBeNull();

    findButtonByText(root, 'Stop').click();
    await flushMicrotasks();
  });

  it('reverts toggle to false and shows a specific error when enabling visibility fails', async (): Promise<void> => {
    const { root, harness } = await bootAppAndStart({ initialDiscoverable: false });

    harness.setPatchHandler((): Promise<Response> => Promise.resolve(new Response(null, { status: 500 })));

    findCheckboxByLabel(root, 'Visible to nearby devices').click();
    await flushMicrotasks();

    expect(harness.patchRecords).toHaveLength(1);
    expect(harness.patchRecords[0]?.body).toEqual({ discoverable: true });
    assertSharingErrorAndRevertedToggle(root, false);

    findButtonByText(root, 'Stop').click();
    await flushMicrotasks();
  });

  it('keeps the chosen checkbox value across a re-render while PATCH is pending', async (): Promise<void> => {
    const { root, harness } = await bootAppAndStart({ initialDiscoverable: true });
    const patchDeferred = createDeferred<Response>();
    harness.setPatchHandler((): Promise<Response> => patchDeferred.promise);

    const toggle = findCheckboxByLabel(root, 'Visible to nearby devices');
    toggle.click();
    expect(toggle.checked).toBe(false);

    // Trigger a sharing-screen re-render while the PATCH is still in flight.
    harness.openSseStream();
    await flushMicrotasks();

    expect(root.querySelector('.status')?.textContent).toBe('Live');
    expect(findCheckboxByLabel(root, 'Visible to nearby devices').checked).toBe(false);
    expect(root.querySelector('.error, [role="alert"]')).toBeNull();

    patchDeferred.resolve(new Response(null, { status: 204 }));
    await flushMicrotasks();

    expect(findCheckboxByLabel(root, 'Visible to nearby devices').checked).toBe(false);
    expect(root.querySelector('.error, [role="alert"]')).toBeNull();

    findButtonByText(root, 'Stop').click();
    await flushMicrotasks();
  });
});
