import { vi, type Mock } from 'vitest';

export type FakeObjectUrlsHandleType = {
  created: Map<string, Blob | MediaSource>;
  revoked: string[];
  getBlob: (url: string) => Blob | undefined;
  restore: () => void;
};

export type FakeMediaSessionOptionsType = {
  unsupportedActions?: MediaSessionAction[];
  positionStateError?: Error;
};

export type FakeMediaSessionHandleType = {
  metadata: MediaMetadata | null;
  playbackState: MediaSessionPlaybackState;
  setActionHandlerSpy: Mock<(action: MediaSessionAction, handler: MediaSessionActionHandler | null) => void>;
  setPositionStateSpy: Mock<(state?: MediaPositionState) => void>;
  triggerAction: (action: MediaSessionAction) => void;
  restore: () => void;
};

export type FakeWakeLockSentinelType = {
  readonly released: boolean;
  release: Mock<() => Promise<void>>;
};

export type FakeWakeLockHandleType = {
  requestSpy: Mock<() => Promise<WakeLockSentinel>>;
  sentinels: FakeWakeLockSentinelType[];
  activeCount: () => number;
  restore: () => void;
};

export type FakeVisibilityHandleType = {
  setVisibility: (state: DocumentVisibilityState, emitEvent?: boolean) => void;
  restore: () => void;
};

export type RecordedFetchRequestType = {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string | null;
  signal: AbortSignal | undefined;
};

export type ReceiverFetchHandlerType = (request: RecordedFetchRequestType) => Promise<Response>;

export type ReceiverFetchHandleType = {
  requests: RecordedFetchRequestType[];
  mockFetch: Mock<typeof fetch>;
  restore: () => void;
};

export function installFakeObjectUrls(): FakeObjectUrlsHandleType {
  const originalCreate = Object.getOwnPropertyDescriptor(URL, 'createObjectURL');
  const originalRevoke = Object.getOwnPropertyDescriptor(URL, 'revokeObjectURL');
  const created = new Map<string, Blob | MediaSource>();
  const revoked: string[] = [];
  let counter = 0;

  Object.defineProperty(URL, 'createObjectURL', {
    configurable: true,
    writable: true,
    value: vi.fn<(obj: Blob | MediaSource) => string>((obj: Blob | MediaSource): string => {
      counter += 1;
      const url = `blob:https://airsong.test/${String(counter)}`;
      created.set(url, obj);
      return url;
    }),
  });

  Object.defineProperty(URL, 'revokeObjectURL', {
    configurable: true,
    writable: true,
    value: vi.fn<(url: string) => void>((url: string): void => {
      revoked.push(url);
    }),
  });

  const restoreDescriptor = (key: string, descriptor: PropertyDescriptor | undefined): void => {
    if (descriptor === undefined) {
      Reflect.deleteProperty(URL, key);
    } else {
      Object.defineProperty(URL, key, descriptor);
    }
  };

  return {
    created,
    revoked,
    getBlob: (url: string): Blob | undefined => {
      const entry = created.get(url);
      return entry instanceof Blob ? entry : undefined;
    },
    restore: (): void => {
      restoreDescriptor('createObjectURL', originalCreate);
      restoreDescriptor('revokeObjectURL', originalRevoke);
    },
  };
}

export function installFakeMediaSession(options: FakeMediaSessionOptionsType = {}): FakeMediaSessionHandleType {
  const originalMediaSession = Object.getOwnPropertyDescriptor(navigator, 'mediaSession');
  const originalMediaMetadata = Object.getOwnPropertyDescriptor(globalThis, 'MediaMetadata');
  const unsupported = new Set<MediaSessionAction>(options.unsupportedActions ?? []);
  const handlers = new Map<MediaSessionAction, MediaSessionActionHandler | null>();

  let currentMetadata: MediaMetadata | null = null;
  let currentPlaybackState: MediaSessionPlaybackState = 'none';

  class FakeMediaMetadata {
    public title: string;

    public artist: string;

    public album: string;

    public artwork: MediaImage[];

    public constructor(init: MediaMetadataInit = {}) {
      this.title = init.title ?? '';
      this.artist = init.artist ?? '';
      this.album = init.album ?? '';
      this.artwork = init.artwork ? init.artwork.map((item): MediaImage => ({ ...item })) : [];
    }
  }

  Object.defineProperty(globalThis, 'MediaMetadata', {
    configurable: true,
    writable: true,
    value: FakeMediaMetadata,
  });

  const setActionHandlerSpy = vi.fn<(action: MediaSessionAction, handler: MediaSessionActionHandler | null) => void>(
    (action: MediaSessionAction, handler: MediaSessionActionHandler | null): void => {
      if (unsupported.has(action)) {
        throw new TypeError(`Unsupported media session action: ${action}`);
      }
      handlers.set(action, handler);
    },
  );

  const setPositionStateSpy = vi.fn<(state?: MediaPositionState) => void>((): void => {
    if (options.positionStateError !== undefined) {
      throw options.positionStateError;
    }
  });

  const fakeSession = {
    get metadata(): MediaMetadata | null {
      return currentMetadata;
    },
    set metadata(value: MediaMetadata | null) {
      currentMetadata = value;
    },
    get playbackState(): MediaSessionPlaybackState {
      return currentPlaybackState;
    },
    set playbackState(value: MediaSessionPlaybackState) {
      currentPlaybackState = value;
    },
    setActionHandler: setActionHandlerSpy,
    setPositionState: setPositionStateSpy,
  };

  Object.defineProperty(navigator, 'mediaSession', {
    configurable: true,
    writable: true,
    value: fakeSession,
  });

  return {
    get metadata(): MediaMetadata | null {
      return currentMetadata;
    },
    get playbackState(): MediaSessionPlaybackState {
      return currentPlaybackState;
    },
    setActionHandlerSpy,
    setPositionStateSpy,
    triggerAction: (action: MediaSessionAction): void => {
      const handler = handlers.get(action);
      if (handler !== undefined && handler !== null) {
        handler({ action });
      }
    },
    restore: (): void => {
      if (originalMediaSession === undefined) {
        Reflect.deleteProperty(navigator, 'mediaSession');
      } else {
        Object.defineProperty(navigator, 'mediaSession', originalMediaSession);
      }
      if (originalMediaMetadata === undefined) {
        Reflect.deleteProperty(globalThis, 'MediaMetadata');
      } else {
        Object.defineProperty(globalThis, 'MediaMetadata', originalMediaMetadata);
      }
    },
  };
}

export function installFakeWakeLock(): FakeWakeLockHandleType {
  const originalWakeLock = Object.getOwnPropertyDescriptor(navigator, 'wakeLock');
  const sentinels: { released: boolean; release: Mock<() => Promise<void>> }[] = [];

  const requestSpy = vi.fn<() => Promise<WakeLockSentinel>>((): Promise<WakeLockSentinel> => {
    const events = new EventTarget();
    const state = {
      released: false,
      release: vi.fn<() => Promise<void>>(),
    };
    state.release.mockImplementation((): Promise<void> => {
      if (!state.released) {
        state.released = true;
        events.dispatchEvent(new Event('release'));
      }
      return Promise.resolve();
    });
    sentinels.push(state);

    const sentinel = {
      get released(): boolean {
        return state.released;
      },
      type: 'screen' as WakeLockType,
      release: state.release,
      addEventListener: events.addEventListener.bind(events),
      removeEventListener: events.removeEventListener.bind(events),
      dispatchEvent: events.dispatchEvent.bind(events),
      onrelease: null,
    } as unknown as WakeLockSentinel;
    return Promise.resolve(sentinel);
  });

  Object.defineProperty(navigator, 'wakeLock', {
    configurable: true,
    writable: true,
    value: { request: requestSpy },
  });

  return {
    requestSpy,
    sentinels,
    activeCount: (): number => sentinels.filter((sentinel): boolean => !sentinel.released).length,
    restore: (): void => {
      if (originalWakeLock === undefined) {
        Reflect.deleteProperty(navigator, 'wakeLock');
      } else {
        Object.defineProperty(navigator, 'wakeLock', originalWakeLock);
      }
    },
  };
}

export function installFakeVisibility(): FakeVisibilityHandleType {
  const originalVisibility = Object.getOwnPropertyDescriptor(document, 'visibilityState');
  let current: DocumentVisibilityState = 'visible';

  Object.defineProperty(document, 'visibilityState', {
    configurable: true,
    get: (): DocumentVisibilityState => current,
  });

  return {
    setVisibility: (state: DocumentVisibilityState, emitEvent = true): void => {
      current = state;
      if (emitEvent) {
        document.dispatchEvent(new Event('visibilitychange'));
      }
    },
    restore: (): void => {
      if (originalVisibility === undefined) {
        Reflect.deleteProperty(document, 'visibilityState');
      } else {
        Object.defineProperty(document, 'visibilityState', originalVisibility);
      }
    },
  };
}

function getRequestUrl(input: RequestInfo | URL): string {
  if (typeof input === 'string') {
    return input;
  }
  return 'href' in input ? input.href : input.url;
}

function normalizeHeaders(headers: HeadersInit | undefined): Record<string, string> {
  const result: Record<string, string> = {};
  if (headers === undefined) {
    return result;
  }
  new Headers(headers).forEach((value, key): void => {
    result[key.toLowerCase()] = value;
  });
  return result;
}

export function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

export function sdpResponse(answerSdp: string, location: string): Response {
  return new Response(answerSdp, {
    status: 201,
    headers: {
      'content-type': 'application/sdp',
      'location': location,
    },
  });
}

export function installReceiverFetch(handler: ReceiverFetchHandlerType): ReceiverFetchHandleType {
  const originalFetch = Object.getOwnPropertyDescriptor(globalThis, 'fetch');
  const requests: RecordedFetchRequestType[] = [];

  const mockFetch = vi.fn<typeof fetch>((input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const recorded: RecordedFetchRequestType = {
      url: getRequestUrl(input),
      method: (init?.method ?? 'GET').toUpperCase(),
      headers: normalizeHeaders(init?.headers),
      body: typeof init?.body === 'string' ? init.body : null,
      signal: init?.signal ?? undefined,
    };
    requests.push(recorded);
    return handler(recorded);
  });

  vi.stubGlobal('fetch', mockFetch);

  return {
    requests,
    mockFetch,
    restore: (): void => {
      if (originalFetch === undefined) {
        Reflect.deleteProperty(globalThis, 'fetch');
      } else {
        Object.defineProperty(globalThis, 'fetch', originalFetch);
      }
    },
  };
}
