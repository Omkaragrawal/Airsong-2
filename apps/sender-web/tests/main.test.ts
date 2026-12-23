import { type CreateSessionResponseType } from '@airsong/protocol';
import { TransportStateEnum, ViewerStateEnum } from '@airsong/sender-core';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';

import {
  SharePhaseEnum,
  type ShareListenerType,
  type ShareStateType,
  type SharingControllerType,
} from '../src/sharing.js';

type DeferredType<ValueType> = {
  promise: Promise<ValueType>;
  resolve: (value: ValueType) => void;
  reject: (reason?: unknown) => void;
};

type MountedAppType = {
  root: HTMLElement;
  emitState: (partial: Partial<ShareStateType>) => void;
};

type RealMountOptionsType = {
  sessionCode?: string;
  getDisplayMedia?: () => Promise<MediaStream>;
};

type RealMountedAppType = {
  root: HTMLElement;
  audioTrackStop: Mock<() => void>;
  createFakeStream: () => MediaStream;
};

const { mockCreateSharingController } = vi.hoisted(
  (): { mockCreateSharingController: Mock<() => SharingControllerType> } => ({
    mockCreateSharingController: vi.fn<() => SharingControllerType>(),
  }),
);

vi.mock('../src/sharing.js', async (): Promise<typeof import('../src/sharing.js')> => {
  const actual = await vi.importActual<typeof import('../src/sharing.js')>('../src/sharing.js');
  return {
    ...actual,
    createSharingController: mockCreateSharingController,
  };
});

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

async function mountMainWithRealController(options: RealMountOptionsType = {}): Promise<RealMountedAppType> {
  const actual = await vi.importActual<typeof import('../src/sharing.js')>('../src/sharing.js');
  mockCreateSharingController.mockImplementation((): SharingControllerType => actual.createSharingController());

  const audioTrackStop = vi.fn<() => void>();
  const fakeTrack = {
    kind: 'audio',
    stop: audioTrackStop,
    addEventListener: vi.fn<() => void>(),
  } as unknown as MediaStreamTrack;
  const createFakeStream = (): MediaStream =>
    ({
      getVideoTracks: (): MediaStreamTrack[] => [],
      getAudioTracks: (): MediaStreamTrack[] => [fakeTrack],
      getTracks: (): MediaStreamTrack[] => [fakeTrack],
    }) as unknown as MediaStream;

  const getDisplayMedia = options.getDisplayMedia ?? ((): Promise<MediaStream> => Promise.resolve(createFakeStream()));
  Object.defineProperty(navigator, 'mediaDevices', {
    configurable: true,
    writable: true,
    value: {
      getDisplayMedia: vi.fn<() => Promise<MediaStream>>(getDisplayMedia),
    },
  });
  vi.stubGlobal('RTCPeerConnection', vi.fn<() => void>());

  const sessionCode = options.sessionCode ?? 'ABCDEF';
  const mockFetch = vi.fn<typeof fetch>((input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = getRequestUrl(input);
    const method = (init?.method ?? 'GET').toUpperCase();
    if (method === 'POST' && url === '/api/sessions') {
      const created: CreateSessionResponseType = {
        sessionId: 'sess-1',
        code: sessionCode,
        senderToken: 'tok-1',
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
      return Promise.resolve(createSseResponse(init?.signal ?? undefined));
    }
    if (method === 'DELETE' && url === '/api/sessions/sess-1') {
      return Promise.resolve(new Response(null, { status: 204 }));
    }
    return Promise.resolve(new Response(null, { status: 404 }));
  });
  vi.stubGlobal('fetch', mockFetch);

  const root = document.getElementById('app');
  if (root === null) {
    throw new Error('Expected #app root element');
  }
  await import('../src/main.js');

  return { root, audioTrackStop, createFakeStream };
}

async function mountMainApp(): Promise<MountedAppType> {
  const actual = await vi.importActual<typeof import('../src/sharing.js')>('../src/sharing.js');
  const baseController = actual.createSharingController();
  let currentState = baseController.getState();
  const listeners = new Set<ShareListenerType>();

  mockCreateSharingController.mockReturnValue({
    ...baseController,
    getState: (): ShareStateType => currentState,
    subscribe: (listener: ShareListenerType): (() => void) => {
      listeners.add(listener);
      listener(currentState);
      return (): void => {
        listeners.delete(listener);
      };
    },
    start: vi.fn<(name: string) => Promise<void>>().mockResolvedValue(undefined),
    stop: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
  });

  const root = document.getElementById('app');
  if (root === null) {
    throw new Error('Expected #app root element');
  }
  await import('../src/main.js');

  const emitState = (partial: Partial<ShareStateType>): void => {
    currentState = { ...currentState, ...partial };
    for (const listener of listeners) {
      listener(currentState);
    }
  };

  return { root, emitState };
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

describe('sender-web main UI', (): void => {
  beforeEach((): void => {
    vi.resetModules();
    vi.stubGlobal('__AIRSONG_TEST_TONE__', true);
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      writable: true,
      value: { getDisplayMedia: vi.fn<() => Promise<MediaStream>>() },
    });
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

  it('renders the QR SVG into DOM nodes without using innerHTML', async (): Promise<void> => {
    const innerHtmlSetterSpy = vi.spyOn(Element.prototype, 'innerHTML', 'set');
    const { root, emitState } = await mountMainApp();

    emitState({
      phase: SharePhaseEnum.SHARING,
      code: 'ABCDEF',
      transportState: TransportStateEnum.CONNECTED,
    });

    expect(innerHtmlSetterSpy).not.toHaveBeenCalled();
    expect(root.querySelector('.code')?.textContent).toBe('ABCDEF');
    expect(root.querySelector('.url')?.textContent).toBe(`${window.location.origin}/r/ABCDEF`);

    const svgEl = root.querySelector('.qr svg');
    expect(svgEl).not.toBeNull();
    expect(svgEl?.namespaceURI).toBe('http://www.w3.org/2000/svg');
    expect(svgEl?.querySelector('path')).not.toBeNull();
  });

  it('shows an error and never renders code, URL, or QR when code fails isCode', async (): Promise<void> => {
    const { root, emitState } = await mountMainApp();

    for (const invalidCode of ['BAD001', '<img src=x onerror=alert(1)>']) {
      emitState({
        phase: SharePhaseEnum.SHARING,
        code: invalidCode,
        transportState: TransportStateEnum.CONNECTED,
      });

      expect(root.querySelector('.code')).toBeNull();
      expect(root.querySelector('.qr')).toBeNull();
      expect(root.querySelector('svg')).toBeNull();
      expect(root.querySelector('.url')).toBeNull();
      expect(root.querySelector('img')).toBeNull();
      expect(root.textContent).not.toContain(invalidCode);

      const errorEl = root.querySelector('.error, [role="alert"]');
      expect(errorEl).not.toBeNull();
      expect((errorEl?.textContent ?? '').trim().length).toBeGreaterThan(0);
    }
  });

  it('preserves focus on the Stop button across transport state re-renders', async (): Promise<void> => {
    const { root, emitState } = await mountMainApp();

    emitState({
      phase: SharePhaseEnum.SHARING,
      code: 'ABCDEF',
      transportState: TransportStateEnum.CONNECTING,
      viewers: [],
    });

    const initialStop = findButtonByText(root, 'Stop');
    initialStop.focus();
    expect(document.activeElement).toBe(initialStop);

    emitState({ transportState: TransportStateEnum.CONNECTED });
    expect(root.querySelector('.status')?.textContent).toBe('Live');
    expect(document.activeElement).toBe(findButtonByText(root, 'Stop'));

    emitState({ transportState: TransportStateEnum.RECONNECTING });
    expect(root.querySelector('.status')?.textContent).toBe('Reconnecting…');
    expect(document.activeElement).toBe(findButtonByText(root, 'Stop'));
  });

  it('preserves focus on the Stop button when listeners join and update state', async (): Promise<void> => {
    const { root, emitState } = await mountMainApp();

    emitState({
      phase: SharePhaseEnum.SHARING,
      code: 'ABCDEF',
      transportState: TransportStateEnum.CONNECTED,
      viewers: [],
    });

    const stopButton = findButtonByText(root, 'Stop');
    stopButton.focus();
    expect(document.activeElement).toBe(stopButton);

    emitState({
      viewers: [{ id: 'v1', name: 'Living Room TV', state: ViewerStateEnum.CONNECTING }],
    });
    expect(root.textContent).toContain('Listeners (1)');
    expect(root.textContent).toContain('Living Room TV');
    expect(document.activeElement).toBe(findButtonByText(root, 'Stop'));

    emitState({
      viewers: [{ id: 'v1', name: 'Living Room TV', state: ViewerStateEnum.CONNECTED }],
    });
    expect(root.textContent).toContain('Living Room TV — connected');
    expect(document.activeElement).toBe(findButtonByText(root, 'Stop'));
  });

  it('preserves focus on the visibility toggle across transport and listener re-renders', async (): Promise<void> => {
    const { root, emitState } = await mountMainApp();

    emitState({
      phase: SharePhaseEnum.SHARING,
      code: 'ABCDEF',
      transportState: TransportStateEnum.CONNECTING,
      viewers: [],
    });

    const toggle = findCheckboxByLabel(root, 'Visible to nearby devices');
    toggle.focus();
    expect(document.activeElement).toBe(toggle);

    emitState({
      transportState: TransportStateEnum.CONNECTED,
      viewers: [{ id: 'v1', name: 'Kitchen Speaker', state: ViewerStateEnum.CONNECTED }],
    });

    expect(root.textContent).toContain('Listeners (1)');
    expect(document.activeElement).toBe(findCheckboxByLabel(root, 'Visible to nearby devices'));
  });

  it('shows Stop on invalid-code error screen that stops audio and returns to start', async (): Promise<void> => {
    const { root, audioTrackStop } = await mountMainWithRealController({ sessionCode: 'BAD001' });

    findButtonByText(root, 'Start sharing').click();
    await flushMicrotasks();

    expect(root.querySelector('.code')).toBeNull();
    expect(root.querySelector('.error, [role="alert"]')).not.toBeNull();

    const stopButton = findButtonByText(root, 'Stop');
    stopButton.click();
    await flushMicrotasks();

    expect(audioTrackStop).toHaveBeenCalledTimes(1);
    expect(findButtonByText(root, 'Start sharing').textContent).toBe('Start sharing');
    expect(root.querySelector('.error, [role="alert"]')).toBeNull();
  });

  it('moves focus to the h1 heading when Stop is focused and clicked', async (): Promise<void> => {
    const { root } = await mountMainWithRealController({ sessionCode: 'ABCDEF' });

    findButtonByText(root, 'Start sharing').click();
    await flushMicrotasks();

    const stopButton = findButtonByText(root, 'Stop');
    stopButton.focus();
    expect(document.activeElement).toBe(stopButton);

    stopButton.click();
    await flushMicrotasks();

    expect(findButtonByText(root, 'Start sharing').textContent).toBe('Start sharing');
    const heading = root.querySelector('h1');
    expect(heading).not.toBeNull();
    expect(heading?.getAttribute('tabindex')).toBe('-1');
    expect(document.activeElement).toBe(heading);
  });

  it('moves focus to the h1 heading when Start sharing is focused and clicked', async (): Promise<void> => {
    const captureDeferred = createDeferred<MediaStream>();
    const { root, createFakeStream } = await mountMainWithRealController({
      sessionCode: 'ABCDEF',
      getDisplayMedia: (): Promise<MediaStream> => captureDeferred.promise,
    });

    const startButton = findButtonByText(root, 'Start sharing');
    startButton.focus();
    expect(document.activeElement).toBe(startButton);

    startButton.click();
    await flushMicrotasks();

    expect(findButtonByText(root, 'Starting…').disabled).toBe(true);
    const startingHeading = root.querySelector('h1');
    expect(startingHeading).not.toBeNull();
    expect(startingHeading?.getAttribute('tabindex')).toBe('-1');
    expect(document.activeElement).toBe(startingHeading);

    captureDeferred.resolve(createFakeStream());
    await flushMicrotasks();

    expect(root.querySelector('.code')?.textContent).toBe('ABCDEF');
    const sharingHeading = root.querySelector('h1');
    expect(sharingHeading).not.toBeNull();
    expect(sharingHeading?.getAttribute('tabindex')).toBe('-1');
    expect(document.activeElement).toBe(sharingHeading);

    findButtonByText(root, 'Stop').click();
    await flushMicrotasks();
  });

  it('moves focus to the h1 heading when Start sharing is focused and start fails', async (): Promise<void> => {
    const captureDeferred = createDeferred<MediaStream>();
    const { root } = await mountMainWithRealController({
      getDisplayMedia: (): Promise<MediaStream> => captureDeferred.promise,
    });

    const startButton = findButtonByText(root, 'Start sharing');
    startButton.focus();
    expect(document.activeElement).toBe(startButton);

    startButton.click();
    await flushMicrotasks();

    captureDeferred.reject(new Error('Permission denied'));
    await flushMicrotasks();

    expect(root.querySelector('.error, [role="alert"]')).not.toBeNull();
    const heading = root.querySelector('h1');
    expect(heading).not.toBeNull();
    expect(heading?.getAttribute('tabindex')).toBe('-1');
    expect(document.activeElement).toBe(heading);
  });

  it('does not move focus on re-render when nothing in the app has focus', async (): Promise<void> => {
    const { root, emitState } = await mountMainApp();

    expect(document.activeElement).toBe(document.body);

    emitState({
      phase: SharePhaseEnum.SHARING,
      code: 'ABCDEF',
      transportState: TransportStateEnum.CONNECTING,
    });
    expect(document.activeElement).toBe(document.body);

    emitState({ transportState: TransportStateEnum.CONNECTED });
    expect(document.activeElement).toBe(document.body);

    emitState({ phase: SharePhaseEnum.IDLE, code: null, transportState: null });
    expect(document.activeElement).toBe(document.body);

    const outsideButton = document.createElement('button');
    outsideButton.textContent = 'Outside';
    document.body.append(outsideButton);
    outsideButton.focus();
    expect(document.activeElement).toBe(outsideButton);

    emitState({
      phase: SharePhaseEnum.SHARING,
      code: 'ABCDEF',
      transportState: TransportStateEnum.CONNECTED,
    });
    expect(root.querySelector('.code')?.textContent).toBe('ABCDEF');
    expect(document.activeElement).toBe(outsideButton);
  });

  it('preserves typed device name in the name field on error screen when start fails', async (): Promise<void> => {
    const { root } = await mountMainWithRealController({
      getDisplayMedia: (): Promise<MediaStream> => Promise.reject(new Error('Permission denied')),
    });

    const nameInput = root.querySelector<HTMLInputElement>('input[type="text"]');
    if (nameInput === null) {
      throw new Error('Expected device name input');
    }
    nameInput.value = 'Living Room PC';
    nameInput.dispatchEvent(new Event('input', { bubbles: true }));

    findButtonByText(root, 'Start sharing').click();
    await flushMicrotasks();

    expect(root.querySelector('.error, [role="alert"]')).not.toBeNull();
    const errorNameInput = root.querySelector<HTMLInputElement>('input[type="text"]');
    expect(errorNameInput?.value).toBe('Living Room PC');
  });

  it('disables device name while STARTING, keeps visibility enabled, re-enables on error', async (): Promise<void> => {
    const captureDeferred = createDeferred<MediaStream>();
    const { root } = await mountMainWithRealController({
      getDisplayMedia: (): Promise<MediaStream> => captureDeferred.promise,
    });

    const initialNameInput = root.querySelector<HTMLInputElement>('input[type="text"]');
    if (initialNameInput === null) {
      throw new Error('Expected device name input');
    }
    expect(initialNameInput.disabled).toBe(false);

    findButtonByText(root, 'Start sharing').click();
    await flushMicrotasks();

    expect(findButtonByText(root, 'Starting…').disabled).toBe(true);
    const startingNameInput = root.querySelector<HTMLInputElement>('input[type="text"]');
    if (startingNameInput === null) {
      throw new Error('Expected device name input while STARTING');
    }
    expect(startingNameInput.disabled).toBe(true);
    expect(findCheckboxByLabel(root, 'Visible to nearby devices').disabled).toBe(false);

    captureDeferred.reject(new Error('Permission denied'));
    await flushMicrotasks();

    expect(root.querySelector('.error, [role="alert"]')).not.toBeNull();
    const errorNameInput = root.querySelector<HTMLInputElement>('input[type="text"]');
    if (errorNameInput === null) {
      throw new Error('Expected device name input after failed start');
    }
    expect(errorNameInput.disabled).toBe(false);
  });
});
