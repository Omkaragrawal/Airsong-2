import { type CreateSessionResponseType, NAME_MAX_LENGTH, nameSchema } from '@airsong/protocol';
import {
  TransportStateEnum,
  type PeerConnectionType,
  type RtpSenderType,
  type SendParametersType,
  type TransceiverType,
} from '@airsong/sender-core';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';

import { SenderWebErrorEnum } from '../src/errors.js';
import { createSharingController, SharePhaseEnum, type ShareStateType } from '../src/sharing.js';

type DeferredType<ValueType> = {
  promise: Promise<ValueType>;
  resolve: (value: ValueType) => void;
  reject: (reason?: unknown) => void;
};

type FakeTrackType = {
  kind: 'audio' | 'video';
  stop: Mock<() => void>;
  addEventListener: Mock<(type: string, listener: () => void) => void>;
  track: MediaStreamTrack;
};

type FakeAudioInstanceType = {
  oscillatorStop: Mock<() => void>;
  contextClose: Mock<() => Promise<void>>;
  track: FakeTrackType;
};

type SseStreamHandleType = {
  response: Response;
  pushEvent: (event: string, data: unknown) => void;
  close: () => void;
};

type FetchHandlerType = (url: string, method: string, init: RequestInit | undefined) => Promise<Response>;

const FIXED_EXPIRES_AT = 1_800_000_000_000;
const VALID_OFFER_SDP = 'v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=rtpmap:111 opus/48000/2\r\n';
const VALID_ANSWER_SDP = 'v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=rtpmap:111 opus/48000/2\r\n';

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

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function createFakeTrack(kind: 'audio' | 'video'): FakeTrackType {
  const stop = vi.fn<() => void>();
  const addEventListener = vi.fn<(type: string, listener: () => void) => void>();
  const track = { kind, stop, addEventListener } as unknown as MediaStreamTrack;
  return { kind, stop, addEventListener, track };
}

function createFakeMediaStream(audioTrack: FakeTrackType): MediaStream {
  return {
    getVideoTracks: (): MediaStreamTrack[] => [],
    getAudioTracks: (): MediaStreamTrack[] => [audioTrack.track],
    getTracks: (): MediaStreamTrack[] => [audioTrack.track],
  } as unknown as MediaStream;
}

function createSseStream(signal?: AbortSignal): SseStreamHandleType {
  const encoder = new TextEncoder();
  let streamController: ReadableStreamDefaultController<Uint8Array> | null = null;
  let closed = false;

  const isClosed = (): boolean => closed;
  const getController = (): ReadableStreamDefaultController<Uint8Array> | null => streamController;

  const close = (): void => {
    if (isClosed()) {
      return;
    }
    closed = true;
    try {
      getController()?.close();
    } catch {
      // Stream may already be closed or errored.
    }
  };

  const stream = new ReadableStream<Uint8Array>({
    start(controller): void {
      streamController = controller;
    },
    cancel(): void {
      closed = true;
    },
  });

  signal?.addEventListener('abort', (): void => {
    if (!isClosed()) {
      closed = true;
      try {
        getController()?.error(new DOMException('Aborted', 'AbortError'));
      } catch {
        // Stream already closed.
      }
    }
  });

  const pushEvent = (event: string, data: unknown): void => {
    const controller = getController();
    if (isClosed() || controller === null) {
      return;
    }
    controller.enqueue(encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`));
  };

  const response = new Response(stream, {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  });
  return { response, pushEvent, close };
}

class FakePeerConnection implements PeerConnectionType {
  public readonly close: Mock<() => void>;

  private localDesc: { readonly sdp: string } | null;

  private readonly transceivers: TransceiverType[];

  public constructor() {
    this.close = vi.fn<() => void>();
    this.localDesc = null;
    const sender: RtpSenderType = {
      replaceTrack: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
      getParameters: (): SendParametersType => ({ encodings: [] }),
      setParameters: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
      getStats: () => Promise.resolve({ forEach: (): void => undefined }),
    };
    this.transceivers = [
      {
        direction: 'recvonly',
        receiver: { track: { kind: 'audio' } },
        sender,
      },
    ];
  }

  public get iceGatheringState(): string {
    return 'complete';
  }

  public get connectionState(): string {
    return 'connected';
  }

  public get localDescription(): { readonly sdp: string } | null {
    return this.localDesc;
  }

  public setRemoteDescription(): Promise<void> {
    return Promise.resolve();
  }

  public createAnswer(): Promise<{ sdp?: string }> {
    return Promise.resolve({ sdp: VALID_ANSWER_SDP });
  }

  public setLocalDescription(description: { type: 'answer'; sdp: string }): Promise<void> {
    this.localDesc = { sdp: description.sdp };
    return Promise.resolve();
  }

  public getTransceivers(): TransceiverType[] {
    return this.transceivers;
  }

  public addEventListener(): void {
    return undefined;
  }

  public removeEventListener(): void {
    return undefined;
  }
}

function installFakePeerConnections(): FakePeerConnection[] {
  const instances: FakePeerConnection[] = [];

  class TrackedPeerConnection extends FakePeerConnection {
    public constructor() {
      super();
      instances.push(this);
    }
  }

  vi.stubGlobal('RTCPeerConnection', TrackedPeerConnection);
  return instances;
}

function installFakeAudioContexts(emptyTracks = false): FakeAudioInstanceType[] {
  const instances: FakeAudioInstanceType[] = [];

  class FakeAudioContext {
    private readonly current: FakeAudioInstanceType;

    public constructor() {
      const fakeTrack = createFakeTrack('audio');
      this.current = {
        oscillatorStop: vi.fn<() => void>(),
        contextClose: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
        track: fakeTrack,
      };
      instances.push(this.current);
    }

    public createOscillator(): OscillatorNode {
      const stop = this.current.oscillatorStop;
      return {
        frequency: { value: 0 },
        connect: vi.fn<() => void>(),
        start: vi.fn<() => void>(),
        stop,
      } as unknown as OscillatorNode;
    }

    public createMediaStreamDestination(): MediaStreamAudioDestinationNode {
      const tracks = emptyTracks ? [] : [this.current.track.track];
      return {
        stream: {
          getAudioTracks: (): MediaStreamTrack[] => tracks,
        } as unknown as MediaStream,
      } as unknown as MediaStreamAudioDestinationNode;
    }

    public close(): Promise<void> {
      return this.current.contextClose();
    }
  }

  vi.stubGlobal('AudioContext', FakeAudioContext);
  return instances;
}

function installFetchRouter(handler: FetchHandlerType): void {
  const mockFetch = vi.fn<typeof fetch>((input: RequestInfo | URL, init?: RequestInit): Promise<Response> =>
    handler(getRequestUrl(input), (init?.method ?? 'GET').toUpperCase(), init),
  );
  vi.stubGlobal('fetch', mockFetch);
}

function setGetDisplayMedia(fn: () => Promise<MediaStream>): void {
  Object.defineProperty(navigator, 'mediaDevices', {
    configurable: true,
    writable: true,
    value: { getDisplayMedia: vi.fn<() => Promise<MediaStream>>(fn) },
  });
}

describe('sharing controller', (): void => {
  beforeEach((): void => {
    vi.stubGlobal('__AIRSONG_TEST_TONE__', true);
  });

  afterEach((): void => {
    vi.useRealTimers();
    if (originalMediaDevices === undefined) {
      Reflect.deleteProperty(navigator, 'mediaDevices');
    } else {
      Object.defineProperty(navigator, 'mediaDevices', originalMediaDevices);
    }
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('stops oscillator and closes AudioContext when stop() ends a test-tone session', async (): Promise<void> => {
    const audioInstances = installFakeAudioContexts();
    installFakePeerConnections();

    installFetchRouter((url, method, init): Promise<Response> => {
      if (method === 'POST' && url === '/api/sessions') {
        const created: CreateSessionResponseType = {
          sessionId: 'sess-1',
          code: 'ABCDEF',
          senderToken: 'tok-1',
          expiresAt: FIXED_EXPIRES_AT,
        };
        return Promise.resolve(jsonResponse(201, created));
      }
      if (method === 'GET' && url === '/api/sessions/sess-1/events') {
        return Promise.resolve(createSseStream(init?.signal ?? undefined).response);
      }
      if (method === 'DELETE' && url === '/api/sessions/sess-1') {
        return Promise.resolve(new Response(null, { status: 204 }));
      }
      return Promise.resolve(new Response(null, { status: 404 }));
    });

    const controller = createSharingController();
    controller.setUseTestTone(true);
    await controller.start('Tone');
    await flushMicrotasks();

    const audio = audioInstances[0];
    if (audio === undefined) {
      throw new Error('Expected AudioContext to be created');
    }
    expect(audio.oscillatorStop).not.toHaveBeenCalled();
    expect(audio.contextClose).not.toHaveBeenCalled();

    await controller.stop();

    expect(audio.track.stop).toHaveBeenCalledTimes(1);
    expect(audio.oscillatorStop).toHaveBeenCalledTimes(1);
    expect(audio.contextClose).toHaveBeenCalledTimes(1);
  });

  it('stops oscillator and closes AudioContext when starting a test-tone session fails', async (): Promise<void> => {
    const audioInstances = installFakeAudioContexts();
    installFakePeerConnections();

    installFetchRouter((url, method): Promise<Response> => {
      if (method === 'POST' && url === '/api/sessions') {
        return Promise.resolve(new Response(null, { status: 500 }));
      }
      return Promise.resolve(new Response(null, { status: 404 }));
    });

    const controller = createSharingController();
    controller.setUseTestTone(true);
    await controller.start('Tone');

    const audio = audioInstances[0];
    if (audio === undefined) {
      throw new Error('Expected AudioContext to be created');
    }
    expect(controller.getState().phase).toBe(SharePhaseEnum.ERROR);
    expect(audio.track.stop).toHaveBeenCalledTimes(1);
    expect(audio.oscillatorStop).toHaveBeenCalledTimes(1);
    expect(audio.contextClose).toHaveBeenCalledTimes(1);
  });

  it('disposes test-tone graph and sets NO_AUDIO_TRACK when destination has no track', async (): Promise<void> => {
    const audioInstances = installFakeAudioContexts(true);
    installFakePeerConnections();

    const controller = createSharingController();
    controller.setUseTestTone(true);
    await controller.start('Tone');

    const audio = audioInstances[0];
    if (audio === undefined) {
      throw new Error('Expected AudioContext to be created');
    }
    expect(controller.getState().phase).toBe(SharePhaseEnum.ERROR);
    expect(controller.getState().errorKind).toBe(SenderWebErrorEnum.NO_AUDIO_TRACK);
    expect(audio.oscillatorStop).toHaveBeenCalledTimes(1);
    expect(audio.contextClose).toHaveBeenCalledTimes(1);
  });

  it('releases audio track and closes viewer sessions before awaiting server DELETE', async (): Promise<void> => {
    const audioTrack = createFakeTrack('audio');
    setGetDisplayMedia((): Promise<MediaStream> => Promise.resolve(createFakeMediaStream(audioTrack)));
    const peerConnections = installFakePeerConnections();
    const sseStreams: SseStreamHandleType[] = [];
    const deleteDeferred = createDeferred<Response>();
    let deleteCallCount = 0;

    installFetchRouter((url, method, init): Promise<Response> => {
      if (method === 'POST' && url === '/api/sessions') {
        const created: CreateSessionResponseType = {
          sessionId: 'sess-1',
          code: 'ABCDEF',
          senderToken: 'tok-1',
          expiresAt: FIXED_EXPIRES_AT,
        };
        return Promise.resolve(jsonResponse(201, created));
      }
      if (method === 'GET' && url === '/api/sessions/sess-1/events') {
        const sse = createSseStream(init?.signal ?? undefined);
        sseStreams.push(sse);
        return Promise.resolve(sse.response);
      }
      if (method === 'GET' && url === '/api/ice-servers') {
        return Promise.resolve(jsonResponse(200, { iceServers: [], ttl: 300 }));
      }
      if (method === 'POST' && url === '/api/sessions/sess-1/answers/v1') {
        return Promise.resolve(new Response(null, { status: 204 }));
      }
      if (method === 'DELETE' && url === '/api/sessions/sess-1') {
        deleteCallCount += 1;
        return deleteDeferred.promise;
      }
      return Promise.resolve(new Response(null, { status: 404 }));
    });

    const controller = createSharingController();
    await controller.start('Host');
    await flushMicrotasks();

    const sse = sseStreams[0];
    if (sse === undefined) {
      throw new Error('Expected SSE stream to open');
    }
    sse.pushEvent('OFFER', { viewerId: 'v1', sdp: VALID_OFFER_SDP, viewerName: 'TV' });
    await flushMicrotasks();

    const viewerPc = peerConnections[0];
    if (viewerPc === undefined) {
      throw new Error('Expected viewer PeerConnection');
    }

    const stopPromise = controller.stop();
    await flushMicrotasks();

    expect(deleteCallCount).toBe(1);
    expect(audioTrack.stop).toHaveBeenCalledTimes(1);
    expect(viewerPc.close).toHaveBeenCalledTimes(1);

    deleteDeferred.resolve(new Response(null, { status: 204 }));
    await stopPromise;
    expect(controller.getState().phase).toBe(SharePhaseEnum.IDLE);
  });

  it('disposes the test-tone oscillator and AudioContext before awaiting server DELETE', async (): Promise<void> => {
    const audioInstances = installFakeAudioContexts();
    installFakePeerConnections();
    const deleteDeferred = createDeferred<Response>();

    installFetchRouter((url, method, init): Promise<Response> => {
      if (method === 'POST' && url === '/api/sessions') {
        const created: CreateSessionResponseType = {
          sessionId: 'sess-1',
          code: 'ABCDEF',
          senderToken: 'tok-1',
          expiresAt: FIXED_EXPIRES_AT,
        };
        return Promise.resolve(jsonResponse(201, created));
      }
      if (method === 'GET' && url === '/api/sessions/sess-1/events') {
        return Promise.resolve(createSseStream(init?.signal ?? undefined).response);
      }
      if (method === 'DELETE' && url === '/api/sessions/sess-1') {
        return deleteDeferred.promise;
      }
      return Promise.resolve(new Response(null, { status: 404 }));
    });

    const controller = createSharingController();
    controller.setUseTestTone(true);
    await controller.start('Tone');
    await flushMicrotasks();

    const audio = audioInstances[0];
    if (audio === undefined) {
      throw new Error('Expected AudioContext to be created');
    }

    const stopPromise = controller.stop();
    await flushMicrotasks();

    expect(audio.track.stop).toHaveBeenCalledTimes(1);
    expect(audio.oscillatorStop).toHaveBeenCalledTimes(1);
    expect(audio.contextClose).toHaveBeenCalledTimes(1);

    deleteDeferred.resolve(new Response(null, { status: 204 }));
    await stopPromise;
  });

  it('keeps the sharing session and audio track active while transport is RECONNECTING', async (): Promise<void> => {
    vi.useFakeTimers();
    const audioTrack = createFakeTrack('audio');
    setGetDisplayMedia((): Promise<MediaStream> => Promise.resolve(createFakeMediaStream(audioTrack)));
    installFakePeerConnections();
    const sseStreams: SseStreamHandleType[] = [];

    installFetchRouter((url, method, init): Promise<Response> => {
      if (method === 'POST' && url === '/api/sessions') {
        const created: CreateSessionResponseType = {
          sessionId: 'sess-1',
          code: 'ABCDEF',
          senderToken: 'tok-1',
          expiresAt: FIXED_EXPIRES_AT,
        };
        return Promise.resolve(jsonResponse(201, created));
      }
      if (method === 'GET' && url === '/api/sessions/sess-1/events') {
        const sse = createSseStream(init?.signal ?? undefined);
        sseStreams.push(sse);
        return Promise.resolve(sse.response);
      }
      if (method === 'DELETE' && url === '/api/sessions/sess-1') {
        return Promise.resolve(new Response(null, { status: 204 }));
      }
      return Promise.resolve(new Response(null, { status: 404 }));
    });

    const controller = createSharingController();
    await controller.start('Host');
    await flushMicrotasks();

    expect(controller.getState().transportState).toBe(TransportStateEnum.CONNECTED);
    const firstSse = sseStreams[0];
    if (firstSse === undefined) {
      throw new Error('Expected SSE stream');
    }
    firstSse.close();
    await flushMicrotasks();

    const state = controller.getState();
    expect(state.transportState).toBe(TransportStateEnum.RECONNECTING);
    expect(state.phase).toBe(SharePhaseEnum.SHARING);
    expect(state.code).toBe('ABCDEF');
    expect(audioTrack.stop).not.toHaveBeenCalled();

    await controller.stop();
  });

  async function assertLeavesSharingAndRecoversOnStatus(status: 401 | 404): Promise<void> {
    vi.useFakeTimers();
    const track1 = createFakeTrack('audio');
    const track2 = createFakeTrack('audio');
    const tracks = [track1, track2];
    setGetDisplayMedia((): Promise<MediaStream> => {
      const next = tracks.shift();
      if (next === undefined) {
        return Promise.reject(new Error('No track stub left'));
      }
      return Promise.resolve(createFakeMediaStream(next));
    });
    const peerConnections = installFakePeerConnections();
    const sseStreams: SseStreamHandleType[] = [];
    let sessionCounter = 0;
    let eventsCallsForSess1 = 0;

    installFetchRouter((url, method, init): Promise<Response> => {
      if (method === 'POST' && url === '/api/sessions') {
        sessionCounter += 1;
        const created: CreateSessionResponseType =
          sessionCounter === 1
            ? { sessionId: 'sess-1', code: 'ABCDEF', senderToken: 'tok-1', expiresAt: FIXED_EXPIRES_AT }
            : { sessionId: 'sess-2', code: 'RCVR23', senderToken: 'tok-2', expiresAt: FIXED_EXPIRES_AT };
        return Promise.resolve(jsonResponse(201, created));
      }
      if (method === 'GET' && url === '/api/sessions/sess-1/events') {
        eventsCallsForSess1 += 1;
        if (eventsCallsForSess1 === 1) {
          const sse = createSseStream(init?.signal ?? undefined);
          sseStreams.push(sse);
          return Promise.resolve(sse.response);
        }
        return Promise.resolve(new Response(null, { status }));
      }
      if (method === 'GET' && url === '/api/sessions/sess-2/events') {
        const sse = createSseStream(init?.signal ?? undefined);
        sseStreams.push(sse);
        return Promise.resolve(sse.response);
      }
      if (method === 'GET' && url === '/api/ice-servers') {
        return Promise.resolve(jsonResponse(200, { iceServers: [], ttl: 300 }));
      }
      if (method === 'POST' && url === '/api/sessions/sess-1/answers/v1') {
        return Promise.resolve(new Response(null, { status: 204 }));
      }
      if (method === 'DELETE') {
        return Promise.resolve(new Response(null, { status: 204 }));
      }
      return Promise.resolve(new Response(null, { status: 404 }));
    });

    const controller = createSharingController();
    await controller.start('Host');
    await flushMicrotasks();

    const firstSse = sseStreams[0];
    if (firstSse === undefined) {
      throw new Error('Expected initial SSE stream');
    }
    firstSse.pushEvent('OFFER', { viewerId: 'v1', sdp: VALID_OFFER_SDP, viewerName: 'TV' });
    await flushMicrotasks();

    const viewerPc = peerConnections[0];
    if (viewerPc === undefined) {
      throw new Error('Expected viewer PeerConnection');
    }

    firstSse.close();
    await flushMicrotasks();
    expect(controller.getState().transportState).toBe(TransportStateEnum.RECONNECTING);

    await vi.advanceTimersByTimeAsync(1000);
    await flushMicrotasks();

    const goneState: ShareStateType = controller.getState();
    expect(goneState.transportState).toBe(TransportStateEnum.CLOSED);
    expect(goneState.phase).toBe(SharePhaseEnum.ERROR);
    expect(goneState.errorKind).toBe(SenderWebErrorEnum.SESSION_ENDED);
    expect(goneState.code).toBeNull();
    expect(track1.stop).toHaveBeenCalledTimes(1);
    expect(viewerPc.close).toHaveBeenCalledTimes(1);

    await controller.start('Recovered');
    await flushMicrotasks();

    expect(controller.getState().phase).toBe(SharePhaseEnum.SHARING);
    expect(controller.getState().code).toBe('RCVR23');

    await controller.stop();
  }

  it('leaves sharing, cleans up, and recovers when SSE fails with HTTP 404', async (): Promise<void> => {
    await assertLeavesSharingAndRecoversOnStatus(404);
  });

  it('leaves sharing, cleans up, and recovers when SSE fails with HTTP 401', async (): Promise<void> => {
    await assertLeavesSharingAndRecoversOnStatus(401);
  });

  it('returns to IDLE with no error when stopped intentionally', async (): Promise<void> => {
    const audioTrack = createFakeTrack('audio');
    setGetDisplayMedia((): Promise<MediaStream> => Promise.resolve(createFakeMediaStream(audioTrack)));
    installFakePeerConnections();

    installFetchRouter((url, method, init): Promise<Response> => {
      if (method === 'POST' && url === '/api/sessions') {
        const created: CreateSessionResponseType = {
          sessionId: 'sess-1',
          code: 'ABCDEF',
          senderToken: 'tok-1',
          expiresAt: FIXED_EXPIRES_AT,
        };
        return Promise.resolve(jsonResponse(201, created));
      }
      if (method === 'GET' && url === '/api/sessions/sess-1/events') {
        return Promise.resolve(createSseStream(init?.signal ?? undefined).response);
      }
      if (method === 'DELETE' && url === '/api/sessions/sess-1') {
        return Promise.resolve(new Response(null, { status: 204 }));
      }
      return Promise.resolve(new Response(null, { status: 404 }));
    });

    const controller = createSharingController();
    await controller.start('Host');
    await controller.stop();

    const state = controller.getState();
    expect(state.phase).toBe(SharePhaseEnum.IDLE);
    expect(state.errorKind).toBeNull();
    expect(state.code).toBeNull();
  });

  it('disposes only its own track when superseded getDisplayMedia resolves later', async (): Promise<void> => {
    const track1 = createFakeTrack('audio');
    const track2 = createFakeTrack('audio');
    const capture1 = createDeferred<MediaStream>();
    let captureCall = 0;

    setGetDisplayMedia((): Promise<MediaStream> => {
      captureCall += 1;
      if (captureCall === 1) {
        return capture1.promise;
      }
      return Promise.resolve(createFakeMediaStream(track2));
    });

    installFakePeerConnections();
    const deletedUrls: string[] = [];
    let postCount = 0;

    installFetchRouter((url, method, init): Promise<Response> => {
      if (method === 'POST' && url === '/api/sessions') {
        postCount += 1;
        const created: CreateSessionResponseType = {
          sessionId: 'sess-2',
          code: 'SEC234',
          senderToken: 'tok-2',
          expiresAt: FIXED_EXPIRES_AT,
        };
        return Promise.resolve(jsonResponse(201, created));
      }
      if (method === 'GET' && url === '/api/sessions/sess-2/events') {
        return Promise.resolve(createSseStream(init?.signal ?? undefined).response);
      }
      if (method === 'DELETE') {
        deletedUrls.push(url);
        return Promise.resolve(new Response(null, { status: 204 }));
      }
      return Promise.resolve(new Response(null, { status: 404 }));
    });

    const controller = createSharingController();
    const start1 = controller.start('First');
    await flushMicrotasks();

    await controller.stop();
    await controller.start('Second');
    await flushMicrotasks();

    expect(controller.getState().phase).toBe(SharePhaseEnum.SHARING);
    expect(controller.getState().code).toBe('SEC234');

    capture1.resolve(createFakeMediaStream(track1));
    await start1;
    await flushMicrotasks();

    expect(track1.stop).toHaveBeenCalledTimes(1);
    expect(track2.stop).not.toHaveBeenCalled();
    expect(postCount).toBe(1);
    expect(deletedUrls).not.toContain('/api/sessions/sess-2');
    expect(controller.getState().phase).toBe(SharePhaseEnum.SHARING);
    expect(controller.getState().code).toBe('SEC234');
    expect(controller.getState().errorKind).toBeNull();

    await controller.stop();
  });

  it('ignores a rejected getDisplayMedia from an attempt superseded by stop() and start()', async (): Promise<void> => {
    const track2 = createFakeTrack('audio');
    const capture1 = createDeferred<MediaStream>();
    let captureCall = 0;

    setGetDisplayMedia((): Promise<MediaStream> => {
      captureCall += 1;
      if (captureCall === 1) {
        return capture1.promise;
      }
      return Promise.resolve(createFakeMediaStream(track2));
    });

    installFakePeerConnections();
    const deletedUrls: string[] = [];

    installFetchRouter((url, method, init): Promise<Response> => {
      if (method === 'POST' && url === '/api/sessions') {
        const created: CreateSessionResponseType = {
          sessionId: 'sess-2',
          code: 'SEC234',
          senderToken: 'tok-2',
          expiresAt: FIXED_EXPIRES_AT,
        };
        return Promise.resolve(jsonResponse(201, created));
      }
      if (method === 'GET' && url === '/api/sessions/sess-2/events') {
        return Promise.resolve(createSseStream(init?.signal ?? undefined).response);
      }
      if (method === 'DELETE') {
        deletedUrls.push(url);
        return Promise.resolve(new Response(null, { status: 204 }));
      }
      return Promise.resolve(new Response(null, { status: 404 }));
    });

    const controller = createSharingController();
    const start1 = controller.start('First');
    await flushMicrotasks();

    await controller.stop();
    await controller.start('Second');
    await flushMicrotasks();

    capture1.reject(new Error('Permission cancelled'));
    await start1;
    await flushMicrotasks();

    expect(track2.stop).not.toHaveBeenCalled();
    expect(deletedUrls).not.toContain('/api/sessions/sess-2');
    expect(controller.getState().phase).toBe(SharePhaseEnum.SHARING);
    expect(controller.getState().code).toBe('SEC234');
    expect(controller.getState().errorKind).toBeNull();

    await controller.stop();
  });

  async function assertSupersededPostDoesNotDisruptNewerSession(outcome: 'reject' | 'resolve'): Promise<void> {
    const track1 = createFakeTrack('audio');
    const track2 = createFakeTrack('audio');
    const tracks = [track1, track2];
    setGetDisplayMedia((): Promise<MediaStream> => {
      const next = tracks.shift();
      if (next === undefined) {
        return Promise.reject(new Error('No track stub left'));
      }
      return Promise.resolve(createFakeMediaStream(next));
    });

    const peerConnections = installFakePeerConnections();
    const sseStreams: SseStreamHandleType[] = [];
    const post1 = createDeferred<Response>();
    const deletedUrls: string[] = [];
    let postCount = 0;

    installFetchRouter((url, method, init): Promise<Response> => {
      if (method === 'POST' && url === '/api/sessions') {
        postCount += 1;
        if (postCount === 1) {
          return post1.promise;
        }
        const created: CreateSessionResponseType = {
          sessionId: 'sess-2',
          code: 'SEC234',
          senderToken: 'tok-2',
          expiresAt: FIXED_EXPIRES_AT,
        };
        return Promise.resolve(jsonResponse(201, created));
      }
      if (method === 'GET' && url === '/api/sessions/sess-2/events') {
        const sse = createSseStream(init?.signal ?? undefined);
        sseStreams.push(sse);
        return Promise.resolve(sse.response);
      }
      if (method === 'GET' && url === '/api/ice-servers') {
        return Promise.resolve(jsonResponse(200, { iceServers: [], ttl: 300 }));
      }
      if (method === 'POST' && url === '/api/sessions/sess-2/answers/v2') {
        return Promise.resolve(new Response(null, { status: 204 }));
      }
      if (method === 'DELETE') {
        deletedUrls.push(url);
        return Promise.resolve(new Response(null, { status: 204 }));
      }
      return Promise.resolve(new Response(null, { status: 404 }));
    });

    const controller = createSharingController();
    const start1 = controller.start('First');
    await flushMicrotasks();

    await controller.stop();
    await controller.start('Second');
    await flushMicrotasks();

    const sse2 = sseStreams[0];
    if (sse2 === undefined) {
      throw new Error('Expected SSE stream for second session');
    }
    sse2.pushEvent('OFFER', { viewerId: 'v2', sdp: VALID_OFFER_SDP, viewerName: 'TV' });
    await flushMicrotasks();

    const viewerPc2 = peerConnections[0];
    if (viewerPc2 === undefined) {
      throw new Error('Expected viewer PeerConnection on second session');
    }

    if (outcome === 'reject') {
      post1.reject(new Error('Network error'));
    } else {
      const created1: CreateSessionResponseType = {
        sessionId: 'sess-1',
        code: 'FRST23',
        senderToken: 'tok-1',
        expiresAt: FIXED_EXPIRES_AT,
      };
      post1.resolve(jsonResponse(201, created1));
    }

    await start1;
    await flushMicrotasks();

    expect(track1.stop).toHaveBeenCalledTimes(1);
    if (outcome === 'resolve') {
      expect(deletedUrls).toEqual(['/api/sessions/sess-1']);
    }
    expect(track2.stop).not.toHaveBeenCalled();
    expect(viewerPc2.close).not.toHaveBeenCalled();
    expect(deletedUrls).not.toContain('/api/sessions/sess-2');
    expect(controller.getState().phase).toBe(SharePhaseEnum.SHARING);
    expect(controller.getState().code).toBe('SEC234');
    expect(controller.getState().errorKind).toBeNull();

    await controller.stop();
  }

  it('does not tear down newer session when superseded session creation rejects', async (): Promise<void> => {
    await assertSupersededPostDoesNotDisruptNewerSession('reject');
  });

  it('does not tear down newer session when superseded session creation resolves', async (): Promise<void> => {
    await assertSupersededPostDoesNotDisruptNewerSession('resolve');
  });

  it('stays IDLE without error when superseded start rejects after stop()', async (): Promise<void> => {
    const track1 = createFakeTrack('audio');
    setGetDisplayMedia((): Promise<MediaStream> => Promise.resolve(createFakeMediaStream(track1)));
    installFakePeerConnections();
    const post1 = createDeferred<Response>();

    installFetchRouter((url, method): Promise<Response> => {
      if (method === 'POST' && url === '/api/sessions') {
        return post1.promise;
      }
      return Promise.resolve(new Response(null, { status: 404 }));
    });

    const controller = createSharingController();
    const start1 = controller.start('First');
    await flushMicrotasks();

    await controller.stop();
    expect(controller.getState().phase).toBe(SharePhaseEnum.IDLE);

    post1.reject(new Error('Aborted'));
    await start1;
    await flushMicrotasks();

    expect(track1.stop).toHaveBeenCalledTimes(1);
    expect(controller.getState().phase).toBe(SharePhaseEnum.IDLE);
    expect(controller.getState().errorKind).toBeNull();
    expect(controller.getState().code).toBeNull();
  });

  it('moves state to IDLE with cleared session fields immediately before DELETE resolves', async (): Promise<void> => {
    const audioTrack = createFakeTrack('audio');
    setGetDisplayMedia((): Promise<MediaStream> => Promise.resolve(createFakeMediaStream(audioTrack)));
    installFakePeerConnections();
    const sseStreams: SseStreamHandleType[] = [];
    const deleteDeferred = createDeferred<Response>();

    installFetchRouter((url, method, init): Promise<Response> => {
      if (method === 'POST' && url === '/api/sessions') {
        const created: CreateSessionResponseType = {
          sessionId: 'sess-1',
          code: 'ABCDEF',
          senderToken: 'tok-1',
          expiresAt: FIXED_EXPIRES_AT,
        };
        return Promise.resolve(jsonResponse(201, created));
      }
      if (method === 'GET' && url === '/api/sessions/sess-1/events') {
        const sse = createSseStream(init?.signal ?? undefined);
        sseStreams.push(sse);
        return Promise.resolve(sse.response);
      }
      if (method === 'GET' && url === '/api/ice-servers') {
        return Promise.resolve(jsonResponse(200, { iceServers: [], ttl: 300 }));
      }
      if (method === 'POST' && url === '/api/sessions/sess-1/answers/v1') {
        return Promise.resolve(new Response(null, { status: 204 }));
      }
      if (method === 'DELETE' && url === '/api/sessions/sess-1') {
        return deleteDeferred.promise;
      }
      return Promise.resolve(new Response(null, { status: 404 }));
    });

    const controller = createSharingController();
    await controller.start('Host');
    await flushMicrotasks();

    const sse = sseStreams[0];
    if (sse === undefined) {
      throw new Error('Expected SSE stream to open');
    }
    sse.pushEvent('OFFER', { viewerId: 'v1', sdp: VALID_OFFER_SDP, viewerName: 'TV' });
    await flushMicrotasks();

    const stopPromise = controller.stop();
    await flushMicrotasks();

    const pendingState = controller.getState();
    expect(pendingState.phase).toBe(SharePhaseEnum.IDLE);
    expect(pendingState.code).toBeNull();
    expect(pendingState.transportState).toBeNull();
    expect(pendingState.viewers).toEqual([]);
    expect(pendingState.errorKind).toBeNull();

    deleteDeferred.resolve(new Response(null, { status: 204 }));
    await stopPromise;
  });

  async function assertLateDeleteDoesNotStopRestartedSession(stopCalls: 1 | 2): Promise<void> {
    const track1 = createFakeTrack('audio');
    const track2 = createFakeTrack('audio');
    const tracks = [track1, track2];
    setGetDisplayMedia((): Promise<MediaStream> => {
      const next = tracks.shift();
      if (next === undefined) {
        return Promise.reject(new Error('No track stub left'));
      }
      return Promise.resolve(createFakeMediaStream(next));
    });
    installFakePeerConnections();

    const deleteADeferred = createDeferred<Response>();
    let postCount = 0;

    installFetchRouter((url, method, init): Promise<Response> => {
      if (method === 'POST' && url === '/api/sessions') {
        postCount += 1;
        const created: CreateSessionResponseType =
          postCount === 1
            ? { sessionId: 'sess-1', code: 'ABCDEF', senderToken: 'tok-1', expiresAt: FIXED_EXPIRES_AT }
            : { sessionId: 'sess-2', code: 'SEC234', senderToken: 'tok-2', expiresAt: FIXED_EXPIRES_AT };
        return Promise.resolve(jsonResponse(201, created));
      }
      if (method === 'GET' && (url === '/api/sessions/sess-1/events' || url === '/api/sessions/sess-2/events')) {
        return Promise.resolve(createSseStream(init?.signal ?? undefined).response);
      }
      if (method === 'DELETE' && url === '/api/sessions/sess-1') {
        return deleteADeferred.promise;
      }
      if (method === 'DELETE' && url === '/api/sessions/sess-2') {
        return Promise.resolve(new Response(null, { status: 204 }));
      }
      return Promise.resolve(new Response(null, { status: 404 }));
    });

    const controller = createSharingController();
    await controller.start('Session A');
    await flushMicrotasks();

    const stopPromises: Promise<void>[] = [];
    for (let call = 0; call < stopCalls; call += 1) {
      stopPromises.push(controller.stop());
      await flushMicrotasks();
    }

    await controller.start('Session B');
    await flushMicrotasks();

    expect(controller.getState().phase).toBe(SharePhaseEnum.SHARING);
    expect(controller.getState().code).toBe('SEC234');
    expect(track2.stop).not.toHaveBeenCalled();

    deleteADeferred.resolve(new Response(null, { status: 204 }));
    await Promise.all(stopPromises);
    await flushMicrotasks();

    expect(controller.getState().phase).toBe(SharePhaseEnum.SHARING);
    expect(controller.getState().code).toBe('SEC234');
    expect(controller.getState().errorKind).toBeNull();
    expect(track2.stop).not.toHaveBeenCalled();

    await controller.stop();
  }

  it('keeps session B sharing when A DELETE resolves after two stop() calls', async (): Promise<void> => {
    await assertLateDeleteDoesNotStopRestartedSession(2);
  });

  it('keeps session B sharing when A DELETE resolves after one stop() call', async (): Promise<void> => {
    await assertLateDeleteDoesNotStopRestartedSession(1);
  });

  it('updates getState().discoverable immediately before PATCH resolves', async (): Promise<void> => {
    const audioTrack = createFakeTrack('audio');
    setGetDisplayMedia((): Promise<MediaStream> => Promise.resolve(createFakeMediaStream(audioTrack)));
    installFakePeerConnections();
    const patchDeferred = createDeferred<Response>();

    installFetchRouter((url, method, init): Promise<Response> => {
      if (method === 'POST' && url === '/api/sessions') {
        const created: CreateSessionResponseType = {
          sessionId: 'sess-1',
          code: 'ABCDEF',
          senderToken: 'tok-1',
          expiresAt: FIXED_EXPIRES_AT,
        };
        return Promise.resolve(jsonResponse(201, created));
      }
      if (method === 'GET' && url === '/api/sessions/sess-1/events') {
        return Promise.resolve(createSseStream(init?.signal ?? undefined).response);
      }
      if (method === 'PATCH' && url === '/api/sessions/sess-1') {
        return patchDeferred.promise;
      }
      if (method === 'DELETE' && url === '/api/sessions/sess-1') {
        return Promise.resolve(new Response(null, { status: 204 }));
      }
      return Promise.resolve(new Response(null, { status: 404 }));
    });

    const controller = createSharingController();
    await controller.start('Host');
    await flushMicrotasks();

    controller.setDiscoverable(false);
    expect(controller.getState().discoverable).toBe(false);
    expect(controller.getState().phase).toBe(SharePhaseEnum.SHARING);

    patchDeferred.resolve(new Response(null, { status: 204 }));
    await flushMicrotasks();

    expect(controller.getState().discoverable).toBe(false);
    expect(controller.getState().errorKind).toBeNull();

    await controller.stop();
  });

  it('sends one PATCH and skips a second when toggled false, true, false while pending', async (): Promise<void> => {
    const audioTrack = createFakeTrack('audio');
    setGetDisplayMedia((): Promise<MediaStream> => Promise.resolve(createFakeMediaStream(audioTrack)));
    installFakePeerConnections();
    const patchDeferred = createDeferred<Response>();
    const patchBodies: unknown[] = [];

    installFetchRouter((url, method, init): Promise<Response> => {
      if (method === 'POST' && url === '/api/sessions') {
        const created: CreateSessionResponseType = {
          sessionId: 'sess-1',
          code: 'ABCDEF',
          senderToken: 'tok-1',
          expiresAt: FIXED_EXPIRES_AT,
        };
        return Promise.resolve(jsonResponse(201, created));
      }
      if (method === 'GET' && url === '/api/sessions/sess-1/events') {
        return Promise.resolve(createSseStream(init?.signal ?? undefined).response);
      }
      if (method === 'PATCH' && url === '/api/sessions/sess-1') {
        const raw = typeof init?.body === 'string' ? init.body : '';
        patchBodies.push(JSON.parse(raw) as unknown);
        return patchDeferred.promise;
      }
      if (method === 'DELETE' && url === '/api/sessions/sess-1') {
        return Promise.resolve(new Response(null, { status: 204 }));
      }
      return Promise.resolve(new Response(null, { status: 404 }));
    });

    const controller = createSharingController();
    await controller.start('Host');
    await flushMicrotasks();

    controller.setDiscoverable(false);
    controller.setDiscoverable(true);
    controller.setDiscoverable(false);
    await flushMicrotasks();

    expect(patchBodies).toEqual([{ discoverable: false }]);
    expect(controller.getState().discoverable).toBe(false);

    patchDeferred.resolve(new Response(null, { status: 204 }));
    await flushMicrotasks();

    expect(patchBodies).toEqual([{ discoverable: false }]);
    expect(controller.getState().discoverable).toBe(false);
    expect(controller.getState().errorKind).toBeNull();

    await controller.stop();
  });

  it('sends a single follow-up PATCH when toggled false then true while pending', async (): Promise<void> => {
    const audioTrack = createFakeTrack('audio');
    setGetDisplayMedia((): Promise<MediaStream> => Promise.resolve(createFakeMediaStream(audioTrack)));
    installFakePeerConnections();
    const patchDeferreds = [createDeferred<Response>(), createDeferred<Response>()];
    const patchBodies: unknown[] = [];

    installFetchRouter((url, method, init): Promise<Response> => {
      if (method === 'POST' && url === '/api/sessions') {
        const created: CreateSessionResponseType = {
          sessionId: 'sess-1',
          code: 'ABCDEF',
          senderToken: 'tok-1',
          expiresAt: FIXED_EXPIRES_AT,
        };
        return Promise.resolve(jsonResponse(201, created));
      }
      if (method === 'GET' && url === '/api/sessions/sess-1/events') {
        return Promise.resolve(createSseStream(init?.signal ?? undefined).response);
      }
      if (method === 'PATCH' && url === '/api/sessions/sess-1') {
        const raw = typeof init?.body === 'string' ? init.body : '';
        patchBodies.push(JSON.parse(raw) as unknown);
        const next = patchDeferreds.shift();
        if (next === undefined) {
          return Promise.resolve(new Response(null, { status: 500 }));
        }
        return next.promise;
      }
      if (method === 'DELETE' && url === '/api/sessions/sess-1') {
        return Promise.resolve(new Response(null, { status: 204 }));
      }
      return Promise.resolve(new Response(null, { status: 404 }));
    });

    const controller = createSharingController();
    await controller.start('Host');
    await flushMicrotasks();

    const firstPatch = patchDeferreds[0];
    const secondPatch = patchDeferreds[1];
    if (firstPatch === undefined || secondPatch === undefined) {
      throw new Error('Expected two PATCH deferreds');
    }

    controller.setDiscoverable(false);
    controller.setDiscoverable(true);
    await flushMicrotasks();

    expect(patchBodies).toEqual([{ discoverable: false }]);
    expect(controller.getState().discoverable).toBe(true);

    firstPatch.resolve(new Response(null, { status: 204 }));
    await flushMicrotasks();

    expect(patchBodies).toEqual([{ discoverable: false }, { discoverable: true }]);

    secondPatch.resolve(new Response(null, { status: 204 }));
    await flushMicrotasks();

    expect(controller.getState().discoverable).toBe(true);
    expect(controller.getState().errorKind).toBeNull();

    await controller.stop();
  });

  it('sends the newer choice and shows no error when an earlier pending PATCH fails', async (): Promise<void> => {
    const audioTrack = createFakeTrack('audio');
    setGetDisplayMedia((): Promise<MediaStream> => Promise.resolve(createFakeMediaStream(audioTrack)));
    installFakePeerConnections();
    const patchDeferreds = [createDeferred<Response>(), createDeferred<Response>()];
    const patchBodies: unknown[] = [];

    installFetchRouter((url, method, init): Promise<Response> => {
      if (method === 'POST' && url === '/api/sessions') {
        const created: CreateSessionResponseType = {
          sessionId: 'sess-1',
          code: 'ABCDEF',
          senderToken: 'tok-1',
          expiresAt: FIXED_EXPIRES_AT,
        };
        return Promise.resolve(jsonResponse(201, created));
      }
      if (method === 'GET' && url === '/api/sessions/sess-1/events') {
        return Promise.resolve(createSseStream(init?.signal ?? undefined).response);
      }
      if (method === 'PATCH' && url === '/api/sessions/sess-1') {
        const raw = typeof init?.body === 'string' ? init.body : '';
        patchBodies.push(JSON.parse(raw) as unknown);
        const next = patchDeferreds.shift();
        if (next === undefined) {
          return Promise.resolve(new Response(null, { status: 500 }));
        }
        return next.promise;
      }
      if (method === 'DELETE' && url === '/api/sessions/sess-1') {
        return Promise.resolve(new Response(null, { status: 204 }));
      }
      return Promise.resolve(new Response(null, { status: 404 }));
    });

    const controller = createSharingController();
    await controller.start('Host');
    await flushMicrotasks();

    const firstPatch = patchDeferreds[0];
    const secondPatch = patchDeferreds[1];
    if (firstPatch === undefined || secondPatch === undefined) {
      throw new Error('Expected two PATCH deferreds');
    }

    controller.setDiscoverable(false);
    controller.setDiscoverable(true);
    await flushMicrotasks();

    firstPatch.resolve(new Response(null, { status: 500 }));
    await flushMicrotasks();

    expect(patchBodies).toEqual([{ discoverable: false }, { discoverable: true }]);
    expect(controller.getState().errorKind).toBeNull();
    expect(controller.getState().discoverable).toBe(true);

    secondPatch.resolve(new Response(null, { status: 204 }));
    await flushMicrotasks();

    expect(controller.getState().phase).toBe(SharePhaseEnum.SHARING);
    expect(controller.getState().discoverable).toBe(true);
    expect(controller.getState().errorKind).toBeNull();

    await controller.stop();
  });

  it('reverts to server-confirmed visibility with VISIBILITY_UPDATE_FAILED on failure', async (): Promise<void> => {
    const audioTrack = createFakeTrack('audio');
    setGetDisplayMedia((): Promise<MediaStream> => Promise.resolve(createFakeMediaStream(audioTrack)));
    installFakePeerConnections();
    const patchDeferreds = [createDeferred<Response>(), createDeferred<Response>(), createDeferred<Response>()];

    installFetchRouter((url, method, init): Promise<Response> => {
      if (method === 'POST' && url === '/api/sessions') {
        const created: CreateSessionResponseType = {
          sessionId: 'sess-1',
          code: 'ABCDEF',
          senderToken: 'tok-1',
          expiresAt: FIXED_EXPIRES_AT,
        };
        return Promise.resolve(jsonResponse(201, created));
      }
      if (method === 'GET' && url === '/api/sessions/sess-1/events') {
        return Promise.resolve(createSseStream(init?.signal ?? undefined).response);
      }
      if (method === 'PATCH' && url === '/api/sessions/sess-1') {
        const next = patchDeferreds.shift();
        if (next === undefined) {
          return Promise.resolve(new Response(null, { status: 500 }));
        }
        return next.promise;
      }
      if (method === 'DELETE' && url === '/api/sessions/sess-1') {
        return Promise.resolve(new Response(null, { status: 204 }));
      }
      return Promise.resolve(new Response(null, { status: 404 }));
    });

    const controller = createSharingController();
    await controller.start('Host');
    await flushMicrotasks();

    const firstPatch = patchDeferreds[0];
    const secondPatch = patchDeferreds[1];
    const thirdPatch = patchDeferreds[2];
    if (firstPatch === undefined || secondPatch === undefined || thirdPatch === undefined) {
      throw new Error('Expected three PATCH deferreds');
    }

    controller.setDiscoverable(false);
    controller.setDiscoverable(true);
    await flushMicrotasks();

    firstPatch.resolve(new Response(null, { status: 500 }));
    await flushMicrotasks();

    secondPatch.resolve(new Response(null, { status: 500 }));
    await flushMicrotasks();

    expect(controller.getState().phase).toBe(SharePhaseEnum.SHARING);
    expect(controller.getState().discoverable).toBe(true);
    expect(controller.getState().errorKind).toBe(SenderWebErrorEnum.VISIBILITY_UPDATE_FAILED);

    controller.setDiscoverable(false);
    await flushMicrotasks();
    thirdPatch.resolve(new Response(null, { status: 204 }));
    await flushMicrotasks();

    expect(controller.getState().discoverable).toBe(false);
    expect(controller.getState().errorKind).toBeNull();

    controller.setDiscoverable(true);
    await flushMicrotasks();

    expect(controller.getState().phase).toBe(SharePhaseEnum.SHARING);
    expect(controller.getState().discoverable).toBe(false);
    expect(controller.getState().errorKind).toBe(SenderWebErrorEnum.VISIBILITY_UPDATE_FAILED);

    await controller.stop();
  });

  it('aborts a hanging visibility PATCH after 10 seconds and treats it as a failure', async (): Promise<void> => {
    vi.useFakeTimers();
    const audioTrack = createFakeTrack('audio');
    setGetDisplayMedia((): Promise<MediaStream> => Promise.resolve(createFakeMediaStream(audioTrack)));
    installFakePeerConnections();
    const patchSignals: (AbortSignal | undefined)[] = [];

    installFetchRouter((url, method, init): Promise<Response> => {
      if (method === 'POST' && url === '/api/sessions') {
        const created: CreateSessionResponseType = {
          sessionId: 'sess-1',
          code: 'ABCDEF',
          senderToken: 'tok-1',
          expiresAt: FIXED_EXPIRES_AT,
        };
        return Promise.resolve(jsonResponse(201, created));
      }
      if (method === 'GET' && url === '/api/sessions/sess-1/events') {
        return Promise.resolve(createSseStream(init?.signal ?? undefined).response);
      }
      if (method === 'PATCH' && url === '/api/sessions/sess-1') {
        const signal = init?.signal ?? undefined;
        patchSignals.push(signal);
        return new Promise<Response>((_resolve, reject): void => {
          if (signal?.aborted === true) {
            reject(new DOMException('Aborted', 'AbortError'));
            return;
          }
          signal?.addEventListener('abort', (): void => {
            reject(new DOMException('Aborted', 'AbortError'));
          });
        });
      }
      if (method === 'DELETE' && url === '/api/sessions/sess-1') {
        return Promise.resolve(new Response(null, { status: 204 }));
      }
      return Promise.resolve(new Response(null, { status: 404 }));
    });

    const controller = createSharingController();
    await controller.start('Host');
    await flushMicrotasks();

    controller.setDiscoverable(false);
    await flushMicrotasks();

    const patchSignal = patchSignals[0];
    expect(patchSignal).toBeDefined();

    await vi.advanceTimersByTimeAsync(9_999);
    await flushMicrotasks();

    expect(patchSignal?.aborted).toBe(false);
    expect(controller.getState().discoverable).toBe(false);
    expect(controller.getState().errorKind).toBeNull();

    await vi.advanceTimersByTimeAsync(1);
    await flushMicrotasks();

    expect(patchSignal?.aborted).toBe(true);
    expect(controller.getState().phase).toBe(SharePhaseEnum.SHARING);
    expect(controller.getState().discoverable).toBe(true);
    expect(controller.getState().errorKind).toBe(SenderWebErrorEnum.VISIBILITY_UPDATE_FAILED);

    await controller.stop();
  });

  it('ignores a failed visibility PATCH from a stopped session after starting session B', async (): Promise<void> => {
    const track1 = createFakeTrack('audio');
    const track2 = createFakeTrack('audio');
    const tracks = [track1, track2];
    setGetDisplayMedia((): Promise<MediaStream> => {
      const next = tracks.shift();
      if (next === undefined) {
        return Promise.reject(new Error('No track stub left'));
      }
      return Promise.resolve(createFakeMediaStream(next));
    });
    installFakePeerConnections();
    const patchADeferred = createDeferred<Response>();
    let postCount = 0;

    installFetchRouter((url, method, init): Promise<Response> => {
      if (method === 'POST' && url === '/api/sessions') {
        postCount += 1;
        const created: CreateSessionResponseType =
          postCount === 1
            ? { sessionId: 'sess-1', code: 'ABCDEF', senderToken: 'tok-1', expiresAt: FIXED_EXPIRES_AT }
            : { sessionId: 'sess-2', code: 'SEC234', senderToken: 'tok-2', expiresAt: FIXED_EXPIRES_AT };
        return Promise.resolve(jsonResponse(201, created));
      }
      if (method === 'GET' && (url === '/api/sessions/sess-1/events' || url === '/api/sessions/sess-2/events')) {
        return Promise.resolve(createSseStream(init?.signal ?? undefined).response);
      }
      if (method === 'PATCH' && url === '/api/sessions/sess-1') {
        return patchADeferred.promise;
      }
      if (method === 'DELETE') {
        return Promise.resolve(new Response(null, { status: 204 }));
      }
      return Promise.resolve(new Response(null, { status: 404 }));
    });

    const controller = createSharingController();
    await controller.start('Session A');
    await flushMicrotasks();

    controller.setDiscoverable(false);
    await flushMicrotasks();

    await controller.stop();
    controller.setDiscoverable(false);
    await controller.start('Session B');
    await flushMicrotasks();

    expect(controller.getState().phase).toBe(SharePhaseEnum.SHARING);
    expect(controller.getState().code).toBe('SEC234');
    expect(controller.getState().discoverable).toBe(false);

    patchADeferred.resolve(new Response(null, { status: 500 }));
    await flushMicrotasks();

    expect(controller.getState().phase).toBe(SharePhaseEnum.SHARING);
    expect(controller.getState().code).toBe('SEC234');
    expect(controller.getState().discoverable).toBe(false);
    expect(controller.getState().errorKind).toBeNull();

    await controller.stop();
  });

  async function assertLatePatchLeavesSessionEnded(outcome: 'success' | 'failure'): Promise<void> {
    vi.useFakeTimers();
    const audioTrack = createFakeTrack('audio');
    setGetDisplayMedia((): Promise<MediaStream> => Promise.resolve(createFakeMediaStream(audioTrack)));
    installFakePeerConnections();
    const sseStreams: SseStreamHandleType[] = [];
    const patchDeferred = createDeferred<Response>();
    let eventsCalls = 0;
    let patchCount = 0;

    installFetchRouter((url, method, init): Promise<Response> => {
      if (method === 'POST' && url === '/api/sessions') {
        const created: CreateSessionResponseType = {
          sessionId: 'sess-1',
          code: 'ABCDEF',
          senderToken: 'tok-1',
          expiresAt: FIXED_EXPIRES_AT,
        };
        return Promise.resolve(jsonResponse(201, created));
      }
      if (method === 'GET' && url === '/api/sessions/sess-1/events') {
        eventsCalls += 1;
        if (eventsCalls === 1) {
          const sse = createSseStream(init?.signal ?? undefined);
          sseStreams.push(sse);
          return Promise.resolve(sse.response);
        }
        return Promise.resolve(new Response(null, { status: 404 }));
      }
      if (method === 'PATCH' && url === '/api/sessions/sess-1') {
        patchCount += 1;
        return patchDeferred.promise;
      }
      if (method === 'DELETE' && url === '/api/sessions/sess-1') {
        return Promise.resolve(new Response(null, { status: 204 }));
      }
      return Promise.resolve(new Response(null, { status: 404 }));
    });

    const controller = createSharingController();
    await controller.start('Host');
    await flushMicrotasks();

    controller.setDiscoverable(false);
    await flushMicrotasks();

    expect(patchCount).toBe(1);

    const firstSse = sseStreams[0];
    if (firstSse === undefined) {
      throw new Error('Expected initial SSE stream');
    }
    firstSse.close();
    await flushMicrotasks();

    await vi.advanceTimersByTimeAsync(1000);
    await flushMicrotasks();

    expect(controller.getState().phase).toBe(SharePhaseEnum.ERROR);
    expect(controller.getState().errorKind).toBe(SenderWebErrorEnum.SESSION_ENDED);

    patchDeferred.resolve(new Response(null, { status: outcome === 'success' ? 204 : 500 }));
    await flushMicrotasks();

    expect(controller.getState().phase).toBe(SharePhaseEnum.ERROR);
    expect(controller.getState().errorKind).toBe(SenderWebErrorEnum.SESSION_ENDED);
  }

  it('keeps errorKind as SESSION_ENDED when a pending PATCH succeeds after session gone', async (): Promise<void> => {
    await assertLatePatchLeavesSessionEnded('success');
  });

  it('keeps errorKind as SESSION_ENDED when a pending PATCH fails after session gone', async (): Promise<void> => {
    await assertLatePatchLeavesSessionEnded('failure');
  });

  it('limits POST body device name to NAME_MAX_LENGTH code points without splitting emoji', async (): Promise<void> => {
    const audioTrack = createFakeTrack('audio');
    setGetDisplayMedia((): Promise<MediaStream> => Promise.resolve(createFakeMediaStream(audioTrack)));
    installFakePeerConnections();
    const postedBodies: { name?: unknown }[] = [];

    installFetchRouter((url, method, init): Promise<Response> => {
      if (method === 'POST' && url === '/api/sessions') {
        const raw = typeof init?.body === 'string' ? init.body : '';
        postedBodies.push(JSON.parse(raw) as { name?: unknown });
        const created: CreateSessionResponseType = {
          sessionId: 'sess-1',
          code: 'ABCDEF',
          senderToken: 'tok-1',
          expiresAt: FIXED_EXPIRES_AT,
        };
        return Promise.resolve(jsonResponse(201, created));
      }
      if (method === 'GET' && url === '/api/sessions/sess-1/events') {
        return Promise.resolve(createSseStream(init?.signal ?? undefined).response);
      }
      if (method === 'DELETE' && url === '/api/sessions/sess-1') {
        return Promise.resolve(new Response(null, { status: 204 }));
      }
      return Promise.resolve(new Response(null, { status: 404 }));
    });

    const prefix = 'a'.repeat(NAME_MAX_LENGTH - 1);
    const emoji = '🎵';
    const expectedName = `${prefix}${emoji}`;

    const controller = createSharingController();
    await controller.start(`${expectedName}extra`);
    await flushMicrotasks();

    const postedBody = postedBodies[0];
    expect(postedBody).toBeDefined();
    expect(postedBody?.name).toBe(expectedName);
    expect(nameSchema.safeParse(postedBody?.name).success).toBe(true);

    await controller.stop();
  });

  it('syncs visibility changed while session creation is pending and reverts on failure', async (): Promise<void> => {
    const audioTrack = createFakeTrack('audio');
    setGetDisplayMedia((): Promise<MediaStream> => Promise.resolve(createFakeMediaStream(audioTrack)));
    installFakePeerConnections();
    const postDeferred = createDeferred<Response>();
    const patchDeferred = createDeferred<Response>();
    const postBodies: { discoverable?: unknown }[] = [];
    const patchBodies: unknown[] = [];

    installFetchRouter((url, method, init): Promise<Response> => {
      if (method === 'POST' && url === '/api/sessions') {
        const raw = typeof init?.body === 'string' ? init.body : '';
        postBodies.push(JSON.parse(raw) as { discoverable?: unknown });
        return postDeferred.promise;
      }
      if (method === 'GET' && url === '/api/sessions/sess-1/events') {
        return Promise.resolve(createSseStream(init?.signal ?? undefined).response);
      }
      if (method === 'PATCH' && url === '/api/sessions/sess-1') {
        const raw = typeof init?.body === 'string' ? init.body : '';
        patchBodies.push(JSON.parse(raw) as unknown);
        return patchDeferred.promise;
      }
      if (method === 'DELETE' && url === '/api/sessions/sess-1') {
        return Promise.resolve(new Response(null, { status: 204 }));
      }
      return Promise.resolve(new Response(null, { status: 404 }));
    });

    const controller = createSharingController();
    const startPromise = controller.start('Host');
    await flushMicrotasks();

    expect(postBodies).toHaveLength(1);
    expect(postBodies[0]?.discoverable).toBe(true);

    controller.setDiscoverable(false);
    expect(patchBodies).toEqual([]);

    const created: CreateSessionResponseType = {
      sessionId: 'sess-1',
      code: 'ABCDEF',
      senderToken: 'tok-1',
      expiresAt: FIXED_EXPIRES_AT,
    };
    postDeferred.resolve(jsonResponse(201, created));
    await startPromise;
    await flushMicrotasks();

    expect(controller.getState().phase).toBe(SharePhaseEnum.SHARING);
    expect(patchBodies).toEqual([{ discoverable: false }]);
    expect(controller.getState().discoverable).toBe(false);

    patchDeferred.resolve(new Response(null, { status: 500 }));
    await flushMicrotasks();

    expect(controller.getState().phase).toBe(SharePhaseEnum.SHARING);
    expect(controller.getState().discoverable).toBe(true);
    expect(controller.getState().errorKind).toBe(SenderWebErrorEnum.VISIBILITY_UPDATE_FAILED);

    await controller.stop();
  });

  it('sends no PATCH when discoverable does not change while session creation is pending', async (): Promise<void> => {
    const audioTrack = createFakeTrack('audio');
    setGetDisplayMedia((): Promise<MediaStream> => Promise.resolve(createFakeMediaStream(audioTrack)));
    installFakePeerConnections();
    const postDeferred = createDeferred<Response>();
    const patchBodies: unknown[] = [];

    installFetchRouter((url, method, init): Promise<Response> => {
      if (method === 'POST' && url === '/api/sessions') {
        return postDeferred.promise;
      }
      if (method === 'GET' && url === '/api/sessions/sess-1/events') {
        return Promise.resolve(createSseStream(init?.signal ?? undefined).response);
      }
      if (method === 'PATCH' && url === '/api/sessions/sess-1') {
        const raw = typeof init?.body === 'string' ? init.body : '';
        patchBodies.push(JSON.parse(raw) as unknown);
        return Promise.resolve(new Response(null, { status: 204 }));
      }
      if (method === 'DELETE' && url === '/api/sessions/sess-1') {
        return Promise.resolve(new Response(null, { status: 204 }));
      }
      return Promise.resolve(new Response(null, { status: 404 }));
    });

    const controller = createSharingController();
    const startPromise = controller.start('Host');
    await flushMicrotasks();

    const created: CreateSessionResponseType = {
      sessionId: 'sess-1',
      code: 'ABCDEF',
      senderToken: 'tok-1',
      expiresAt: FIXED_EXPIRES_AT,
    };
    postDeferred.resolve(jsonResponse(201, created));
    await startPromise;
    await flushMicrotasks();

    expect(controller.getState().phase).toBe(SharePhaseEnum.SHARING);
    expect(controller.getState().discoverable).toBe(true);
    expect(patchBodies).toEqual([]);

    await controller.stop();
  });

  it('stops track at once and deletes session without events when stopped during POST', async (): Promise<void> => {
    const audioTrack = createFakeTrack('audio');
    setGetDisplayMedia((): Promise<MediaStream> => Promise.resolve(createFakeMediaStream(audioTrack)));
    installFakePeerConnections();
    const postDeferred = createDeferred<Response>();
    const eventsRequests: string[] = [];
    const deletedUrls: string[] = [];

    installFetchRouter((url, method, init): Promise<Response> => {
      if (method === 'POST' && url === '/api/sessions') {
        return postDeferred.promise;
      }
      if (method === 'GET' && url.endsWith('/events')) {
        eventsRequests.push(url);
        return Promise.resolve(createSseStream(init?.signal ?? undefined).response);
      }
      if (method === 'DELETE') {
        deletedUrls.push(url);
        return Promise.resolve(new Response(null, { status: 204 }));
      }
      return Promise.resolve(new Response(null, { status: 404 }));
    });

    const controller = createSharingController();
    const startPromise = controller.start('Host');
    await flushMicrotasks();

    await controller.stop();

    expect(audioTrack.stop).toHaveBeenCalledTimes(1);
    expect(controller.getState().phase).toBe(SharePhaseEnum.IDLE);

    const created: CreateSessionResponseType = {
      sessionId: 'sess-1',
      code: 'ABCDEF',
      senderToken: 'tok-1',
      expiresAt: FIXED_EXPIRES_AT,
    };
    postDeferred.resolve(jsonResponse(201, created));
    await startPromise;
    await flushMicrotasks();

    expect(deletedUrls).toEqual(['/api/sessions/sess-1']);
    expect(eventsRequests).toEqual([]);
    expect(controller.getState().phase).toBe(SharePhaseEnum.IDLE);
    expect(controller.getState().code).toBeNull();
  });

  it('clears viewers and never publishes SHARING with CLOSED when session ends on 404', async (): Promise<void> => {
    vi.useFakeTimers();
    const audioTrack = createFakeTrack('audio');
    setGetDisplayMedia((): Promise<MediaStream> => Promise.resolve(createFakeMediaStream(audioTrack)));
    installFakePeerConnections();
    const sseStreams: SseStreamHandleType[] = [];
    let eventsCalls = 0;

    installFetchRouter((url, method, init): Promise<Response> => {
      if (method === 'POST' && url === '/api/sessions') {
        const created: CreateSessionResponseType = {
          sessionId: 'sess-1',
          code: 'ABCDEF',
          senderToken: 'tok-1',
          expiresAt: FIXED_EXPIRES_AT,
        };
        return Promise.resolve(jsonResponse(201, created));
      }
      if (method === 'GET' && url === '/api/sessions/sess-1/events') {
        eventsCalls += 1;
        if (eventsCalls === 1) {
          const sse = createSseStream(init?.signal ?? undefined);
          sseStreams.push(sse);
          return Promise.resolve(sse.response);
        }
        return Promise.resolve(new Response(null, { status: 404 }));
      }
      if (method === 'GET' && url === '/api/ice-servers') {
        return Promise.resolve(jsonResponse(200, { iceServers: [], ttl: 300 }));
      }
      if (method === 'POST' && url === '/api/sessions/sess-1/answers/v1') {
        return Promise.resolve(new Response(null, { status: 204 }));
      }
      return Promise.resolve(new Response(null, { status: 404 }));
    });

    const controller = createSharingController();
    const publishedStates: ShareStateType[] = [];
    const unsubscribe = controller.subscribe((state): void => {
      publishedStates.push(state);
    });

    await controller.start('Host');
    await flushMicrotasks();

    const firstSse = sseStreams[0];
    if (firstSse === undefined) {
      throw new Error('Expected initial SSE stream');
    }
    firstSse.pushEvent('OFFER', { viewerId: 'v1', sdp: VALID_OFFER_SDP, viewerName: 'TV' });
    await flushMicrotasks();
    expect(controller.getState().viewers).toHaveLength(1);

    firstSse.close();
    await flushMicrotasks();

    await vi.advanceTimersByTimeAsync(1000);
    await flushMicrotasks();

    const finalState = controller.getState();
    expect(finalState.phase).toBe(SharePhaseEnum.ERROR);
    expect(finalState.errorKind).toBe(SenderWebErrorEnum.SESSION_ENDED);
    expect(finalState.code).toBeNull();
    expect(finalState.viewers).toEqual([]);

    const invalidStates = publishedStates.filter(
      (state): boolean => state.phase === SharePhaseEnum.SHARING && state.transportState === TransportStateEnum.CLOSED,
    );
    expect(invalidStates).toEqual([]);

    unsubscribe();
  });

  it('continues notifying, starting, and stopping when a subscriber throws on changes', async (): Promise<void> => {
    vi.spyOn(console, 'warn').mockImplementation((): void => undefined);
    const audioTrack = createFakeTrack('audio');
    setGetDisplayMedia((): Promise<MediaStream> => Promise.resolve(createFakeMediaStream(audioTrack)));
    installFakePeerConnections();
    const deletedUrls: string[] = [];

    installFetchRouter((url, method, init): Promise<Response> => {
      if (method === 'POST' && url === '/api/sessions') {
        const created: CreateSessionResponseType = {
          sessionId: 'sess-1',
          code: 'ABCDEF',
          senderToken: 'tok-1',
          expiresAt: FIXED_EXPIRES_AT,
        };
        return Promise.resolve(jsonResponse(201, created));
      }
      if (method === 'GET' && url === '/api/sessions/sess-1/events') {
        return Promise.resolve(createSseStream(init?.signal ?? undefined).response);
      }
      if (method === 'DELETE' && url === '/api/sessions/sess-1') {
        deletedUrls.push(url);
        return Promise.resolve(new Response(null, { status: 204 }));
      }
      return Promise.resolve(new Response(null, { status: 404 }));
    });

    const controller = createSharingController();
    let armed = false;
    const unsubscribeThrowing = controller.subscribe((): void => {
      if (armed) {
        throw new Error('Subscriber failed');
      }
    });
    armed = true;

    const receivedStates: ShareStateType[] = [];
    const unsubscribeObserver = controller.subscribe((state): void => {
      receivedStates.push(state);
    });

    await controller.start('Host');
    await flushMicrotasks();

    expect(controller.getState().phase).toBe(SharePhaseEnum.SHARING);
    expect(controller.getState().code).toBe('ABCDEF');
    expect(receivedStates[0]?.phase).toBe(SharePhaseEnum.IDLE);
    expect(receivedStates.some((state): boolean => state.phase === SharePhaseEnum.STARTING)).toBe(true);
    expect(
      receivedStates.some((state): boolean => state.phase === SharePhaseEnum.SHARING && state.code === 'ABCDEF'),
    ).toBe(true);
    expect(
      receivedStates.some(
        (state): boolean =>
          state.phase === SharePhaseEnum.SHARING && state.transportState === TransportStateEnum.CONNECTED,
      ),
    ).toBe(true);

    await controller.stop();
    await flushMicrotasks();

    expect(audioTrack.stop).toHaveBeenCalledTimes(1);
    expect(deletedUrls).toEqual(['/api/sessions/sess-1']);
    expect(controller.getState().phase).toBe(SharePhaseEnum.IDLE);
    expect(receivedStates.at(-1)?.phase).toBe(SharePhaseEnum.IDLE);

    unsubscribeThrowing();
    unsubscribeObserver();
  });
});
