import nodeProcess from 'node:process';

import {
  ErrorCodeEnum,
  PLAYBACK_REPORT_CHANNEL,
  PLAYBACK_REPORT_INTERVAL_MS,
  PlatformEnum,
  playbackReportSchema,
  SessionModeEnum,
} from '@airsong/protocol';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fromErrorPayload, ReceiverErrorEnum, userMessageFor } from '../src/errors.js';
import {
  createPlayer,
  PlayerPhaseEnum,
  type PlayerControllerType,
  type PlayerStateType,
} from '../src/player/player.js';

import { createDeferred, flushMicrotasks, type DeferredType } from './helpers/async_helpers.js';
import {
  installFakeMediaSession,
  installFakeObjectUrls,
  installFakeVisibility,
  installFakeWakeLock,
  installReceiverFetch,
  jsonResponse,
  sdpResponse,
  type FakeMediaSessionHandleType,
  type FakeObjectUrlsHandleType,
  type FakeVisibilityHandleType,
  type FakeWakeLockHandleType,
  type ReceiverFetchHandleType,
  type RecordedFetchRequestType,
} from './helpers/fake_browser_apis.js';
import { installFakeMediaElements, type FakeMediaElementsHandleType } from './helpers/fake_media_elements.js';
import {
  installFakePeerConnections,
  REALISTIC_ANSWER_SDP,
  type FakePeerConnection,
  type FakePeerConnectionRegistryType,
} from './helpers/fake_peer_connection.js';

type PlayerHarnessType = {
  pcRegistry: FakePeerConnectionRegistryType;
  mediaHandle: FakeMediaElementsHandleType;
  objectUrls: FakeObjectUrlsHandleType;
  mediaSession: FakeMediaSessionHandleType;
  wakeLock: FakeWakeLockHandleType;
  visibility: FakeVisibilityHandleType;
  fetchHandle: ReceiverFetchHandleType | null;
};

type AudioElementsPairType = {
  streamEl: HTMLAudioElement;
  keepAliveEl: HTMLAudioElement;
};

type ConnectedSetupOptionsType = {
  mode?: SessionModeEnum;
  onWhepPost?: (attemptIndex: number, request: RecordedFetchRequestType) => Promise<Response>;
  onIceServers?: (attemptIndex: number) => Promise<Response>;
  onDelete?: (request: RecordedFetchRequestType) => Promise<Response>;
  summaryResponse?: Promise<Response>;
};

type ConnectedPlayerResultType = {
  controller: PlayerControllerType;
  pc: FakePeerConnection;
  streamEl: HTMLAudioElement;
  keepAliveEl: HTMLAudioElement;
  onLeave: ReturnType<typeof vi.fn<() => void>>;
};

function findAudioElements(excluded: ReadonlySet<HTMLAudioElement> = new Set()): AudioElementsPairType {
  const audios = [...document.querySelectorAll('audio')].filter((el): boolean => !excluded.has(el));
  const keepAliveEl = audios.find((el): boolean => el.loop);
  const streamEl = audios.find((el): boolean => !el.loop);
  if (keepAliveEl === undefined || streamEl === undefined) {
    throw new Error(`Expected both stream and keep-alive audio elements, found ${String(audios.length)}`);
  }
  return { streamEl, keepAliveEl };
}

function getButtonByText(root: HTMLElement, text: string): HTMLButtonElement {
  const button = [...root.querySelectorAll('button')].find((el): boolean => el.textContent === text);
  if (button === undefined) {
    throw new Error(`Expected button "${text}"`);
  }
  return button;
}

function getStatusText(root: HTMLElement): string {
  const statusEl = root.querySelector('.player__status');
  if (statusEl === null) {
    throw new Error('Expected .player__status element');
  }
  return statusEl.textContent;
}

function defaultReceiverFetch(
  harness: PlayerHarnessType,
  options: ConnectedSetupOptionsType = {},
): ReceiverFetchHandleType {
  let iceCount = 0;
  let whepCount = 0;

  const handle = installReceiverFetch((req): Promise<Response> => {
    if (req.method === 'GET' && req.url === '/api/ice-servers') {
      iceCount += 1;
      if (options.onIceServers !== undefined) {
        return options.onIceServers(iceCount);
      }
      return Promise.resolve(jsonResponse(200, { iceServers: [], ttl: 300 }));
    }
    if (req.method === 'GET' && req.url.startsWith('/api/sessions/ABCDEF') && !req.url.endsWith('/whep')) {
      if (options.summaryResponse !== undefined) {
        return options.summaryResponse;
      }
      return Promise.resolve(jsonResponse(200, { name: 'Living Room', platform: PlatformEnum.MACOS }));
    }
    if (req.method === 'POST' && (req.url.includes('/whep') || req.url.startsWith('/api/whep'))) {
      whepCount += 1;
      if (options.onWhepPost !== undefined) {
        return options.onWhepPost(whepCount, req);
      }
      return Promise.resolve(sdpResponse(REALISTIC_ANSWER_SDP, `/api/sessions/ABCDEF/whep/v${String(whepCount)}`));
    }
    if (req.method === 'DELETE') {
      if (options.onDelete !== undefined) {
        return options.onDelete(req);
      }
      return Promise.resolve(new Response(null, { status: 204 }));
    }
    return Promise.resolve(new Response(null, { status: 404 }));
  });
  harness.fetchHandle = handle;
  return handle;
}

describe('createPlayer', (): void => {
  let harness: PlayerHarnessType | null = null;
  let activeController: PlayerControllerType | null = null;

  beforeEach((): void => {
    harness = {
      pcRegistry: installFakePeerConnections(),
      mediaHandle: installFakeMediaElements(),
      objectUrls: installFakeObjectUrls(),
      mediaSession: installFakeMediaSession(),
      wakeLock: installFakeWakeLock(),
      visibility: installFakeVisibility(),
      fetchHandle: null,
    };
  });

  afterEach((): void => {
    activeController?.dispose();
    activeController = null;
    harness?.fetchHandle?.restore();
    harness?.mediaHandle.restore();
    harness?.objectUrls.restore();
    harness?.mediaSession.restore();
    harness?.wakeLock.restore();
    harness?.visibility.restore();
    harness = null;
    document.body.innerHTML = '';
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  function requireHarness(): PlayerHarnessType {
    if (harness === null) {
      throw new Error('Test harness was not initialized');
    }
    return harness;
  }

  async function setupConnectedPlayer(options: ConnectedSetupOptionsType = {}): Promise<ConnectedPlayerResultType> {
    const active = requireHarness();
    defaultReceiverFetch(active, options);
    const onLeave = vi.fn<() => void>();
    const controller = createPlayer({
      mode: options.mode ?? SessionModeEnum.WEB,
      code: 'ABCDEF',
      name: 'TV',
      onLeave,
    });
    activeController = controller;
    await flushMicrotasks();

    const pc = active.pcRegistry.instances.at(-1);
    if (pc === undefined) {
      throw new Error('Expected RTCPeerConnection');
    }
    pc.setConnectionState('connected');
    pc.emitTrack();
    await flushMicrotasks();

    const { streamEl, keepAliveEl } = findAudioElements();
    return { controller, pc, streamEl, keepAliveEl, onLeave };
  }

  it('calls both stream and keep-alive play() before the first await on initial track and on tap', async (): Promise<void> => {
    const active = requireHarness();
    defaultReceiverFetch(active);

    const controller = createPlayer({
      mode: SessionModeEnum.WEB,
      code: 'ABCDEF',
      name: 'TV',
      onLeave: (): void => undefined,
    });
    activeController = controller;
    await flushMicrotasks();

    const pc = active.pcRegistry.instances[0];
    if (pc === undefined) {
      throw new Error('Expected RTCPeerConnection');
    }
    const { streamEl, keepAliveEl } = findAudioElements();

    // Gate the first stream play() so we observe synchronously before its await resumes.
    const firstStreamPlay: DeferredType<void> = createDeferred();
    active.mediaHandle.setPendingPlay(streamEl, firstStreamPlay);

    pc.setConnectionState('connected');
    pc.emitTrack();

    expect(active.mediaHandle.getPlayCount(streamEl)).toBe(1);
    expect(active.mediaHandle.getPlayCount(keepAliveEl)).toBe(1);

    firstStreamPlay.resolve();
    await flushMicrotasks();
    expect(controller.state.get().phase).toBe(PlayerPhaseEnum.PLAYING);

    // Verify the same synchronous unlock sequence when tapping from AUTOPLAY_BLOCKED.
    const blockedController = createPlayer({
      mode: SessionModeEnum.WEB,
      code: 'ABCDEF',
      name: 'TV',
      onLeave: (): void => undefined,
    });
    await flushMicrotasks();

    const blockedPc = active.pcRegistry.instances[1];
    if (blockedPc === undefined) {
      throw new Error('Expected second RTCPeerConnection');
    }
    const { streamEl: blockedStreamEl, keepAliveEl: blockedKeepAliveEl } = findAudioElements(
      new Set([streamEl, keepAliveEl]),
    );

    active.mediaHandle.setRejectPlay(blockedStreamEl, new DOMException('Blocked', 'NotAllowedError'));
    blockedPc.setConnectionState('connected');
    blockedPc.emitTrack();
    await flushMicrotasks();
    expect(blockedController.state.get().phase).toBe(PlayerPhaseEnum.AUTOPLAY_BLOCKED);

    active.mediaHandle.setRejectPlay(blockedStreamEl, null);
    const tapStreamPlay: DeferredType<void> = createDeferred();
    active.mediaHandle.setPendingPlay(blockedStreamEl, tapStreamPlay);
    const streamCountBeforeTap = active.mediaHandle.getPlayCount(blockedStreamEl);
    const keepAliveCountBeforeTap = active.mediaHandle.getPlayCount(blockedKeepAliveEl);

    getButtonByText(blockedController.element, 'Tap to play').click();

    expect(active.mediaHandle.getPlayCount(blockedStreamEl)).toBe(streamCountBeforeTap + 1);
    expect(active.mediaHandle.getPlayCount(blockedKeepAliveEl)).toBe(keepAliveCountBeforeTap + 1);

    tapStreamPlay.resolve();
    await flushMicrotasks();
    expect(blockedController.state.get().phase).toBe(PlayerPhaseEnum.PLAYING);
    blockedController.dispose();
  });

  it('plays nothing before the first track is attached', async (): Promise<void> => {
    const active = requireHarness();
    defaultReceiverFetch(active);

    const controller = createPlayer({
      mode: SessionModeEnum.WEB,
      code: 'ABCDEF',
      name: 'TV',
      onLeave: (): void => undefined,
    });
    activeController = controller;
    await flushMicrotasks();

    const pc = active.pcRegistry.instances[0];
    if (pc === undefined) {
      throw new Error('Expected RTCPeerConnection');
    }
    pc.setConnectionState('connected');
    await flushMicrotasks();

    const { streamEl, keepAliveEl } = findAudioElements();
    expect(active.mediaHandle.getPlayCount(streamEl)).toBe(0);
    expect(active.mediaHandle.getPlayCount(keepAliveEl)).toBe(0);
    expect(streamEl.paused).toBe(true);
    expect(keepAliveEl.paused).toBe(true);
    expect(controller.state.get().phase).toBe(PlayerPhaseEnum.CONNECTING);

    pc.emitTrack();
    await flushMicrotasks();

    expect(active.mediaHandle.getPlayCount(streamEl)).toBe(1);
    expect(active.mediaHandle.getPlayCount(keepAliveEl)).toBe(1);
    expect(controller.state.get().phase).toBe(PlayerPhaseEnum.PLAYING);
  });

  it('decides between PLAYING and AUTOPLAY_BLOCKED from stream play() and pauses keep-alive when blocked', async (): Promise<void> => {
    const active = requireHarness();
    defaultReceiverFetch(active);

    const playingController = createPlayer({
      mode: SessionModeEnum.WEB,
      code: 'ABCDEF',
      name: 'TV',
      onLeave: (): void => undefined,
    });
    activeController = playingController;
    await flushMicrotasks();

    const { keepAliveEl: blockedKeepAliveEl } = findAudioElements();
    active.mediaHandle.setRejectPlay(blockedKeepAliveEl, new DOMException('Blocked', 'NotAllowedError'));
    const pc1 = active.pcRegistry.instances[0];
    pc1?.setConnectionState('connected');
    pc1?.emitTrack();
    await flushMicrotasks();

    expect(playingController.state.get().phase).toBe(PlayerPhaseEnum.PLAYING);
    playingController.dispose();
    activeController = null;
    document.body.innerHTML = '';

    const blockedController = createPlayer({
      mode: SessionModeEnum.WEB,
      code: 'ABCDEF',
      name: 'TV',
      onLeave: (): void => undefined,
    });
    activeController = blockedController;
    await flushMicrotasks();

    const { streamEl: blockedStreamEl, keepAliveEl: recoveredKeepAliveEl } = findAudioElements();
    active.mediaHandle.setRejectPlay(blockedStreamEl, new DOMException('Blocked', 'NotAllowedError'));
    const pc2 = active.pcRegistry.instances[1];
    pc2?.setConnectionState('connected');
    pc2?.emitTrack();
    await flushMicrotasks();

    expect(blockedController.state.get().phase).toBe(PlayerPhaseEnum.AUTOPLAY_BLOCKED);
    expect(getButtonByText(blockedController.element, 'Tap to play').hidden).toBe(false);
    expect(active.mediaHandle.getPlayCount(recoveredKeepAliveEl)).toBe(1);
    expect(recoveredKeepAliveEl.paused).toBe(true);
    expect(active.mediaHandle.getPauseCount(recoveredKeepAliveEl)).toBeGreaterThanOrEqual(1);
  });

  it('uses Airsong as media title while session name is unknown and leaves the page heading unchanged', async (): Promise<void> => {
    const active = requireHarness();
    const summaryDeferred = createDeferred<Response>();
    defaultReceiverFetch(active, { summaryResponse: summaryDeferred.promise });

    const webController = createPlayer({
      mode: SessionModeEnum.WEB,
      code: 'ABCDEF',
      name: 'TV',
      onLeave: (): void => undefined,
    });
    activeController = webController;
    await flushMicrotasks();

    const headingEl = webController.element.querySelector('.player__title');
    expect(active.mediaSession.metadata?.title).toBe('Airsong');
    expect(headingEl?.textContent).toBe('Session');

    summaryDeferred.resolve(jsonResponse(200, { name: 'Kitchen Speaker', platform: PlatformEnum.MACOS }));
    await flushMicrotasks();

    expect(active.mediaSession.metadata?.title).toBe('Kitchen Speaker');
    expect(headingEl?.textContent).toBe('Kitchen Speaker');
    webController.dispose();
    activeController = null;
    document.body.innerHTML = '';

    const localSetup = await setupConnectedPlayer({ mode: SessionModeEnum.LOCAL });
    expect(localSetup.controller.state.get().phase).toBe(PlayerPhaseEnum.PLAYING);
    expect(active.mediaSession.metadata?.title).toBe('Airsong');
    expect(localSetup.controller.element.querySelector('.player__title')?.textContent).toBe('Session');
  });

  it('keeps keep-alive playing and media controls on playing while RECONNECTING', async (): Promise<void> => {
    vi.useFakeTimers();
    const { controller, pc, keepAliveEl } = await setupConnectedPlayer({
      onWhepPost: (attemptIndex): Promise<Response> => {
        if (attemptIndex === 1) {
          return Promise.resolve(sdpResponse(REALISTIC_ANSWER_SDP, '/api/sessions/ABCDEF/whep/v1'));
        }
        return Promise.resolve(jsonResponse(500, { code: ErrorCodeEnum.INTERNAL_ERROR, message: 'Server error' }));
      },
    });
    const active = requireHarness();

    pc.setConnectionState('failed');
    await flushMicrotasks();

    expect(controller.state.get().phase).toBe(PlayerPhaseEnum.RECONNECTING);
    expect(keepAliveEl.paused).toBe(false);
    expect(active.mediaHandle.getPauseCount(keepAliveEl)).toBe(0);
    expect(active.mediaSession.playbackState).toBe('playing');

    await vi.advanceTimersByTimeAsync(1000);
    await flushMicrotasks();

    expect(controller.state.get().phase).toBe(PlayerPhaseEnum.RECONNECTING);
    expect(keepAliveEl.paused).toBe(false);
    expect(active.mediaSession.playbackState).toBe('playing');
  });

  it('pauses keep-alive, sets media controls to paused, and releases wake lock in ERROR', async (): Promise<void> => {
    vi.useFakeTimers();
    const active = requireHarness();
    const { controller, pc, streamEl, keepAliveEl } = await setupConnectedPlayer({
      onWhepPost: (attemptIndex): Promise<Response> => {
        if (attemptIndex === 1) {
          return Promise.resolve(sdpResponse(REALISTIC_ANSWER_SDP, '/api/sessions/ABCDEF/whep/v1'));
        }
        return Promise.resolve(jsonResponse(404, { code: ErrorCodeEnum.SESSION_NOT_FOUND, message: 'Ended' }));
      },
    });

    expect(active.wakeLock.activeCount()).toBe(1);
    expect(keepAliveEl.paused).toBe(false);
    expect(active.mediaSession.playbackState).toBe('playing');

    pc.setConnectionState('failed');
    await flushMicrotasks();
    await vi.advanceTimersByTimeAsync(1000);
    await flushMicrotasks();

    expect(controller.state.get().phase).toBe(PlayerPhaseEnum.ERROR);
    expect(keepAliveEl.paused).toBe(true);
    expect(streamEl.paused).toBe(true);
    expect(active.mediaSession.playbackState).toBe('paused');
    expect(active.wakeLock.activeCount()).toBe(0);
  });

  it('enters PAUSED on media control pause without closing the peer connection', async (): Promise<void> => {
    const active = requireHarness();
    const { controller, pc, streamEl, keepAliveEl } = await setupConnectedPlayer();
    const requestCountBefore = active.fetchHandle?.requests.length ?? 0;

    expect(active.wakeLock.activeCount()).toBe(1);
    expect(streamEl.paused).toBe(false);
    expect(keepAliveEl.paused).toBe(false);

    active.mediaSession.triggerAction('pause');
    await flushMicrotasks();

    expect(controller.state.get().phase).toBe(PlayerPhaseEnum.PAUSED);
    expect(getStatusText(controller.element)).toBe('Paused');
    expect(getButtonByText(controller.element, 'Tap to play').hidden).toBe(false);
    expect(streamEl.paused).toBe(true);
    expect(keepAliveEl.paused).toBe(true);
    expect(active.mediaSession.playbackState).toBe('paused');
    expect(active.wakeLock.activeCount()).toBe(0);
    expect(pc.close).not.toHaveBeenCalled();
    expect(active.fetchHandle?.requests).toHaveLength(requestCountBefore);
  });

  it('enters PAUSED on system keep-alive interruption without closing the peer connection', async (): Promise<void> => {
    const active = requireHarness();
    const { controller, pc, streamEl, keepAliveEl } = await setupConnectedPlayer();
    const requestCountBefore = active.fetchHandle?.requests.length ?? 0;

    keepAliveEl.pause();
    await flushMicrotasks();

    expect(controller.state.get().phase).toBe(PlayerPhaseEnum.PAUSED);
    expect(getStatusText(controller.element)).toBe('Paused');
    expect(getButtonByText(controller.element, 'Tap to play').hidden).toBe(false);
    expect(streamEl.paused).toBe(true);
    expect(keepAliveEl.paused).toBe(true);
    expect(active.mediaSession.playbackState).toBe('paused');
    expect(active.wakeLock.activeCount()).toBe(0);
    expect(pc.close).not.toHaveBeenCalled();
    expect(active.fetchHandle?.requests).toHaveLength(requestCountBefore);
  });

  it('cancels a reconnect wait and a running reconnect attempt when paused in RECONNECTING', async (): Promise<void> => {
    vi.useFakeTimers();
    const active = requireHarness();

    // Wait cancellation: media control pause while waiting cancels the timer and makes no reconnect requests.
    const {
      controller: waitController,
      pc: waitPc,
      streamEl: waitStream,
      keepAliveEl: waitKeepAlive,
    } = await setupConnectedPlayer();

    waitPc.setConnectionState('failed');
    await flushMicrotasks();
    expect(waitController.state.get().phase).toBe(PlayerPhaseEnum.RECONNECTING);

    active.mediaSession.triggerAction('pause');
    await flushMicrotasks();

    expect(waitController.state.get().phase).toBe(PlayerPhaseEnum.PAUSED);
    expect(waitStream.paused).toBe(true);
    expect(waitKeepAlive.paused).toBe(true);
    expect(active.mediaSession.playbackState).toBe('paused');
    expect(active.wakeLock.activeCount()).toBe(0);

    const requestsAfterWaitPause = active.fetchHandle?.requests.length ?? 0;
    await vi.advanceTimersByTimeAsync(60_000);
    await flushMicrotasks();
    expect(active.fetchHandle?.requests).toHaveLength(requestsAfterWaitPause);
    expect(active.pcRegistry.instances).toHaveLength(1);
    expect(waitController.state.get().phase).toBe(PlayerPhaseEnum.PAUSED);

    waitController.dispose();
    activeController = null;
    active.fetchHandle?.restore();
    document.body.innerHTML = '';

    // Running-attempt cancellation: system interruption aborts the in-flight attempt and avoids replacement.
    const pendingIce = createDeferred<Response>();
    const {
      controller: runController,
      pc: runPc,
      streamEl: runStream,
      keepAliveEl: runKeepAlive,
    } = await setupConnectedPlayer({
      onIceServers: (attemptIndex): Promise<Response> => {
        if (attemptIndex === 2) {
          return pendingIce.promise;
        }
        return Promise.resolve(jsonResponse(200, { iceServers: [], ttl: 300 }));
      },
    });

    runPc.setConnectionState('failed');
    await flushMicrotasks();
    await vi.advanceTimersByTimeAsync(1000);
    await flushMicrotasks();

    const inFlightIce = active.fetchHandle?.requests.filter((req): boolean => req.url === '/api/ice-servers')[1];
    expect(inFlightIce?.signal?.aborted).toBe(false);

    runKeepAlive.pause();
    await flushMicrotasks();

    expect(runController.state.get().phase).toBe(PlayerPhaseEnum.PAUSED);
    expect(runStream.paused).toBe(true);
    expect(runKeepAlive.paused).toBe(true);
    expect(active.mediaSession.playbackState).toBe('paused');
    expect(active.wakeLock.activeCount()).toBe(0);
    expect(inFlightIce?.signal?.aborted).toBe(true);

    pendingIce.resolve(jsonResponse(200, { iceServers: [], ttl: 300 }));
    await vi.advanceTimersByTimeAsync(60_000);
    await flushMicrotasks();

    expect(active.fetchHandle?.requests.filter((req): boolean => req.method === 'POST')).toHaveLength(1);
    expect(active.pcRegistry.instances).toHaveLength(2);
    expect(runController.state.get().phase).toBe(PlayerPhaseEnum.PAUSED);
  });

  it('ignores pause in CONNECTING, ERROR, and AUTOPLAY_BLOCKED', async (): Promise<void> => {
    const active = requireHarness();

    // CONNECTING: media pause handler is registered and fires, yet connection proceeds uninterrupted.
    const pendingIce = createDeferred<Response>();
    defaultReceiverFetch(active, { onIceServers: (): Promise<Response> => pendingIce.promise });
    const connectingController = createPlayer({
      mode: SessionModeEnum.WEB,
      code: 'ABCDEF',
      name: 'TV',
      onLeave: (): void => undefined,
    });
    activeController = connectingController;
    await flushMicrotasks();

    expect(active.mediaSession.setActionHandlerSpy).toHaveBeenCalledWith('pause', expect.any(Function));
    const iceRequest = active.fetchHandle?.requests.find((req): boolean => req.url === '/api/ice-servers');
    active.mediaSession.triggerAction('pause');
    await flushMicrotasks();

    expect(connectingController.state.get().phase).toBe(PlayerPhaseEnum.CONNECTING);
    expect(iceRequest?.signal?.aborted).toBe(false);

    pendingIce.resolve(jsonResponse(200, { iceServers: [], ttl: 300 }));
    await flushMicrotasks();
    const pc = active.pcRegistry.instances[0];
    pc?.setConnectionState('connected');
    pc?.emitTrack();
    await flushMicrotasks();
    expect(connectingController.state.get().phase).toBe(PlayerPhaseEnum.PLAYING);
    connectingController.dispose();
    activeController = null;
    active.fetchHandle?.restore();
    document.body.innerHTML = '';

    // ERROR: pause trigger leaves ERROR intact.
    defaultReceiverFetch(active, {
      onWhepPost: (): Promise<Response> =>
        Promise.resolve(jsonResponse(404, { code: ErrorCodeEnum.SESSION_NOT_FOUND, message: 'Gone' })),
    });
    const errorController = createPlayer({
      mode: SessionModeEnum.WEB,
      code: 'ABCDEF',
      name: 'TV',
      onLeave: (): void => undefined,
    });
    activeController = errorController;
    await flushMicrotasks();
    expect(errorController.state.get().phase).toBe(PlayerPhaseEnum.ERROR);

    active.mediaSession.triggerAction('pause');
    await flushMicrotasks();
    expect(errorController.state.get().phase).toBe(PlayerPhaseEnum.ERROR);
    expect(getButtonByText(errorController.element, 'Try again').hidden).toBe(false);
    expect(getButtonByText(errorController.element, 'Tap to play').hidden).toBe(true);
    errorController.dispose();
    activeController = null;
    active.fetchHandle?.restore();
    document.body.innerHTML = '';

    // AUTOPLAY_BLOCKED: pause trigger leaves AUTOPLAY_BLOCKED intact.
    defaultReceiverFetch(active);
    const blockedController = createPlayer({
      mode: SessionModeEnum.WEB,
      code: 'ABCDEF',
      name: 'TV',
      onLeave: (): void => undefined,
    });
    activeController = blockedController;
    await flushMicrotasks();

    const { streamEl: blockedStreamEl } = findAudioElements();
    active.mediaHandle.setRejectPlay(blockedStreamEl, new DOMException('Blocked', 'NotAllowedError'));
    const blockedPc = active.pcRegistry.instances.at(-1);
    blockedPc?.setConnectionState('connected');
    blockedPc?.emitTrack();
    await flushMicrotasks();
    expect(blockedController.state.get().phase).toBe(PlayerPhaseEnum.AUTOPLAY_BLOCKED);

    active.mediaSession.triggerAction('pause');
    await flushMicrotasks();
    expect(blockedController.state.get().phase).toBe(PlayerPhaseEnum.AUTOPLAY_BLOCKED);
    expect(getStatusText(blockedController.element)).toBe(userMessageFor(ReceiverErrorEnum.AUTOPLAY_BLOCKED));
  });

  it('stays PAUSED when a pending stream play() is aborted by pausing', async (): Promise<void> => {
    vi.useFakeTimers();
    const active = requireHarness();
    const { controller, pc, streamEl, keepAliveEl } = await setupConnectedPlayer();

    pc.setConnectionState('failed');
    await flushMicrotasks();
    await vi.advanceTimersByTimeAsync(1000);
    await flushMicrotasks();

    const reconnectedPc = active.pcRegistry.instances[1];
    if (reconnectedPc === undefined) {
      throw new Error('Expected second RTCPeerConnection');
    }
    const pendingPlay: DeferredType<void> = createDeferred();
    active.mediaHandle.setPendingPlay(streamEl, pendingPlay);

    reconnectedPc.setConnectionState('connected');
    reconnectedPc.emitTrack();
    expect(controller.state.get().phase).toBe(PlayerPhaseEnum.RECONNECTING);

    // Pausing aborts the in-flight stream play() with AbortError rather than falling into AUTOPLAY_BLOCKED.
    active.mediaSession.triggerAction('pause');
    await flushMicrotasks();

    expect(controller.state.get().phase).toBe(PlayerPhaseEnum.PAUSED);
    expect(streamEl.paused).toBe(true);
    expect(keepAliveEl.paused).toBe(true);

    pendingPlay.resolve();
    await flushMicrotasks();
    expect(controller.state.get().phase).toBe(PlayerPhaseEnum.PAUSED);
  });

  it('resumes both elements to PLAYING via media control play, Tap to play, and system keep-alive resume', async (): Promise<void> => {
    const active = requireHarness();
    const { controller, streamEl, keepAliveEl } = await setupConnectedPlayer();

    active.mediaSession.triggerAction('pause');
    await flushMicrotasks();
    active.mediaSession.triggerAction('play');
    await flushMicrotasks();

    expect(controller.state.get().phase).toBe(PlayerPhaseEnum.PLAYING);
    expect(streamEl.paused).toBe(false);
    expect(keepAliveEl.paused).toBe(false);
    expect(active.mediaSession.playbackState).toBe('playing');
    expect(active.wakeLock.activeCount()).toBe(1);
    expect(getButtonByText(controller.element, 'Tap to play').hidden).toBe(true);

    active.mediaSession.triggerAction('pause');
    await flushMicrotasks();
    getButtonByText(controller.element, 'Tap to play').click();
    await flushMicrotasks();

    expect(controller.state.get().phase).toBe(PlayerPhaseEnum.PLAYING);
    expect(streamEl.paused).toBe(false);
    expect(keepAliveEl.paused).toBe(false);

    keepAliveEl.pause();
    await flushMicrotasks();
    expect(controller.state.get().phase).toBe(PlayerPhaseEnum.PAUSED);

    await keepAliveEl.play();
    await flushMicrotasks();
    expect(controller.state.get().phase).toBe(PlayerPhaseEnum.PLAYING);
    expect(streamEl.paused).toBe(false);
    expect(keepAliveEl.paused).toBe(false);
  });

  it('checks received bytes after every resume from PAUSED without visibilitychange or online', async (): Promise<void> => {
    vi.useFakeTimers();
    const active = requireHarness();

    const resumeCases: {
      pause: (args: { keepAliveEl: HTMLAudioElement }) => void;
      resume: (args: { controller: PlayerControllerType; keepAliveEl: HTMLAudioElement }) => Promise<void>;
    }[] = [
      {
        pause: (): void => {
          active.mediaSession.triggerAction('pause');
        },
        resume: (): Promise<void> => {
          active.mediaSession.triggerAction('play');
          return Promise.resolve();
        },
      },
      {
        pause: (): void => {
          active.mediaSession.triggerAction('pause');
        },
        resume: ({ controller }): Promise<void> => {
          getButtonByText(controller.element, 'Tap to play').click();
          return Promise.resolve();
        },
      },
      {
        pause: ({ keepAliveEl }): void => {
          keepAliveEl.pause();
        },
        resume: ({ keepAliveEl }): Promise<void> => {
          return keepAliveEl.play();
        },
      },
    ];

    // Keep the page visible and reject visibilitychange/online so only the pause-resume check runs.
    const unexpectedEvents: string[] = [];
    const onVisibilityChange = (): void => {
      unexpectedEvents.push('visibilitychange');
    };
    const onOnline = (): void => {
      unexpectedEvents.push('online');
    };
    document.addEventListener('visibilitychange', onVisibilityChange);
    window.addEventListener('online', onOnline);

    try {
      for (const resumeCase of resumeCases) {
        const { controller, pc, streamEl, keepAliveEl } = await setupConnectedPlayer();
        const initialPcCount = active.pcRegistry.instances.length;
        expect(document.visibilityState).toBe('visible');

        // Flat bytes must trigger a reconnect at 2000 ms and leave the connection open at 1999 ms.
        resumeCase.pause({ keepAliveEl });
        await flushMicrotasks();
        expect(controller.state.get().phase).toBe(PlayerPhaseEnum.PAUSED);

        pc.setStats({ bytesReceived: 2000 });
        await resumeCase.resume({ controller, keepAliveEl });
        await flushMicrotasks();

        expect(controller.state.get().phase).toBe(PlayerPhaseEnum.PLAYING);
        expect(streamEl.paused).toBe(false);
        expect(keepAliveEl.paused).toBe(false);

        await vi.advanceTimersByTimeAsync(1999);
        await flushMicrotasks();
        expect(pc.close).not.toHaveBeenCalled();
        expect(active.pcRegistry.instances).toHaveLength(initialPcCount);

        await vi.advanceTimersByTimeAsync(1);
        await flushMicrotasks();
        expect(pc.close).toHaveBeenCalledTimes(1);
        expect(active.pcRegistry.instances).toHaveLength(initialPcCount + 1);

        // Growing bytes confirm traffic is flowing, so the reconnected peer connection stays open.
        const pc2 = active.pcRegistry.instances[initialPcCount];
        if (pc2 === undefined) {
          throw new Error('Expected second RTCPeerConnection');
        }
        pc2.setConnectionState('connected');
        pc2.emitTrack();
        await flushMicrotasks();
        expect(controller.state.get().phase).toBe(PlayerPhaseEnum.PLAYING);

        resumeCase.pause({ keepAliveEl });
        await flushMicrotasks();
        expect(controller.state.get().phase).toBe(PlayerPhaseEnum.PAUSED);

        pc2.setStats({ bytesReceived: 3000 });
        await resumeCase.resume({ controller, keepAliveEl });
        await flushMicrotasks();
        expect(controller.state.get().phase).toBe(PlayerPhaseEnum.PLAYING);

        pc2.setStats({ bytesReceived: 4500 });
        await vi.advanceTimersByTimeAsync(2000);
        await flushMicrotasks();

        expect(pc2.close).not.toHaveBeenCalled();
        expect(active.pcRegistry.instances).toHaveLength(initialPcCount + 1);
        expect(controller.state.get().phase).toBe(PlayerPhaseEnum.PLAYING);
        expect(unexpectedEvents).toEqual([]);

        controller.dispose();
        activeController = null;
        active.fetchHandle?.restore();
        document.body.innerHTML = '';
      }
    } finally {
      document.removeEventListener('visibilitychange', onVisibilityChange);
      window.removeEventListener('online', onOnline);
    }
  });

  it('reconnects at once instead of playing when resuming from PAUSED with an unusable connection', async (): Promise<void> => {
    const active = requireHarness();
    const { controller, pc, streamEl, keepAliveEl } = await setupConnectedPlayer();

    active.mediaSession.triggerAction('pause');
    await flushMicrotasks();

    pc.setConnectionState('disconnected');
    getButtonByText(controller.element, 'Tap to play').click();
    await flushMicrotasks();

    expect(pc.close).toHaveBeenCalledTimes(1);
    expect(active.pcRegistry.instances).toHaveLength(2);
    const secondPc = active.pcRegistry.instances[1];
    secondPc?.setConnectionState('connected');
    secondPc?.emitTrack();
    await flushMicrotasks();

    expect(controller.state.get().phase).toBe(PlayerPhaseEnum.PLAYING);
    expect(streamEl.paused).toBe(false);
    expect(keepAliveEl.paused).toBe(false);

    // Verify media control play on a closed connection and keep-alive resume on a failed connection.
    active.mediaSession.triggerAction('pause');
    await flushMicrotasks();
    secondPc?.setConnectionState('closed', false);
    active.mediaSession.triggerAction('play');
    await flushMicrotasks();

    expect(secondPc?.close).toHaveBeenCalledTimes(1);
    expect(active.pcRegistry.instances).toHaveLength(3);
    const thirdPc = active.pcRegistry.instances[2];
    thirdPc?.setConnectionState('connected');
    thirdPc?.emitTrack();
    await flushMicrotasks();
    expect(controller.state.get().phase).toBe(PlayerPhaseEnum.PLAYING);

    keepAliveEl.pause();
    await flushMicrotasks();
    thirdPc?.setConnectionState('failed', false);
    await keepAliveEl.play();
    await flushMicrotasks();

    expect(thirdPc?.close).toHaveBeenCalledTimes(1);
    expect(active.pcRegistry.instances).toHaveLength(4);
  });

  it('reconnects at once from PAUSED with no connection and plays keep-alive before the new track arrives', async (): Promise<void> => {
    const active = requireHarness();
    const pendingWhep = createDeferred<Response>();
    const { controller, pc, streamEl, keepAliveEl } = await setupConnectedPlayer({
      onWhepPost: (attemptIndex): Promise<Response> => {
        if (attemptIndex === 1) {
          return Promise.resolve(sdpResponse(REALISTIC_ANSWER_SDP, '/api/sessions/ABCDEF/whep/v1'));
        }
        return pendingWhep.promise;
      },
    });

    pc.setConnectionState('failed');
    await flushMicrotasks();
    expect(controller.state.get().phase).toBe(PlayerPhaseEnum.RECONNECTING);

    active.mediaSession.triggerAction('pause');
    await flushMicrotasks();
    expect(controller.state.get().phase).toBe(PlayerPhaseEnum.PAUSED);
    expect(keepAliveEl.paused).toBe(true);

    getButtonByText(controller.element, 'Tap to play').click();
    await flushMicrotasks();

    expect(controller.state.get().phase).toBe(PlayerPhaseEnum.RECONNECTING);
    expect(keepAliveEl.paused).toBe(false);
    expect(streamEl.paused).toBe(true);
    expect(active.fetchHandle?.requests.filter((req): boolean => req.method === 'POST')).toHaveLength(2);

    pendingWhep.resolve(sdpResponse(REALISTIC_ANSWER_SDP, '/api/sessions/ABCDEF/whep/v2'));
    await flushMicrotasks();

    const reconnectedPc = active.pcRegistry.instances[1];
    reconnectedPc?.setConnectionState('connected');
    reconnectedPc?.emitTrack();
    await flushMicrotasks();

    expect(controller.state.get().phase).toBe(PlayerPhaseEnum.PLAYING);
    expect(streamEl.paused).toBe(false);
    expect(keepAliveEl.paused).toBe(false);
  });

  it('closes a failed connection in PAUSED without replacing it until the user resumes', async (): Promise<void> => {
    vi.useFakeTimers();
    const active = requireHarness();
    const { controller, pc, streamEl, keepAliveEl } = await setupConnectedPlayer();

    active.mediaSession.triggerAction('pause');
    await flushMicrotasks();
    expect(controller.state.get().phase).toBe(PlayerPhaseEnum.PAUSED);

    pc.setConnectionState('failed');
    await flushMicrotasks();
    expect(pc.close).toHaveBeenCalledTimes(1);
    expect(controller.state.get().phase).toBe(PlayerPhaseEnum.PAUSED);

    const requestsAfterFailure = active.fetchHandle?.requests.length ?? 0;
    await vi.advanceTimersByTimeAsync(60_000);
    await flushMicrotasks();

    expect(active.pcRegistry.instances).toHaveLength(1);
    expect(active.fetchHandle?.requests).toHaveLength(requestsAfterFailure);
    expect(controller.state.get().phase).toBe(PlayerPhaseEnum.PAUSED);
    expect(streamEl.paused).toBe(true);
    expect(keepAliveEl.paused).toBe(true);

    getButtonByText(controller.element, 'Tap to play').click();
    await flushMicrotasks();

    expect(active.pcRegistry.instances).toHaveLength(2);
    const reconnectedPc = active.pcRegistry.instances[1];
    reconnectedPc?.setConnectionState('connected');
    reconnectedPc?.emitTrack();
    await flushMicrotasks();

    expect(streamEl.paused).toBe(false);
    expect(keepAliveEl.paused).toBe(false);
    expect(controller.state.get().phase).toBe(PlayerPhaseEnum.PLAYING);
  });

  it('closes a connection that stays disconnected for 5 s in PAUSED without replacing it', async (): Promise<void> => {
    vi.useFakeTimers();
    const active = requireHarness();
    const { controller, pc } = await setupConnectedPlayer();

    active.mediaSession.triggerAction('pause');
    await flushMicrotasks();

    pc.setConnectionState('disconnected');
    await vi.advanceTimersByTimeAsync(4999);
    await flushMicrotasks();
    expect(pc.close).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    await flushMicrotasks();

    expect(pc.close).toHaveBeenCalledTimes(1);
    expect(active.fetchHandle?.requests.filter((req): boolean => req.method === 'DELETE')).toHaveLength(1);
    expect(controller.state.get().phase).toBe(PlayerPhaseEnum.PAUSED);

    const requestsAfterClose = active.fetchHandle?.requests.length ?? 0;
    await vi.advanceTimersByTimeAsync(60_000);
    await flushMicrotasks();

    expect(active.pcRegistry.instances).toHaveLength(1);
    expect(active.fetchHandle?.requests).toHaveLength(requestsAfterClose);
    expect(controller.state.get().phase).toBe(PlayerPhaseEnum.PAUSED);
  });

  it('ignores a system play on keep-alive after a pause by the user', async (): Promise<void> => {
    const active = requireHarness();
    const { controller, streamEl, keepAliveEl } = await setupConnectedPlayer();
    const keepAlivePlayEvents: string[] = [];
    keepAliveEl.addEventListener('play', (): void => {
      keepAlivePlayEvents.push('play');
    });

    active.mediaSession.triggerAction('pause');
    await flushMicrotasks();
    expect(controller.state.get().phase).toBe(PlayerPhaseEnum.PAUSED);

    await keepAliveEl.play().catch((): void => undefined);
    await flushMicrotasks();

    expect(keepAlivePlayEvents).toEqual(['play']);
    expect(controller.state.get().phase).toBe(PlayerPhaseEnum.PAUSED);
    expect(streamEl.paused).toBe(true);
    expect(active.mediaSession.playbackState).toBe('paused');
    expect(active.wakeLock.activeCount()).toBe(0);
  });

  it('plays again when coming back after a system interruption and runs the received-bytes check', async (): Promise<void> => {
    vi.useFakeTimers();
    const active = requireHarness();
    const { controller, pc, streamEl, keepAliveEl } = await setupConnectedPlayer();

    keepAliveEl.pause();
    await flushMicrotasks();
    expect(controller.state.get().phase).toBe(PlayerPhaseEnum.PAUSED);

    // Coming back resumes playback and reconnects after 2000 ms if bytes stay flat.
    pc.setStats({ bytesReceived: 2000 });
    active.visibility.setVisibility('visible');
    await flushMicrotasks();

    expect(streamEl.paused).toBe(false);
    expect(keepAliveEl.paused).toBe(false);
    expect(controller.state.get().phase).toBe(PlayerPhaseEnum.PLAYING);
    expect(active.mediaSession.playbackState).toBe('playing');

    await vi.advanceTimersByTimeAsync(1999);
    await flushMicrotasks();
    expect(pc.close).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    await flushMicrotasks();
    expect(pc.close).toHaveBeenCalledTimes(1);
    expect(active.pcRegistry.instances).toHaveLength(2);

    // Growing bytes after another interruption-resume keep the connection alive.
    const pc2 = active.pcRegistry.instances[1];
    if (pc2 === undefined) {
      throw new Error('Expected second RTCPeerConnection');
    }
    pc2.setConnectionState('connected');
    pc2.emitTrack();
    await flushMicrotasks();

    keepAliveEl.pause();
    await flushMicrotasks();
    pc2.setStats({ bytesReceived: 3000 });
    active.visibility.setVisibility('visible');
    await flushMicrotasks();

    expect(controller.state.get().phase).toBe(PlayerPhaseEnum.PLAYING);
    pc2.setStats({ bytesReceived: 4500 });
    await vi.advanceTimersByTimeAsync(2000);
    await flushMicrotasks();

    expect(pc2.close).not.toHaveBeenCalled();
    expect(active.pcRegistry.instances).toHaveLength(2);

    // If the connection died during a system interruption, coming back reconnects at once.
    keepAliveEl.pause();
    await flushMicrotasks();
    pc2.setConnectionState('failed');
    await flushMicrotasks();
    expect(pc2.close).toHaveBeenCalledTimes(1);
    expect(controller.state.get().phase).toBe(PlayerPhaseEnum.PAUSED);

    active.visibility.setVisibility('visible');
    await flushMicrotasks();
    expect(active.pcRegistry.instances).toHaveLength(3);
    expect(keepAliveEl.paused).toBe(false);
    const pc3 = active.pcRegistry.instances[2];
    pc3?.setConnectionState('connected');
    pc3?.emitTrack();
    await flushMicrotasks();
    expect(controller.state.get().phase).toBe(PlayerPhaseEnum.PLAYING);
  });

  it('ignores a pause event on the stream element alone', async (): Promise<void> => {
    const active = requireHarness();
    const { controller, streamEl, keepAliveEl } = await setupConnectedPlayer();
    const pauseEvents: string[] = [];
    streamEl.addEventListener('pause', (): void => {
      pauseEvents.push('pause');
    });

    streamEl.pause();
    await flushMicrotasks();

    expect(pauseEvents).toEqual(['pause']);
    expect(controller.state.get().phase).toBe(PlayerPhaseEnum.PLAYING);
    expect(keepAliveEl.paused).toBe(false);
    expect(active.mediaSession.playbackState).toBe('playing');
    expect(active.wakeLock.activeCount()).toBe(1);
  });

  it('ends a reconnect wait, resets the attempt counter, and starts at once on visibilitychange or online', async (): Promise<void> => {
    vi.useFakeTimers();
    const active = requireHarness();
    let whepCount = 0;

    defaultReceiverFetch(active, {
      onWhepPost: (): Promise<Response> => {
        whepCount += 1;
        return Promise.resolve(jsonResponse(500, { code: ErrorCodeEnum.INTERNAL_ERROR, message: 'Server error' }));
      },
    });

    const controller = createPlayer({
      mode: SessionModeEnum.WEB,
      code: 'ABCDEF',
      name: 'TV',
      onLeave: (): void => undefined,
    });
    activeController = controller;
    await flushMicrotasks();

    // Advance past 1000 ms and 2000 ms waits so attempt is waiting on the 4000 ms timer.
    await vi.advanceTimersByTimeAsync(1000);
    await flushMicrotasks();
    await vi.advanceTimersByTimeAsync(2000);
    await flushMicrotasks();
    expect(whepCount).toBe(3);

    // Coming back starts attempt immediately and resets attempt so its own failure waits 1000 ms, not 4000 ms.
    active.visibility.setVisibility('visible');
    await flushMicrotasks();
    expect(whepCount).toBe(4);

    await vi.advanceTimersByTimeAsync(999);
    await flushMicrotasks();
    expect(whepCount).toBe(4);

    await vi.advanceTimersByTimeAsync(1);
    await flushMicrotasks();
    expect(whepCount).toBe(5);

    // Verify window online also cancels the remaining wait and starts immediately.
    await vi.advanceTimersByTimeAsync(2000);
    await flushMicrotasks();
    expect(whepCount).toBe(6);

    window.dispatchEvent(new Event('online'));
    await flushMicrotasks();
    expect(whepCount).toBe(7);
  });

  it('coalesces simultaneous visibilitychange and online events and leaves a running attempt alone', async (): Promise<void> => {
    vi.useFakeTimers();
    const active = requireHarness();
    let iceCalls = 0;
    const pendingIce = createDeferred<Response>();

    defaultReceiverFetch(active, {
      onIceServers: (attemptIndex): Promise<Response> => {
        iceCalls = attemptIndex;
        if (attemptIndex === 2) {
          return pendingIce.promise;
        }
        return Promise.resolve(jsonResponse(200, { iceServers: [], ttl: 300 }));
      },
      onWhepPost: (): Promise<Response> => {
        return Promise.resolve(jsonResponse(500, { code: ErrorCodeEnum.INTERNAL_ERROR, message: 'Fail' }));
      },
    });

    const controller = createPlayer({
      mode: SessionModeEnum.WEB,
      code: 'ABCDEF',
      name: 'TV',
      onLeave: (): void => undefined,
    });
    activeController = controller;
    await flushMicrotasks();
    expect(iceCalls).toBe(1);

    // Hidden visibilitychange must not trigger a reconnect early.
    active.visibility.setVisibility('hidden');
    await flushMicrotasks();
    expect(iceCalls).toBe(1);

    // Burst of visible + online while waiting starts only one attempt.
    active.visibility.setVisibility('visible');
    window.dispatchEvent(new Event('online'));
    active.visibility.setVisibility('visible');
    await flushMicrotasks();
    expect(iceCalls).toBe(2);

    // Firing again while attempt 2 is still in flight leaves it alone.
    window.dispatchEvent(new Event('online'));
    active.visibility.setVisibility('visible');
    await flushMicrotasks();
    expect(iceCalls).toBe(2);
    const iceRequests = active.fetchHandle?.requests.filter((req): boolean => req.url === '/api/ice-servers') ?? [];
    expect(iceRequests).toHaveLength(2);
    expect(iceRequests[1]?.signal?.aborted).toBe(false);

    pendingIce.resolve(jsonResponse(200, { iceServers: [], ttl: 300 }));
    await flushMicrotasks();
  });

  it('reconnects at once without the first wait when connected but connectionState is disconnected, failed, or closed', async (): Promise<void> => {
    vi.useFakeTimers();
    const active = requireHarness();
    const { pc } = await setupConnectedPlayer();

    pc.setConnectionState('disconnected');
    active.visibility.setVisibility('visible');
    await flushMicrotasks();
    expect(pc.close).toHaveBeenCalledTimes(1);
    expect(active.pcRegistry.instances).toHaveLength(2);

    const pc2 = active.pcRegistry.instances[1];
    pc2?.setConnectionState('connected');
    pc2?.emitTrack();
    await flushMicrotasks();

    pc2?.setConnectionState('failed', false);
    window.dispatchEvent(new Event('online'));
    await flushMicrotasks();
    expect(pc2?.close).toHaveBeenCalledTimes(1);
    expect(active.pcRegistry.instances).toHaveLength(3);

    const pc3 = active.pcRegistry.instances[2];
    pc3?.setConnectionState('connected');
    pc3?.emitTrack();
    await flushMicrotasks();

    pc3?.setConnectionState('closed', false);
    active.visibility.setVisibility('visible');
    await flushMicrotasks();
    expect(pc3?.close).toHaveBeenCalledTimes(1);
    expect(active.pcRegistry.instances).toHaveLength(4);
  });

  it('plays any paused element on resume when connected and reconnects if received bytes stay flat for 2000 ms', async (): Promise<void> => {
    vi.useFakeTimers();
    const active = requireHarness();
    const { pc, streamEl, keepAliveEl } = await setupConnectedPlayer();

    // Pause stream element without changing player phase, and keep bytes flat across 2000 ms.
    streamEl.pause();
    await flushMicrotasks();
    pc.setStats({ bytesReceived: 2000 });

    active.visibility.setVisibility('visible');
    window.dispatchEvent(new Event('online'));
    await flushMicrotasks();

    expect(streamEl.paused).toBe(false);

    await vi.advanceTimersByTimeAsync(1999);
    await flushMicrotasks();
    expect(pc.close).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    await flushMicrotasks();

    // Simultaneous visibilitychange and online must trigger only one check and one reconnect.
    expect(pc.close).toHaveBeenCalledTimes(1);
    expect(active.pcRegistry.instances).toHaveLength(2);
    expect(active.fetchHandle?.requests.filter((req): boolean => req.method === 'DELETE')).toHaveLength(1);

    // Alive connection: growing bytes keep the same peer connection and resume a paused keep-alive element.
    const pc2 = active.pcRegistry.instances[1];
    if (pc2 === undefined) {
      throw new Error('Expected second RTCPeerConnection');
    }
    pc2.setConnectionState('connected');
    pc2.emitTrack();
    await flushMicrotasks();

    keepAliveEl.pause();
    await flushMicrotasks();
    pc2.setStats({ bytesReceived: 3000 });
    active.visibility.setVisibility('visible');
    await flushMicrotasks();

    expect(keepAliveEl.paused).toBe(false);
    pc2.setStats({ bytesReceived: 4500 });
    await vi.advanceTimersByTimeAsync(2000);
    await flushMicrotasks();

    expect(pc2.close).not.toHaveBeenCalled();
    expect(active.pcRegistry.instances).toHaveLength(2);
  });

  it('does nothing on visibilitychange or online in ERROR, CONNECTING, or PAUSED by user', async (): Promise<void> => {
    const active = requireHarness();
    const documentEvents: string[] = [];
    const windowEvents: string[] = [];
    document.addEventListener('visibilitychange', (): void => {
      documentEvents.push(document.visibilityState);
    });
    window.addEventListener('online', (): void => {
      windowEvents.push('online');
    });

    // CONNECTING: pending ice-servers request must not be replaced or duplicated.
    const pendingIce = createDeferred<Response>();
    defaultReceiverFetch(active, { onIceServers: (): Promise<Response> => pendingIce.promise });
    const connectingController = createPlayer({
      mode: SessionModeEnum.WEB,
      code: 'ABCDEF',
      name: 'TV',
      onLeave: (): void => undefined,
    });
    activeController = connectingController;
    await flushMicrotasks();

    const requestsInConnecting = active.fetchHandle?.requests.length ?? 0;
    active.visibility.setVisibility('visible');
    window.dispatchEvent(new Event('online'));
    await flushMicrotasks();

    expect(documentEvents).toEqual(['visible']);
    expect(windowEvents).toEqual(['online']);
    expect(active.fetchHandle?.requests).toHaveLength(requestsInConnecting);
    expect(connectingController.state.get().phase).toBe(PlayerPhaseEnum.CONNECTING);
    connectingController.dispose();
    activeController = null;
    document.body.innerHTML = '';

    // ERROR: SESSION_NOT_FOUND leaves phase in ERROR without restarting.
    active.fetchHandle?.restore();
    defaultReceiverFetch(active, {
      onWhepPost: (): Promise<Response> =>
        Promise.resolve(jsonResponse(404, { code: ErrorCodeEnum.SESSION_NOT_FOUND, message: 'Gone' })),
    });
    const errorController = createPlayer({
      mode: SessionModeEnum.WEB,
      code: 'ABCDEF',
      name: 'TV',
      onLeave: (): void => undefined,
    });
    activeController = errorController;
    await flushMicrotasks();
    expect(errorController.state.get().phase).toBe(PlayerPhaseEnum.ERROR);

    const requestsInError = active.fetchHandle?.requests.length ?? 0;
    active.visibility.setVisibility('visible');
    window.dispatchEvent(new Event('online'));
    await flushMicrotasks();
    expect(documentEvents).toEqual(['visible', 'visible']);
    expect(windowEvents).toEqual(['online', 'online']);
    expect(active.fetchHandle?.requests).toHaveLength(requestsInError);
    expect(errorController.state.get().phase).toBe(PlayerPhaseEnum.ERROR);
    errorController.dispose();
    activeController = null;
    document.body.innerHTML = '';

    // PAUSED by user: even with a disconnected peer, visibilitychange and online do nothing.
    active.fetchHandle?.restore();
    const { controller: pausedController, pc, streamEl, keepAliveEl } = await setupConnectedPlayer();
    active.mediaSession.triggerAction('pause');
    await flushMicrotasks();
    pc.setConnectionState('disconnected', false);

    const requestsWhilePaused = active.fetchHandle?.requests.length ?? 0;
    const connectionsWhilePaused = active.pcRegistry.instances.length;
    active.visibility.setVisibility('visible');
    window.dispatchEvent(new Event('online'));
    await flushMicrotasks();

    expect(documentEvents).toEqual(['visible', 'visible', 'visible']);
    expect(windowEvents).toEqual(['online', 'online', 'online']);
    expect(pausedController.state.get().phase).toBe(PlayerPhaseEnum.PAUSED);
    expect(streamEl.paused).toBe(true);
    expect(keepAliveEl.paused).toBe(true);
    expect(pc.close).not.toHaveBeenCalled();
    expect(active.pcRegistry.instances).toHaveLength(connectionsWhilePaused);
    expect(active.fetchHandle?.requests).toHaveLength(requestsWhilePaused);
  });

  it('errors immediately on initial SESSION_FULL or RATE_LIMITED and on any SESSION_NOT_FOUND', async (): Promise<void> => {
    vi.useFakeTimers();
    const active = requireHarness();

    for (const testCase of [
      { status: 409, code: ErrorCodeEnum.SESSION_FULL, expected: ReceiverErrorEnum.SESSION_FULL },
      { status: 429, code: ErrorCodeEnum.RATE_LIMITED, expected: ReceiverErrorEnum.RATE_LIMITED },
    ]) {
      defaultReceiverFetch(active, {
        onWhepPost: (): Promise<Response> =>
          Promise.resolve(jsonResponse(testCase.status, { code: testCase.code, message: 'Blocked' })),
      });
      const controller = createPlayer({
        mode: SessionModeEnum.WEB,
        code: 'ABCDEF',
        name: 'TV',
        onLeave: (): void => undefined,
      });
      await flushMicrotasks();

      expect(controller.state.get().phase).toBe(PlayerPhaseEnum.ERROR);
      expect(controller.state.get().errorKind).toBe(testCase.expected);

      const countBeforeWait = active.fetchHandle?.requests.length ?? 0;
      await vi.advanceTimersByTimeAsync(30_000);
      await flushMicrotasks();
      expect(active.fetchHandle?.requests).toHaveLength(countBeforeWait);

      controller.dispose();
      active.fetchHandle?.restore();
      document.body.innerHTML = '';
    }

    // SESSION_NOT_FOUND during reconnect after being connected still errors immediately.
    const { controller: connectedController, pc } = await setupConnectedPlayer({
      onWhepPost: (attemptIndex): Promise<Response> => {
        if (attemptIndex === 1) {
          return Promise.resolve(sdpResponse(REALISTIC_ANSWER_SDP, '/api/sessions/ABCDEF/whep/v1'));
        }
        return Promise.resolve(jsonResponse(404, { code: ErrorCodeEnum.SESSION_NOT_FOUND, message: 'Ended' }));
      },
    });
    pc.setConnectionState('failed');
    await flushMicrotasks();
    await vi.advanceTimersByTimeAsync(1000);
    await flushMicrotasks();

    expect(connectedController.state.get().phase).toBe(PlayerPhaseEnum.ERROR);
    expect(connectedController.state.get().errorKind).toBe(ReceiverErrorEnum.SESSION_NOT_FOUND);
  });

  it('retries SESSION_FULL and RATE_LIMITED during reconnect and errors on the fifth consecutive failure', async (): Promise<void> => {
    vi.useFakeTimers();
    const active = requireHarness();

    for (const testCase of [
      { status: 409, code: ErrorCodeEnum.SESSION_FULL, expected: ReceiverErrorEnum.SESSION_FULL },
      { status: 429, code: ErrorCodeEnum.RATE_LIMITED, expected: ReceiverErrorEnum.RATE_LIMITED },
    ]) {
      const { controller, pc } = await setupConnectedPlayer({
        onWhepPost: (attemptIndex): Promise<Response> => {
          if (attemptIndex === 1) {
            return Promise.resolve(sdpResponse(REALISTIC_ANSWER_SDP, '/api/sessions/ABCDEF/whep/v1'));
          }
          return Promise.resolve(jsonResponse(testCase.status, { code: testCase.code, message: 'Retry me' }));
        },
      });

      pc.setConnectionState('failed');
      await flushMicrotasks();

      const waits = [1000, 2000, 4000, 8000, 15000];
      for (let index = 0; index < 4; index += 1) {
        const waitMs = waits[index] ?? 15000;
        await vi.advanceTimersByTimeAsync(waitMs);
        await flushMicrotasks();
        expect(controller.state.get().phase).toBe(PlayerPhaseEnum.RECONNECTING);
      }

      await vi.advanceTimersByTimeAsync(waits[4] ?? 15000);
      await flushMicrotasks();
      expect(controller.state.get().phase).toBe(PlayerPhaseEnum.ERROR);
      expect(controller.state.get().errorKind).toBe(testCase.expected);

      controller.dispose();
      activeController = null;
      active.fetchHandle?.restore();
      document.body.innerHTML = '';
    }
  });

  it('shares one consecutive failure counter between SESSION_FULL and RATE_LIMITED and keeps it across resume', async (): Promise<void> => {
    vi.useFakeTimers();
    const active = requireHarness();

    const { controller, pc } = await setupConnectedPlayer({
      onWhepPost: (attemptIndex): Promise<Response> => {
        if (attemptIndex === 1) {
          return Promise.resolve(sdpResponse(REALISTIC_ANSWER_SDP, '/api/sessions/ABCDEF/whep/v1'));
        }
        if (attemptIndex % 2 === 1) {
          return Promise.resolve(jsonResponse(429, { code: ErrorCodeEnum.RATE_LIMITED, message: 'Slow down' }));
        }
        return Promise.resolve(jsonResponse(409, { code: ErrorCodeEnum.SESSION_FULL, message: 'Full' }));
      },
    });

    pc.setConnectionState('failed');
    await flushMicrotasks();

    // Attempts 2..4 (SESSION_FULL, RATE_LIMITED, SESSION_FULL) leave phase RECONNECTING and schedule 8000 ms.
    for (const waitMs of [1000, 2000, 4000]) {
      await vi.advanceTimersByTimeAsync(waitMs);
      await flushMicrotasks();
      expect(controller.state.get().phase).toBe(PlayerPhaseEnum.RECONNECTING);
    }

    // Coming back starts attempt 5 immediately (RATE_LIMITED) and resets the backoff timer to 1000 ms,
    // while keeping the shared consecutive counter at 4 so the next failure hits ERROR.
    active.visibility.setVisibility('visible');
    await flushMicrotasks();
    expect(controller.state.get().phase).toBe(PlayerPhaseEnum.RECONNECTING);
    expect(active.fetchHandle?.requests.filter((req): boolean => req.method === 'POST')).toHaveLength(5);

    await vi.advanceTimersByTimeAsync(999);
    await flushMicrotasks();
    expect(active.fetchHandle?.requests.filter((req): boolean => req.method === 'POST')).toHaveLength(5);

    await vi.advanceTimersByTimeAsync(1);
    await flushMicrotasks();
    expect(controller.state.get().phase).toBe(PlayerPhaseEnum.ERROR);
    expect(controller.state.get().errorKind).toBe(ReceiverErrorEnum.SESSION_FULL);
  });

  it('resets the shared SESSION_FULL and RATE_LIMITED failure count when playing again after a pause', async (): Promise<void> => {
    vi.useFakeTimers();
    const active = requireHarness();

    const { controller, pc } = await setupConnectedPlayer({
      onWhepPost: (attemptIndex): Promise<Response> => {
        if (attemptIndex === 1) {
          return Promise.resolve(sdpResponse(REALISTIC_ANSWER_SDP, '/api/sessions/ABCDEF/whep/v1'));
        }
        if (attemptIndex % 2 === 1) {
          return Promise.resolve(jsonResponse(429, { code: ErrorCodeEnum.RATE_LIMITED, message: 'Slow down' }));
        }
        return Promise.resolve(jsonResponse(409, { code: ErrorCodeEnum.SESSION_FULL, message: 'Full' }));
      },
    });

    pc.setConnectionState('failed');
    await flushMicrotasks();

    // Four shared failures leave the player reconnecting; pausing cancels the 15000 ms timer.
    for (const waitMs of [1000, 2000, 4000, 8000]) {
      await vi.advanceTimersByTimeAsync(waitMs);
      await flushMicrotasks();
      expect(controller.state.get().phase).toBe(PlayerPhaseEnum.RECONNECTING);
    }
    expect(active.fetchHandle?.requests.filter((req): boolean => req.method === 'POST')).toHaveLength(5);

    active.mediaSession.triggerAction('pause');
    await flushMicrotasks();
    expect(controller.state.get().phase).toBe(PlayerPhaseEnum.PAUSED);

    // Playing again resets both the backoff wait and the shared failure counter, so attempt 6 fires immediately.
    getButtonByText(controller.element, 'Tap to play').click();
    await flushMicrotasks();
    expect(controller.state.get().phase).toBe(PlayerPhaseEnum.RECONNECTING);
    expect(active.fetchHandle?.requests.filter((req): boolean => req.method === 'POST')).toHaveLength(6);

    // Five consecutive failures after resuming are required to surface ERROR, so four leave phase RECONNECTING.
    for (const waitMs of [1000, 2000, 4000]) {
      await vi.advanceTimersByTimeAsync(waitMs);
      await flushMicrotasks();
      expect(controller.state.get().phase).toBe(PlayerPhaseEnum.RECONNECTING);
    }
    expect(active.fetchHandle?.requests.filter((req): boolean => req.method === 'POST')).toHaveLength(9);

    await vi.advanceTimersByTimeAsync(8000);
    await flushMicrotasks();
    expect(active.fetchHandle?.requests.filter((req): boolean => req.method === 'POST')).toHaveLength(10);
    expect(controller.state.get().phase).toBe(PlayerPhaseEnum.ERROR);
    expect(controller.state.get().errorKind).toBe(ReceiverErrorEnum.SESSION_FULL);
  });

  it('resets the consecutive SESSION_FULL failure count when another retriable error occurs in between', async (): Promise<void> => {
    vi.useFakeTimers();
    const active = requireHarness();

    const { controller, pc } = await setupConnectedPlayer({
      onWhepPost: (attemptIndex): Promise<Response> => {
        if (attemptIndex === 1) {
          return Promise.resolve(sdpResponse(REALISTIC_ANSWER_SDP, '/api/sessions/ABCDEF/whep/v1'));
        }
        if (attemptIndex === 5) {
          return Promise.resolve(jsonResponse(504, { code: ErrorCodeEnum.SENDER_TIMEOUT, message: 'Timeout' }));
        }
        return Promise.resolve(jsonResponse(409, { code: ErrorCodeEnum.SESSION_FULL, message: 'Full' }));
      },
    });

    pc.setConnectionState('failed');
    await flushMicrotasks();

    for (const waitMs of [1000, 2000, 4000, 8000, 15000, 15000]) {
      await vi.advanceTimersByTimeAsync(waitMs);
      await flushMicrotasks();
    }

    // Attempts 2..4 (3 SESSION_FULL), attempt 5 (TIMEOUT), attempts 6..7 (2 SESSION_FULL): still < 5 in a row.
    expect(controller.state.get().phase).toBe(PlayerPhaseEnum.RECONNECTING);
    expect(active.fetchHandle?.requests.filter((req): boolean => req.method === 'POST')).toHaveLength(7);
  });

  it('closes the peer connection before DELETE is answered on every teardown including leave()', async (): Promise<void> => {
    vi.useFakeTimers();
    const active = requireHarness();
    const hangingDelete = createDeferred<Response>();

    const { controller, pc, onLeave } = await setupConnectedPlayer({
      onDelete: (): Promise<Response> => hangingDelete.promise,
    });

    // Failure teardown closes pc and moves on while DELETE is still pending.
    pc.setConnectionState('failed');
    await flushMicrotasks();

    expect(pc.close).toHaveBeenCalledTimes(1);
    expect(
      active.fetchHandle?.requests.filter((req): boolean => req.method === 'DELETE').map((req): string => req.url),
    ).toEqual(['/api/sessions/ABCDEF/whep/v1']);
    expect(controller.state.get().phase).toBe(PlayerPhaseEnum.RECONNECTING);

    await vi.advanceTimersByTimeAsync(1000);
    await flushMicrotasks();

    const secondPc = active.pcRegistry.instances[1];
    if (secondPc === undefined) {
      throw new Error('Expected second RTCPeerConnection');
    }
    secondPc.setConnectionState('connected');
    secondPc.emitTrack();
    await flushMicrotasks();
    expect(controller.state.get().phase).toBe(PlayerPhaseEnum.PLAYING);

    // retry() teardown closes secondPc before its DELETE resolves and starts attempt 3 at once.
    controller.retry();
    await flushMicrotasks();
    expect(secondPc.close).toHaveBeenCalledTimes(1);
    expect(
      active.fetchHandle?.requests.filter((req): boolean => req.method === 'DELETE').map((req): string => req.url),
    ).toEqual(['/api/sessions/ABCDEF/whep/v1', '/api/sessions/ABCDEF/whep/v2']);

    const thirdPc = active.pcRegistry.instances[2];
    if (thirdPc === undefined) {
      throw new Error('Expected third RTCPeerConnection');
    }
    thirdPc.setConnectionState('connected');
    thirdPc.emitTrack();
    await flushMicrotasks();

    // leave() teardown closes thirdPc and notifies onLeave before DELETE is answered.
    controller.leave();
    activeController = null;
    await flushMicrotasks();

    expect(thirdPc.close).toHaveBeenCalledTimes(1);
    expect(onLeave).toHaveBeenCalledTimes(1);
    expect(
      active.fetchHandle?.requests.filter((req): boolean => req.method === 'DELETE').map((req): string => req.url),
    ).toEqual(['/api/sessions/ABCDEF/whep/v1', '/api/sessions/ABCDEF/whep/v2', '/api/sessions/ABCDEF/whep/v3']);

    // dispose() teardown also closes its peer connection without awaiting DELETE.
    document.body.innerHTML = '';
    active.fetchHandle?.restore();
    const disposeSetup = await setupConnectedPlayer({
      onDelete: (): Promise<Response> => hangingDelete.promise,
    });
    disposeSetup.controller.dispose();
    activeController = null;
    await flushMicrotasks();

    expect(disposeSetup.pc.close).toHaveBeenCalledTimes(1);
    expect(active.fetchHandle?.requests.filter((req): boolean => req.method === 'DELETE')).toHaveLength(1);
  });

  it('cleans up listeners, timers, media controls, blob URLs, audio elements, and running checks on dispose() and leave()', async (): Promise<void> => {
    vi.useFakeTimers();
    const active = requireHarness();
    const { controller, pc, streamEl, keepAliveEl } = await setupConnectedPlayer();
    const blobUrl = keepAliveEl.src;

    // Start an active 2000 ms resume check, then dispose() while it is running.
    pc.setStats({ bytesReceived: 1000 });
    active.visibility.setVisibility('visible');
    await flushMicrotasks();

    const statsCountAtDispose = pc.getStats.mock.calls.length;
    expect(statsCountAtDispose).toBeGreaterThanOrEqual(1);

    controller.dispose();
    activeController = null;
    await flushMicrotasks();

    const requestCountAfterDispose = active.fetchHandle?.requests.length ?? 0;

    expect(document.querySelectorAll('audio')).toHaveLength(0);
    expect(streamEl.paused).toBe(true);
    expect(keepAliveEl.paused).toBe(true);
    expect(active.objectUrls.revoked).toContain(blobUrl);
    expect(active.mediaSession.metadata).toBeNull();
    expect(active.mediaSession.playbackState).toBe('none');
    expect(active.mediaSession.setActionHandlerSpy).toHaveBeenCalledWith('play', null);
    expect(active.mediaSession.setActionHandlerSpy).toHaveBeenCalledWith('pause', null);
    expect(active.wakeLock.activeCount()).toBe(0);

    // Advance timers, fire visibility/online, and fire media events to confirm nothing stays wired.
    await vi.advanceTimersByTimeAsync(60_000);
    active.visibility.setVisibility('visible');
    window.dispatchEvent(new Event('online'));
    await keepAliveEl.play();
    keepAliveEl.pause();
    active.mediaSession.triggerAction('play');
    active.mediaSession.triggerAction('pause');
    await flushMicrotasks();

    expect(pc.getStats).toHaveBeenCalledTimes(statsCountAtDispose);
    expect(active.fetchHandle?.requests).toHaveLength(requestCountAfterDispose);
    expect(active.pcRegistry.instances).toHaveLength(1);

    // Dispose while an async getStats() call inside the resume check is still pending.
    document.body.innerHTML = '';
    active.fetchHandle?.restore();
    const pendingSetup = await setupConnectedPlayer();
    const deferredStats = createDeferred<RTCStatsReport>();
    pendingSetup.pc.getStats.mockReturnValueOnce(deferredStats.promise);

    active.visibility.setVisibility('visible');
    await flushMicrotasks();
    pendingSetup.controller.dispose();
    activeController = null;
    await flushMicrotasks();

    const pcCountBeforeDeferredResolves = active.pcRegistry.instances.length;
    const report = new Map<string, Record<string, unknown>>([
      ['inbound-audio', { id: 'inbound-audio', type: 'inbound-rtp', kind: 'audio', bytesReceived: 500 }],
    ]);
    deferredStats.resolve(report);
    await vi.advanceTimersByTimeAsync(2000);
    await flushMicrotasks();
    expect(active.pcRegistry.instances).toHaveLength(pcCountBeforeDeferredResolves);

    // Verify leave() performs the same full teardown and notifies onLeave.
    document.body.innerHTML = '';
    active.fetchHandle?.restore();
    const leaveSetup = await setupConnectedPlayer();
    const leaveBlobUrl = leaveSetup.keepAliveEl.src;

    leaveSetup.controller.leave();
    activeController = null;
    await flushMicrotasks();

    expect(leaveSetup.onLeave).toHaveBeenCalledTimes(1);
    expect(document.querySelectorAll('audio')).toHaveLength(0);
    expect(active.objectUrls.revoked).toContain(leaveBlobUrl);
    expect(active.mediaSession.playbackState).toBe('none');
  });

  it('keeps the 5 s grace period after disconnected and stays connected if recovered before 5 s', async (): Promise<void> => {
    vi.useFakeTimers();
    const active = requireHarness();
    const { controller, pc } = await setupConnectedPlayer();

    pc.setConnectionState('disconnected');
    await vi.advanceTimersByTimeAsync(4000);
    await flushMicrotasks();
    expect(pc.close).not.toHaveBeenCalled();
    expect(controller.state.get().phase).toBe(PlayerPhaseEnum.PLAYING);

    pc.setConnectionState('connected');
    await vi.advanceTimersByTimeAsync(5000);
    await flushMicrotasks();
    expect(pc.close).not.toHaveBeenCalled();
    expect(controller.state.get().phase).toBe(PlayerPhaseEnum.PLAYING);

    pc.setConnectionState('disconnected');
    await vi.advanceTimersByTimeAsync(4999);
    await flushMicrotasks();
    expect(pc.close).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    await flushMicrotasks();
    expect(pc.close).toHaveBeenCalledTimes(1);
    expect(controller.state.get().phase).toBe(PlayerPhaseEnum.RECONNECTING);
    expect(active.pcRegistry.instances).toHaveLength(1);
  });

  it('retries retriable failures with 1, 2, 4, 8, and 15 s waits and caps at 15 s', async (): Promise<void> => {
    vi.useFakeTimers();
    const active = requireHarness();
    let whepAttempts = 0;

    defaultReceiverFetch(active, {
      onWhepPost: (): Promise<Response> => {
        whepAttempts += 1;
        return Promise.resolve(jsonResponse(500, { code: ErrorCodeEnum.INTERNAL_ERROR, message: 'Server down' }));
      },
    });

    const controller = createPlayer({
      mode: SessionModeEnum.WEB,
      code: 'ABCDEF',
      name: 'TV',
      onLeave: (): void => undefined,
    });
    activeController = controller;
    await flushMicrotasks();
    expect(whepAttempts).toBe(1);

    const expectedWaits = [1000, 2000, 4000, 8000, 15000, 15000];
    for (const [index, waitMs] of expectedWaits.entries()) {
      await vi.advanceTimersByTimeAsync(waitMs - 1);
      await flushMicrotasks();
      expect(whepAttempts).toBe(index + 1);

      await vi.advanceTimersByTimeAsync(1);
      await flushMicrotasks();
      expect(whepAttempts).toBe(index + 2);
    }
  });

  it('polls and renders playback stats while PLAYING', async (): Promise<void> => {
    vi.useFakeTimers();
    const { controller, pc } = await setupConnectedPlayer();

    pc.setStats({
      bytesReceived: 10_000,
      packetsLost: 2,
      jitter: 0.012,
      jitterBufferDelay: 0.4,
      jitterBufferEmittedCount: 10,
      timestamp: 1000,
    });
    await vi.advanceTimersByTimeAsync(1000);
    await flushMicrotasks();

    pc.setStats({
      bytesReceived: 26_000,
      packetsLost: 3,
      jitter: 0.015,
      jitterBufferDelay: 0.5,
      jitterBufferEmittedCount: 20,
      timestamp: 2000,
    });
    await vi.advanceTimersByTimeAsync(1000);
    await flushMicrotasks();

    expect(controller.state.get().stats).toEqual({
      bitrateKbps: 128,
      packetsLost: 3,
      jitterMs: 15,
      jitterBufferMs: 25,
    });

    const statsEl = controller.element.querySelector<HTMLElement>('dl.stats');
    expect(statsEl).not.toBeNull();
    expect(statsEl?.hidden).toBe(false);
    expect(statsEl?.textContent).toContain('128 kbps');
  });

  it('changes only the stream element volume when adjusting the volume slider', async (): Promise<void> => {
    const { controller, streamEl, keepAliveEl } = await setupConnectedPlayer();
    const slider = controller.element.querySelector<HTMLInputElement>('input.volume');
    if (slider === null) {
      throw new Error('Expected volume slider element');
    }

    slider.value = '35';
    slider.dispatchEvent(new Event('input'));

    expect(streamEl.volume).toBeCloseTo(0.35);
    expect(keepAliveEl.volume).toBe(1);
  });

  it('ignores a system keep-alive play after user resume and user pause', async (): Promise<void> => {
    const active = requireHarness();
    const { controller, streamEl, keepAliveEl } = await setupConnectedPlayer();

    // System interrupts playback, then the user resumes and later pauses explicitly.
    keepAliveEl.pause();
    await flushMicrotasks();
    expect(controller.state.get().phase).toBe(PlayerPhaseEnum.PAUSED);

    getButtonByText(controller.element, 'Tap to play').click();
    await flushMicrotasks();
    expect(controller.state.get().phase).toBe(PlayerPhaseEnum.PLAYING);

    active.mediaSession.triggerAction('pause');
    await flushMicrotasks();
    expect(controller.state.get().phase).toBe(PlayerPhaseEnum.PAUSED);

    await keepAliveEl.play().catch((): void => undefined);
    await flushMicrotasks();

    expect(controller.state.get().phase).toBe(PlayerPhaseEnum.PAUSED);
    expect(streamEl.paused).toBe(true);
    expect(active.mediaSession.playbackState).toBe('paused');
    expect(active.wakeLock.activeCount()).toBe(0);
  });

  it('ignores a cancelled connection attempt that finishes after resuming playback', async (): Promise<void> => {
    vi.useFakeTimers();
    const active = requireHarness();
    const { controller, pc } = await setupConnectedPlayer();

    pc.setConnectionState('failed');
    await flushMicrotasks();

    // Pause while the reconnect attempt is gathering ICE candidates, then start a fresh attempt.
    active.pcRegistry.setNextOptions({ manualGathering: true });
    await vi.advanceTimersByTimeAsync(1000);
    await flushMicrotasks();

    const cancelledPc = active.pcRegistry.instances[1];
    if (cancelledPc === undefined) {
      throw new Error('Expected second RTCPeerConnection');
    }

    active.mediaSession.triggerAction('pause');
    await flushMicrotasks();
    expect(controller.state.get().phase).toBe(PlayerPhaseEnum.PAUSED);

    getButtonByText(controller.element, 'Tap to play').click();
    await flushMicrotasks();

    const activePc = active.pcRegistry.instances[2];
    if (activePc === undefined) {
      throw new Error('Expected third RTCPeerConnection');
    }
    activePc.setConnectionState('connected');
    activePc.emitTrack();
    await flushMicrotasks();
    expect(controller.state.get().phase).toBe(PlayerPhaseEnum.PLAYING);

    // Completing gathering lets the cancelled attempt reject; it must not retry or disturb activePc.
    cancelledPc.completeGathering();
    await flushMicrotasks();
    await vi.advanceTimersByTimeAsync(5000);
    await flushMicrotasks();

    expect(controller.state.get().phase).toBe(PlayerPhaseEnum.PLAYING);
    expect(active.pcRegistry.instances).toHaveLength(3);
    expect(cancelledPc.close).toHaveBeenCalledTimes(1);
    expect(activePc.close).not.toHaveBeenCalled();
  });

  it('ignores fatal and limit errors from a cancelled attempt after playing again', async (): Promise<void> => {
    vi.useFakeTimers();
    const active = requireHarness();

    // A fatal error from a cancelled attempt must not replace a live connection with the error page.
    const pendingFatalWhep = createDeferred<Response>();
    const { controller: liveController, pc: liveInitialPc } = await setupConnectedPlayer({
      onWhepPost: (attemptIndex): Promise<Response> => {
        if (attemptIndex === 2) {
          return pendingFatalWhep.promise;
        }
        const location = `/api/sessions/ABCDEF/whep/v${String(attemptIndex)}`;
        return Promise.resolve(sdpResponse(REALISTIC_ANSWER_SDP, location));
      },
    });

    liveInitialPc.setConnectionState('failed');
    await flushMicrotasks();
    await vi.advanceTimersByTimeAsync(1000);
    await flushMicrotasks();

    active.mediaSession.triggerAction('pause');
    await flushMicrotasks();
    getButtonByText(liveController.element, 'Tap to play').click();
    await flushMicrotasks();

    const livePc = active.pcRegistry.instances[2];
    if (livePc === undefined) {
      throw new Error('Expected third RTCPeerConnection');
    }
    livePc.setConnectionState('connected');
    livePc.emitTrack();
    await flushMicrotasks();
    expect(liveController.state.get().phase).toBe(PlayerPhaseEnum.PLAYING);

    pendingFatalWhep.resolve(jsonResponse(404, { code: ErrorCodeEnum.SESSION_NOT_FOUND, message: 'Gone' }));
    await flushMicrotasks();

    expect(liveController.state.get().phase).toBe(PlayerPhaseEnum.PLAYING);
    expect(livePc.close).not.toHaveBeenCalled();

    liveController.dispose();
    activeController = null;
    active.fetchHandle?.restore();
    document.body.innerHTML = '';

    // A limit error from a cancelled attempt must not advance the consecutive counter or alter waits.
    const pendingLimitWhep = createDeferred<Response>();
    const { controller: limitController, pc: limitInitialPc } = await setupConnectedPlayer({
      onWhepPost: (attemptIndex): Promise<Response> => {
        if (attemptIndex === 2) {
          return pendingLimitWhep.promise;
        }
        if (attemptIndex === 1) {
          return Promise.resolve(sdpResponse(REALISTIC_ANSWER_SDP, '/api/sessions/ABCDEF/whep/v1'));
        }
        return Promise.resolve(jsonResponse(409, { code: ErrorCodeEnum.SESSION_FULL, message: 'Full' }));
      },
    });

    limitInitialPc.setConnectionState('failed');
    await flushMicrotasks();
    await vi.advanceTimersByTimeAsync(1000);
    await flushMicrotasks();

    active.mediaSession.triggerAction('pause');
    await flushMicrotasks();
    getButtonByText(limitController.element, 'Tap to play').click();
    await flushMicrotasks();

    expect(limitController.state.get().phase).toBe(PlayerPhaseEnum.RECONNECTING);
    const postsAfterPlayAgain =
      active.fetchHandle?.requests.filter((req): boolean => req.method === 'POST').length ?? 0;

    pendingLimitWhep.resolve(jsonResponse(409, { code: ErrorCodeEnum.SESSION_FULL, message: 'Full' }));
    await flushMicrotasks();

    await vi.advanceTimersByTimeAsync(1000);
    await flushMicrotasks();
    expect(active.fetchHandle?.requests.filter((req): boolean => req.method === 'POST')).toHaveLength(
      postsAfterPlayAgain + 1,
    );

    for (const waitMs of [2000, 4000]) {
      await vi.advanceTimersByTimeAsync(waitMs);
      await flushMicrotasks();
    }
    expect(limitController.state.get().phase).toBe(PlayerPhaseEnum.RECONNECTING);

    await vi.advanceTimersByTimeAsync(8000);
    await flushMicrotasks();
    expect(limitController.state.get().phase).toBe(PlayerPhaseEnum.ERROR);
    expect(limitController.state.get().errorKind).toBe(ReceiverErrorEnum.SESSION_FULL);
  });

  it('ignores a track arriving while PAUSED without playing or changing phase', async (): Promise<void> => {
    const active = requireHarness();
    const { controller, pc, streamEl, keepAliveEl } = await setupConnectedPlayer();

    active.mediaSession.triggerAction('pause');
    await flushMicrotasks();
    expect(controller.state.get().phase).toBe(PlayerPhaseEnum.PAUSED);

    const streamPlayCount = active.mediaHandle.getPlayCount(streamEl);
    const keepAlivePlayCount = active.mediaHandle.getPlayCount(keepAliveEl);
    const staleStream = new MediaStream();

    pc.emitTrack(staleStream);
    await flushMicrotasks();

    expect(controller.state.get().phase).toBe(PlayerPhaseEnum.PAUSED);
    expect(streamEl.paused).toBe(true);
    expect(keepAliveEl.paused).toBe(true);
    expect(streamEl.srcObject).not.toBe(staleStream);
    expect(active.mediaHandle.getPlayCount(streamEl)).toBe(streamPlayCount);
    expect(active.mediaHandle.getPlayCount(keepAliveEl)).toBe(keepAlivePlayCount);
  });

  it('ignores a track from a cancelled attempt after playing again', async (): Promise<void> => {
    vi.useFakeTimers();
    const active = requireHarness();
    const pendingWhep = createDeferred<Response>();
    const { controller, pc, streamEl, keepAliveEl } = await setupConnectedPlayer({
      onWhepPost: (attemptIndex): Promise<Response> => {
        if (attemptIndex === 2) {
          return pendingWhep.promise;
        }
        const location = `/api/sessions/ABCDEF/whep/v${String(attemptIndex)}`;
        return Promise.resolve(sdpResponse(REALISTIC_ANSWER_SDP, location));
      },
    });

    pc.setConnectionState('failed');
    await flushMicrotasks();

    // Pause while attempt 2 is still gathering ICE candidates, then start attempt 3.
    active.pcRegistry.setNextOptions({ manualGathering: true });
    await vi.advanceTimersByTimeAsync(1000);
    await flushMicrotasks();

    const cancelledPc = active.pcRegistry.instances[1];
    if (cancelledPc === undefined) {
      throw new Error('Expected second RTCPeerConnection');
    }

    active.mediaSession.triggerAction('pause');
    await flushMicrotasks();
    getButtonByText(controller.element, 'Tap to play').click();
    await flushMicrotasks();
    expect(controller.state.get().phase).toBe(PlayerPhaseEnum.RECONNECTING);

    const streamPlayCount = active.mediaHandle.getPlayCount(streamEl);
    const keepAlivePlayCount = active.mediaHandle.getPlayCount(keepAliveEl);
    const staleStream = new MediaStream();

    cancelledPc.emitTrack(staleStream);
    await flushMicrotasks();

    expect(controller.state.get().phase).toBe(PlayerPhaseEnum.RECONNECTING);
    expect(streamEl.paused).toBe(true);
    expect(streamEl.srcObject).not.toBe(staleStream);
    expect(active.mediaHandle.getPlayCount(streamEl)).toBe(streamPlayCount);
    expect(active.mediaHandle.getPlayCount(keepAliveEl)).toBe(keepAlivePlayCount);

    // Let the active attempt finish and deliver its own track.
    pendingWhep.resolve(sdpResponse(REALISTIC_ANSWER_SDP, '/api/sessions/ABCDEF/whep/v2'));
    await flushMicrotasks();
    const activePc = active.pcRegistry.instances[2];
    if (activePc === undefined) {
      throw new Error('Expected third RTCPeerConnection');
    }
    const freshStream = new MediaStream();
    activePc.setConnectionState('connected');
    activePc.emitTrack(freshStream);
    await flushMicrotasks();

    expect(controller.state.get().phase).toBe(PlayerPhaseEnum.PLAYING);
    expect(streamEl.srcObject).toBe(freshStream);
    expect(streamEl.paused).toBe(false);
  });

  it('cancels an in-progress resume from PAUSED on a user pause', async (): Promise<void> => {
    vi.useFakeTimers();
    const active = requireHarness();
    const { controller, pc, streamEl, keepAliveEl } = await setupConnectedPlayer();

    active.mediaSession.triggerAction('pause');
    await flushMicrotasks();
    expect(controller.state.get().phase).toBe(PlayerPhaseEnum.PAUSED);

    const pendingPlay: DeferredType<void> = createDeferred();
    active.mediaHandle.setPendingPlay(streamEl, pendingPlay);
    pc.setStats({ bytesReceived: 2000 });

    getButtonByText(controller.element, 'Tap to play').click();
    await flushMicrotasks();

    // Stream play() is still pending while keep-alive and the resume byte check have started.
    active.mediaSession.triggerAction('pause');
    await flushMicrotasks();

    expect(controller.state.get().phase).toBe(PlayerPhaseEnum.PAUSED);
    expect(streamEl.paused).toBe(true);
    expect(keepAliveEl.paused).toBe(true);
    expect(active.mediaSession.playbackState).toBe('paused');

    pendingPlay.resolve();
    await flushMicrotasks();
    await vi.advanceTimersByTimeAsync(2000);
    await flushMicrotasks();

    expect(controller.state.get().phase).toBe(PlayerPhaseEnum.PAUSED);
    expect(streamEl.paused).toBe(true);
    expect(keepAliveEl.paused).toBe(true);
    expect(pc.close).not.toHaveBeenCalled();
    expect(active.pcRegistry.instances).toHaveLength(1);
  });

  it('cancels an in-progress resume from PAUSED on a system keep-alive interruption', async (): Promise<void> => {
    vi.useFakeTimers();
    const active = requireHarness();
    const { controller, pc, streamEl, keepAliveEl } = await setupConnectedPlayer();

    active.mediaSession.triggerAction('pause');
    await flushMicrotasks();
    expect(controller.state.get().phase).toBe(PlayerPhaseEnum.PAUSED);

    const pendingPlay: DeferredType<void> = createDeferred();
    active.mediaHandle.setPendingPlay(streamEl, pendingPlay);
    pc.setStats({ bytesReceived: 2000 });

    getButtonByText(controller.element, 'Tap to play').click();
    await flushMicrotasks();

    // System interrupts keep-alive while stream play() is still pending.
    keepAliveEl.pause();
    await flushMicrotasks();

    expect(controller.state.get().phase).toBe(PlayerPhaseEnum.PAUSED);
    expect(streamEl.paused).toBe(true);
    expect(keepAliveEl.paused).toBe(true);
    expect(active.mediaSession.playbackState).toBe('paused');

    pendingPlay.resolve();
    await flushMicrotasks();
    await vi.advanceTimersByTimeAsync(2000);
    await flushMicrotasks();

    expect(controller.state.get().phase).toBe(PlayerPhaseEnum.PAUSED);
    expect(streamEl.paused).toBe(true);
    expect(keepAliveEl.paused).toBe(true);
    expect(pc.close).not.toHaveBeenCalled();
    expect(active.pcRegistry.instances).toHaveLength(1);
  });

  it('ends the resume byte check silently when the first stats read fails', async (): Promise<void> => {
    vi.useFakeTimers();
    const active = requireHarness();
    const rejections: unknown[] = [];
    const onUnhandledRejection = (reason: unknown): void => {
      rejections.push(reason);
    };
    nodeProcess.on('unhandledRejection', onUnhandledRejection);

    try {
      const { controller, pc } = await setupConnectedPlayer();
      pc.getStats.mockRejectedValueOnce(new Error('Stats read failed'));

      active.visibility.setVisibility('visible');
      await flushMicrotasks();
      expect(pc.getStats).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(2500);
      await flushMicrotasks();

      expect(rejections).toEqual([]);
      expect(controller.state.get().phase).toBe(PlayerPhaseEnum.PLAYING);
      expect(pc.close).not.toHaveBeenCalled();
      expect(active.pcRegistry.instances).toHaveLength(1);
    } finally {
      nodeProcess.off('unhandledRejection', onUnhandledRejection);
    }
  });

  it('ends the resume byte check silently when the second stats read fails', async (): Promise<void> => {
    vi.useFakeTimers();
    const active = requireHarness();
    const rejections: unknown[] = [];
    const onUnhandledRejection = (reason: unknown): void => {
      rejections.push(reason);
    };
    nodeProcess.on('unhandledRejection', onUnhandledRejection);

    try {
      const { controller, pc } = await setupConnectedPlayer();
      // Offset from the 1 Hz stats poller ticks so the mocked failure hits the 2000 ms check.
      await vi.advanceTimersByTimeAsync(500);
      await flushMicrotasks();

      pc.setStats({ bytesReceived: 2000 });
      active.visibility.setVisibility('visible');
      await flushMicrotasks();

      await vi.advanceTimersByTimeAsync(1999);
      await flushMicrotasks();

      const statsCallsBeforeSecondRead = pc.getStats.mock.calls.length;
      pc.getStats.mockRejectedValueOnce(new Error('Stats read failed'));
      await vi.advanceTimersByTimeAsync(1);
      await flushMicrotasks();

      expect(pc.getStats).toHaveBeenCalledTimes(statsCallsBeforeSecondRead + 1);
      expect(rejections).toEqual([]);
      expect(controller.state.get().phase).toBe(PlayerPhaseEnum.PLAYING);
      expect(pc.close).not.toHaveBeenCalled();
      expect(active.pcRegistry.instances).toHaveLength(1);
    } finally {
      nodeProcess.off('unhandledRejection', onUnhandledRejection);
    }
  });

  it('closes an already disconnected connection after 5 s in PAUSED without replacing it', async (): Promise<void> => {
    vi.useFakeTimers();
    const active = requireHarness();
    const { controller, pc } = await setupConnectedPlayer();

    pc.setConnectionState('disconnected');
    await flushMicrotasks();

    active.mediaSession.triggerAction('pause');
    await flushMicrotasks();
    expect(controller.state.get().phase).toBe(PlayerPhaseEnum.PAUSED);

    await vi.advanceTimersByTimeAsync(4999);
    await flushMicrotasks();
    expect(pc.close).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    await flushMicrotasks();

    expect(pc.close).toHaveBeenCalledTimes(1);
    expect(active.fetchHandle?.requests.filter((req): boolean => req.method === 'DELETE')).toHaveLength(1);
    expect(controller.state.get().phase).toBe(PlayerPhaseEnum.PAUSED);

    const requestsAfterClose = active.fetchHandle?.requests.length ?? 0;
    await vi.advanceTimersByTimeAsync(60_000);
    await flushMicrotasks();

    expect(active.pcRegistry.instances).toHaveLength(1);
    expect(active.fetchHandle?.requests).toHaveLength(requestsAfterClose);
    expect(controller.state.get().phase).toBe(PlayerPhaseEnum.PAUSED);
  });

  it('retries INTERNAL_ERROR from the server and errors immediately on UNKNOWN', async (): Promise<void> => {
    vi.useFakeTimers();
    const active = requireHarness();

    const mappedInternal = fromErrorPayload({ code: ErrorCodeEnum.INTERNAL_ERROR, message: 'Server error' });
    expect(mappedInternal.kind).toBe(ReceiverErrorEnum.SERVER_ERROR);
    expect(userMessageFor(mappedInternal.kind).trim().length).toBeGreaterThan(0);
    expect(userMessageFor(mappedInternal.kind)).not.toBe(userMessageFor(ReceiverErrorEnum.UNKNOWN));

    defaultReceiverFetch(active, {
      onWhepPost: (attemptIndex): Promise<Response> => {
        if (attemptIndex === 1) {
          return Promise.resolve(jsonResponse(500, { code: ErrorCodeEnum.INTERNAL_ERROR, message: 'Server error' }));
        }
        return Promise.resolve(sdpResponse(REALISTIC_ANSWER_SDP, '/api/sessions/ABCDEF/whep/v2'));
      },
    });

    const internalController = createPlayer({
      mode: SessionModeEnum.WEB,
      code: 'ABCDEF',
      name: 'TV',
      onLeave: (): void => undefined,
    });
    activeController = internalController;
    await flushMicrotasks();
    expect(internalController.state.get().phase).toBe(PlayerPhaseEnum.RECONNECTING);

    await vi.advanceTimersByTimeAsync(1000);
    await flushMicrotasks();
    const recoveredPc = active.pcRegistry.instances[1];
    recoveredPc?.setConnectionState('connected');
    recoveredPc?.emitTrack();
    await flushMicrotasks();
    expect(internalController.state.get().phase).toBe(PlayerPhaseEnum.PLAYING);

    internalController.dispose();
    activeController = null;
    active.fetchHandle?.restore();
    document.body.innerHTML = '';

    // Unmapped server error codes end as UNKNOWN and must show the error page with no retries.
    defaultReceiverFetch(active, {
      onWhepPost: (): Promise<Response> =>
        Promise.resolve(jsonResponse(400, { code: ErrorCodeEnum.BAD_REQUEST, message: 'Bad request' })),
    });
    const unknownController = createPlayer({
      mode: SessionModeEnum.WEB,
      code: 'ABCDEF',
      name: 'TV',
      onLeave: (): void => undefined,
    });
    activeController = unknownController;
    await flushMicrotasks();

    expect(unknownController.state.get().phase).toBe(PlayerPhaseEnum.ERROR);
    expect(unknownController.state.get().errorKind).toBe(ReceiverErrorEnum.UNKNOWN);
    expect(getStatusText(unknownController.element)).toBe(userMessageFor(ReceiverErrorEnum.UNKNOWN));

    const requestsAtError = active.fetchHandle?.requests.length ?? 0;
    await vi.advanceTimersByTimeAsync(30_000);
    await flushMicrotasks();
    expect(active.fetchHandle?.requests).toHaveLength(requestsAtError);
  });

  it('stays PAUSED when stream play() resolves directly before pausing and its continuation runs afterwards', async (): Promise<void> => {
    vi.useFakeTimers();
    const active = requireHarness();
    const { controller, pc, streamEl, keepAliveEl } = await setupConnectedPlayer();

    pc.setConnectionState('failed');
    await flushMicrotasks();
    await vi.advanceTimersByTimeAsync(1000);
    await flushMicrotasks();

    const reconnectedPc = active.pcRegistry.instances[1];
    if (reconnectedPc === undefined) {
      throw new Error('Expected second RTCPeerConnection');
    }

    // Stream element is still unpaused across reconnect, so element.play() returns an already-resolved promise.
    expect(streamEl.paused).toBe(false);
    reconnectedPc.setConnectionState('connected');
    reconnectedPc.emitTrack();
    expect(controller.state.get().phase).toBe(PlayerPhaseEnum.RECONNECTING);

    // Pause synchronously before microtasks run the resolved play()'s continuation.
    active.mediaSession.triggerAction('pause');
    expect(controller.state.get().phase).toBe(PlayerPhaseEnum.PAUSED);

    await flushMicrotasks();
    expect(controller.state.get().phase).toBe(PlayerPhaseEnum.PAUSED);
    expect(streamEl.paused).toBe(true);
    expect(keepAliveEl.paused).toBe(true);
    expect(active.mediaSession.playbackState).toBe('paused');
  });

  it('closes the peer connection at once when pausing while gathering ICE candidates or waiting for the WHEP answer', async (): Promise<void> => {
    vi.useFakeTimers();
    const active = requireHarness();

    // Cancel during ICE gathering: pc.close() must happen synchronously on pause.
    const { controller: gatherController, pc: gatherPc1 } = await setupConnectedPlayer();
    gatherPc1.setConnectionState('failed');
    await flushMicrotasks();

    active.pcRegistry.setNextOptions({ manualGathering: true });
    await vi.advanceTimersByTimeAsync(1000);
    await flushMicrotasks();

    const gatheringPc = active.pcRegistry.instances[1];
    if (gatheringPc === undefined) {
      throw new Error('Expected second RTCPeerConnection');
    }
    expect(gatheringPc.iceGatheringState).toBe('gathering');
    expect(gatheringPc.close).not.toHaveBeenCalled();

    active.mediaSession.triggerAction('pause');
    expect(gatheringPc.close).toHaveBeenCalledTimes(1);

    gatheringPc.completeGathering();
    await flushMicrotasks();
    expect(gatherController.state.get().phase).toBe(PlayerPhaseEnum.PAUSED);

    gatherController.dispose();
    activeController = null;
    active.fetchHandle?.restore();
    document.body.innerHTML = '';

    // Cancel while awaiting the WHEP answer: pc.close() must happen synchronously on pause.
    const pendingWhep = createDeferred<Response>();
    const { controller: whepController, pc: whepPc1 } = await setupConnectedPlayer({
      onWhepPost: (attemptIndex): Promise<Response> => {
        if (attemptIndex === 1) {
          return Promise.resolve(sdpResponse(REALISTIC_ANSWER_SDP, '/api/sessions/ABCDEF/whep/v1'));
        }
        return pendingWhep.promise;
      },
    });

    whepPc1.setConnectionState('failed');
    await flushMicrotasks();
    await vi.advanceTimersByTimeAsync(1000);
    await flushMicrotasks();

    const waitingPc = active.pcRegistry.instances.at(-1);
    if (waitingPc === undefined) {
      throw new Error('Expected waiting RTCPeerConnection');
    }
    expect(active.fetchHandle?.requests.filter((req): boolean => req.method === 'POST')).toHaveLength(2);
    expect(waitingPc.close).not.toHaveBeenCalled();

    active.mediaSession.triggerAction('pause');
    expect(waitingPc.close).toHaveBeenCalledTimes(1);

    pendingWhep.resolve(sdpResponse(REALISTIC_ANSWER_SDP, '/api/sessions/ABCDEF/whep/v2'));
    await flushMicrotasks();
    expect(whepController.state.get().phase).toBe(PlayerPhaseEnum.PAUSED);
  });

  it('pauses the keep-alive element again if the system plays it while PAUSED by the user', async (): Promise<void> => {
    const active = requireHarness();
    const { controller, streamEl, keepAliveEl } = await setupConnectedPlayer();

    active.mediaSession.triggerAction('pause');
    await flushMicrotasks();
    expect(controller.state.get().phase).toBe(PlayerPhaseEnum.PAUSED);

    await keepAliveEl.play().catch((): void => undefined);
    await flushMicrotasks();

    expect(controller.state.get().phase).toBe(PlayerPhaseEnum.PAUSED);
    expect(streamEl.paused).toBe(true);
    expect(keepAliveEl.paused).toBe(true);
    expect(active.mediaSession.playbackState).toBe('paused');

    // Also verify after a prior system interruption followed by a user resume and user pause.
    getButtonByText(controller.element, 'Tap to play').click();
    await flushMicrotasks();
    keepAliveEl.pause();
    await flushMicrotasks();
    getButtonByText(controller.element, 'Tap to play').click();
    await flushMicrotasks();
    active.mediaSession.triggerAction('pause');
    await flushMicrotasks();

    await keepAliveEl.play().catch((): void => undefined);
    await flushMicrotasks();

    expect(controller.state.get().phase).toBe(PlayerPhaseEnum.PAUSED);
    expect(streamEl.paused).toBe(true);
    expect(keepAliveEl.paused).toBe(true);
    expect(active.mediaSession.playbackState).toBe('paused');
  });

  it('cancels a running byte check when resuming from PAUSED is refused by autoplay', async (): Promise<void> => {
    vi.useFakeTimers();
    const active = requireHarness();
    const { controller, pc, streamEl, keepAliveEl } = await setupConnectedPlayer();

    active.mediaSession.triggerAction('pause');
    await flushMicrotasks();

    pc.setStats({ bytesReceived: 2000 });
    active.mediaHandle.setRejectPlay(streamEl, new DOMException('Blocked', 'NotAllowedError'));

    getButtonByText(controller.element, 'Tap to play').click();
    await flushMicrotasks();

    expect(controller.state.get().phase).toBe(PlayerPhaseEnum.AUTOPLAY_BLOCKED);
    expect(keepAliveEl.paused).toBe(true);

    await vi.advanceTimersByTimeAsync(2500);
    await flushMicrotasks();

    expect(pc.close).not.toHaveBeenCalled();
    expect(active.pcRegistry.instances).toHaveLength(1);
    expect(controller.state.get().phase).toBe(PlayerPhaseEnum.AUTOPLAY_BLOCKED);
  });

  it('keeps the byte check active to rescue a dead connection while stream play() is still pending', async (): Promise<void> => {
    vi.useFakeTimers();
    const active = requireHarness();
    const { controller, pc, streamEl } = await setupConnectedPlayer();

    active.mediaSession.triggerAction('pause');
    await flushMicrotasks();

    // eslint-disable-next-line @typescript-eslint/no-invalid-void-type -- the fake's pending play resolves with no value
    const pendingPlay = createDeferred<void>();
    active.mediaHandle.setPendingPlay(streamEl, pendingPlay);
    pc.setStats({ bytesReceived: 2000 });

    getButtonByText(controller.element, 'Tap to play').click();
    await flushMicrotasks();
    expect(controller.state.get().phase).toBe(PlayerPhaseEnum.PAUSED);

    await vi.advanceTimersByTimeAsync(1999);
    await flushMicrotasks();
    expect(pc.close).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    await flushMicrotasks();

    expect(pc.close).toHaveBeenCalledTimes(1);
    expect(active.pcRegistry.instances).toHaveLength(2);
    expect(controller.state.get().phase).toBe(PlayerPhaseEnum.RECONNECTING);

    pendingPlay.resolve();
    await flushMicrotasks();
    expect(controller.state.get().phase).toBe(PlayerPhaseEnum.RECONNECTING);
  });

  it('replaces an earlier byte check when a second coming-back event arrives in another task and reads no stats after dispose()', async (): Promise<void> => {
    vi.useFakeTimers();
    const active = requireHarness();
    const { controller, pc } = await setupConnectedPlayer();
    pc.setStats({ bytesReceived: 2000 });

    active.visibility.setVisibility('visible');
    await flushMicrotasks();

    await vi.advanceTimersByTimeAsync(500);
    await flushMicrotasks();

    window.dispatchEvent(new Event('online'));
    await flushMicrotasks();
    const statsCallsAfterSecondEvent = pc.getStats.mock.calls.length;

    // Advance to t=2000 ms (when the first check would end): only the two 1 Hz stats ticks may read stats.
    await vi.advanceTimersByTimeAsync(1500);
    await flushMicrotasks();
    expect(pc.getStats).toHaveBeenCalledTimes(statsCallsAfterSecondEvent + 2);
    expect(pc.close).not.toHaveBeenCalled();

    // Dispose after the first check's window has ended, then advance past the second check's window.
    await vi.advanceTimersByTimeAsync(1);
    await flushMicrotasks();
    controller.dispose();
    activeController = null;
    await flushMicrotasks();
    const statsCallsAtDispose = pc.getStats.mock.calls.length;

    await vi.advanceTimersByTimeAsync(10_000);
    await flushMicrotasks();
    expect(pc.getStats).toHaveBeenCalledTimes(statsCallsAtDispose);
    expect(active.pcRegistry.instances).toHaveLength(1);
  });

  it('measures the byte-check window from the latest coming-back event when two arrive in separate tasks', async (): Promise<void> => {
    vi.useFakeTimers();
    const active = requireHarness();
    const { controller, pc } = await setupConnectedPlayer();
    pc.setStats({ bytesReceived: 2000 });

    active.visibility.setVisibility('visible');
    await flushMicrotasks();

    await vi.advanceTimersByTimeAsync(500);
    await flushMicrotasks();

    window.dispatchEvent(new Event('online'));
    await flushMicrotasks();

    await vi.advanceTimersByTimeAsync(1999);
    await flushMicrotasks();
    expect(pc.close).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    await flushMicrotasks();
    expect(pc.close).toHaveBeenCalledTimes(1);
    expect(active.pcRegistry.instances).toHaveLength(2);
    expect(controller.state.get().phase).toBe(PlayerPhaseEnum.RECONNECTING);
  });

  it('enters AUTOPLAY_BLOCKED and pauses keep-alive when coming back in PLAYING with a refused stream play()', async (): Promise<void> => {
    vi.useFakeTimers();
    const active = requireHarness();
    const { controller, pc, streamEl, keepAliveEl } = await setupConnectedPlayer();

    streamEl.pause();
    await flushMicrotasks();
    expect(controller.state.get().phase).toBe(PlayerPhaseEnum.PLAYING);

    pc.setStats({ bytesReceived: 2000 });
    active.mediaHandle.setRejectPlay(streamEl, new DOMException('Blocked', 'NotAllowedError'));

    active.visibility.setVisibility('visible');
    await flushMicrotasks();

    expect(controller.state.get().phase).toBe(PlayerPhaseEnum.AUTOPLAY_BLOCKED);
    expect(keepAliveEl.paused).toBe(true);
    expect(getButtonByText(controller.element, 'Tap to play').hidden).toBe(false);
    expect(active.mediaSession.playbackState).toBe('paused');

    // Refusing autoplay also cancels the byte check started alongside the resume.
    await vi.advanceTimersByTimeAsync(2500);
    await flushMicrotasks();
    expect(pc.close).not.toHaveBeenCalled();
    expect(controller.state.get().phase).toBe(PlayerPhaseEnum.AUTOPLAY_BLOCKED);
  });

  it('keeps the connection when disconnected returns to connecting before 5 s', async (): Promise<void> => {
    vi.useFakeTimers();
    const active = requireHarness();
    const { controller, pc } = await setupConnectedPlayer();

    pc.setConnectionState('disconnected');
    await flushMicrotasks();
    await vi.advanceTimersByTimeAsync(3000);
    await flushMicrotasks();

    pc.setConnectionState('connecting');
    await flushMicrotasks();
    await vi.advanceTimersByTimeAsync(5000);
    await flushMicrotasks();

    expect(pc.close).not.toHaveBeenCalled();
    expect(active.pcRegistry.instances).toHaveLength(1);
    expect(controller.state.get().phase).toBe(PlayerPhaseEnum.PLAYING);
  });

  it('gives a full 5 s grace period to a second disconnected state after returning to connecting', async (): Promise<void> => {
    vi.useFakeTimers();
    const active = requireHarness();
    const { controller, pc } = await setupConnectedPlayer();

    pc.setConnectionState('disconnected');
    await flushMicrotasks();
    await vi.advanceTimersByTimeAsync(3000);
    await flushMicrotasks();

    pc.setConnectionState('connecting');
    await flushMicrotasks();
    await vi.advanceTimersByTimeAsync(1000);
    await flushMicrotasks();

    // Returning to connecting cleared the earlier timer, so the second disconnected gets a full 5 s.
    pc.setConnectionState('disconnected');
    await flushMicrotasks();
    await vi.advanceTimersByTimeAsync(4999);
    await flushMicrotasks();

    expect(pc.close).not.toHaveBeenCalled();
    expect(controller.state.get().phase).toBe(PlayerPhaseEnum.PLAYING);

    await vi.advanceTimersByTimeAsync(1);
    await flushMicrotasks();

    expect(pc.close).toHaveBeenCalledTimes(1);
    expect(controller.state.get().phase).toBe(PlayerPhaseEnum.RECONNECTING);
    expect(active.pcRegistry.instances).toHaveLength(1);
  });

  it('clears the 5 s disconnect timer on retry() so a stale timer cannot disturb the new connection', async (): Promise<void> => {
    vi.useFakeTimers();
    const active = requireHarness();
    const { controller, pc } = await setupConnectedPlayer();

    pc.setConnectionState('disconnected');
    await flushMicrotasks();
    await vi.advanceTimersByTimeAsync(2000);
    await flushMicrotasks();

    controller.retry();
    await flushMicrotasks();
    expect(pc.close).toHaveBeenCalledTimes(1);

    const pc2 = active.pcRegistry.instances[1];
    if (pc2 === undefined) {
      throw new Error('Expected second RTCPeerConnection');
    }
    pc2.setConnectionState('connected');
    pc2.emitTrack();
    await flushMicrotasks();
    expect(controller.state.get().phase).toBe(PlayerPhaseEnum.PLAYING);

    await vi.advanceTimersByTimeAsync(5000);
    await flushMicrotasks();
    expect(pc2.close).not.toHaveBeenCalled();
    expect(active.pcRegistry.instances).toHaveLength(2);
    expect(controller.state.get().phase).toBe(PlayerPhaseEnum.PLAYING);
  });

  it('reconnects after 5 s of disconnected in AUTOPLAY_BLOCKED and CONNECTING', async (): Promise<void> => {
    vi.useFakeTimers();
    const active = requireHarness();

    // AUTOPLAY_BLOCKED: 5 s of 'disconnected' must close and reconnect.
    defaultReceiverFetch(active);
    const blockedController = createPlayer({
      mode: SessionModeEnum.WEB,
      code: 'ABCDEF',
      name: 'TV',
      onLeave: (): void => undefined,
    });
    activeController = blockedController;
    await flushMicrotasks();

    const { streamEl: blockedStreamEl } = findAudioElements();
    active.mediaHandle.setRejectPlay(blockedStreamEl, new DOMException('Blocked', 'NotAllowedError'));
    const blockedPc = active.pcRegistry.instances[0];
    if (blockedPc === undefined) {
      throw new Error('Expected RTCPeerConnection');
    }
    blockedPc.setConnectionState('connected');
    blockedPc.emitTrack();
    await flushMicrotasks();
    expect(blockedController.state.get().phase).toBe(PlayerPhaseEnum.AUTOPLAY_BLOCKED);

    blockedPc.setConnectionState('disconnected');
    await vi.advanceTimersByTimeAsync(4999);
    await flushMicrotasks();
    expect(blockedPc.close).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    await flushMicrotasks();
    expect(blockedPc.close).toHaveBeenCalledTimes(1);
    expect(blockedController.state.get().phase).toBe(PlayerPhaseEnum.RECONNECTING);

    blockedController.dispose();
    activeController = null;
    active.fetchHandle?.restore();
    document.body.innerHTML = '';

    // CONNECTING: 5 s of 'disconnected' must also close and reconnect.
    defaultReceiverFetch(active);
    const connectingController = createPlayer({
      mode: SessionModeEnum.WEB,
      code: 'ABCDEF',
      name: 'TV',
      onLeave: (): void => undefined,
    });
    activeController = connectingController;
    await flushMicrotasks();
    expect(connectingController.state.get().phase).toBe(PlayerPhaseEnum.CONNECTING);

    const connectingPc = active.pcRegistry.instances.at(-1);
    if (connectingPc === undefined) {
      throw new Error('Expected CONNECTING RTCPeerConnection');
    }
    connectingPc.setConnectionState('disconnected');
    await vi.advanceTimersByTimeAsync(4999);
    await flushMicrotasks();
    expect(connectingPc.close).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    await flushMicrotasks();
    expect(connectingPc.close).toHaveBeenCalledTimes(1);
    expect(connectingController.state.get().phase).toBe(PlayerPhaseEnum.RECONNECTING);
  });

  it('keeps a new or connecting connection when playing again from PAUSED and while still connecting', async (): Promise<void> => {
    vi.useFakeTimers();
    const active = requireHarness();
    const { controller, pc, streamEl, keepAliveEl } = await setupConnectedPlayer();

    active.mediaSession.triggerAction('pause');
    await flushMicrotasks();
    pc.setConnectionState('new', false);
    pc.setStats({ bytesReceived: 2000 });

    getButtonByText(controller.element, 'Tap to play').click();
    await flushMicrotasks();

    expect(pc.close).not.toHaveBeenCalled();
    expect(active.pcRegistry.instances).toHaveLength(1);
    expect(controller.state.get().phase).toBe(PlayerPhaseEnum.PLAYING);
    expect(streamEl.paused).toBe(false);
    expect(keepAliveEl.paused).toBe(false);

    await vi.advanceTimersByTimeAsync(2500);
    await flushMicrotasks();
    expect(pc.close).not.toHaveBeenCalled();
    expect(active.pcRegistry.instances).toHaveLength(1);

    active.mediaSession.triggerAction('pause');
    await flushMicrotasks();
    pc.setConnectionState('connecting', false);

    active.mediaSession.triggerAction('play');
    await flushMicrotasks();

    expect(pc.close).not.toHaveBeenCalled();
    expect(active.pcRegistry.instances).toHaveLength(1);
    expect(controller.state.get().phase).toBe(PlayerPhaseEnum.PLAYING);

    // Byte check must not replace a connection that is still connecting.
    await vi.advanceTimersByTimeAsync(2500);
    await flushMicrotasks();
    expect(pc.close).not.toHaveBeenCalled();
    expect(active.pcRegistry.instances).toHaveLength(1);
  });

  it('keeps a new or connecting connection when coming back in PLAYING and does not replace it while connecting', async (): Promise<void> => {
    vi.useFakeTimers();
    const active = requireHarness();
    const { controller, pc, streamEl } = await setupConnectedPlayer();

    pc.setStats({ bytesReceived: 2000 });
    pc.setConnectionState('new', false);
    streamEl.pause();
    await flushMicrotasks();

    active.visibility.setVisibility('visible');
    await flushMicrotasks();

    expect(pc.close).not.toHaveBeenCalled();
    expect(active.pcRegistry.instances).toHaveLength(1);
    expect(streamEl.paused).toBe(false);

    await vi.advanceTimersByTimeAsync(2500);
    await flushMicrotasks();
    expect(pc.close).not.toHaveBeenCalled();
    expect(active.pcRegistry.instances).toHaveLength(1);

    pc.setConnectionState('connecting', false);
    window.dispatchEvent(new Event('online'));
    await flushMicrotasks();

    expect(pc.close).not.toHaveBeenCalled();
    expect(active.pcRegistry.instances).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(2500);
    await flushMicrotasks();
    expect(pc.close).not.toHaveBeenCalled();
    expect(active.pcRegistry.instances).toHaveLength(1);
    expect(controller.state.get().phase).toBe(PlayerPhaseEnum.PLAYING);
  });

  it('resets the shared SESSION_FULL and RATE_LIMITED failure count when a peer connection fails before connecting', async (): Promise<void> => {
    vi.useFakeTimers();
    const active = requireHarness();

    const { controller, pc } = await setupConnectedPlayer({
      onWhepPost: (attemptIndex): Promise<Response> => {
        if (attemptIndex === 1 || attemptIndex === 6) {
          return Promise.resolve(
            sdpResponse(REALISTIC_ANSWER_SDP, `/api/sessions/ABCDEF/whep/v${String(attemptIndex)}`),
          );
        }
        if (attemptIndex % 2 === 0) {
          return Promise.resolve(jsonResponse(409, { code: ErrorCodeEnum.SESSION_FULL, message: 'Full' }));
        }
        return Promise.resolve(jsonResponse(429, { code: ErrorCodeEnum.RATE_LIMITED, message: 'Slow down' }));
      },
    });

    pc.setConnectionState('failed');
    await flushMicrotasks();

    // Four consecutive limit failures (attempts 2..5) keep the player reconnecting.
    for (const waitMs of [1000, 2000, 4000, 8000]) {
      await vi.advanceTimersByTimeAsync(waitMs);
      await flushMicrotasks();
      expect(controller.state.get().phase).toBe(PlayerPhaseEnum.RECONNECTING);
    }

    // Attempt 6 succeeds in WHEP signalling, then fails before ever reaching 'connected'.
    await vi.advanceTimersByTimeAsync(15000);
    await flushMicrotasks();
    const pc2 = active.pcRegistry.instances.at(-1);
    if (pc2 === undefined) {
      throw new Error('Expected RTCPeerConnection of attempt 6');
    }
    pc2.setConnectionState('failed');
    await flushMicrotasks();
    expect(controller.state.get().phase).toBe(PlayerPhaseEnum.RECONNECTING);

    // Because that failure reset the shared count, four more limit failures leave phase RECONNECTING;
    // pc2 never reached 'connected', so the backoff index stayed capped and each wait is 15000 ms.
    for (const waitMs of [15000, 15000, 15000, 15000]) {
      await vi.advanceTimersByTimeAsync(waitMs);
      await flushMicrotasks();
      expect(controller.state.get().phase).toBe(PlayerPhaseEnum.RECONNECTING);
    }

    await vi.advanceTimersByTimeAsync(15000);
    await flushMicrotasks();
    expect(controller.state.get().phase).toBe(PlayerPhaseEnum.ERROR);
  });

  it('maps non-JSON HTML error responses for 429 to RATE_LIMITED and 502 or 503 to SERVER_ERROR', async (): Promise<void> => {
    vi.useFakeTimers();
    const active = requireHarness();

    const htmlError = (status: number): Response =>
      new Response(`<html><body>Error ${String(status)}</body></html>`, {
        status,
        headers: { 'content-type': 'text/html' },
      });

    // HTML 429 on first connect becomes RATE_LIMITED and surfaces ERROR immediately.
    defaultReceiverFetch(active, {
      onWhepPost: (): Promise<Response> => Promise.resolve(htmlError(429)),
    });
    const rateLimitedController = createPlayer({
      mode: SessionModeEnum.WEB,
      code: 'ABCDEF',
      name: 'TV',
      onLeave: (): void => undefined,
    });
    activeController = rateLimitedController;
    await flushMicrotasks();
    expect(rateLimitedController.state.get().phase).toBe(PlayerPhaseEnum.ERROR);
    expect(rateLimitedController.state.get().errorKind).toBe(ReceiverErrorEnum.RATE_LIMITED);
    rateLimitedController.dispose();
    activeController = null;
    active.fetchHandle?.restore();
    document.body.innerHTML = '';

    // HTML 502 and 503 become SERVER_ERROR and are retried with backoff until a later attempt succeeds.
    for (const status of [502, 503]) {
      defaultReceiverFetch(active, {
        onWhepPost: (attemptIndex): Promise<Response> => {
          if (attemptIndex === 1) {
            return Promise.resolve(htmlError(status));
          }
          return Promise.resolve(sdpResponse(REALISTIC_ANSWER_SDP, '/api/sessions/ABCDEF/whep/v2'));
        },
      });
      const retryController = createPlayer({
        mode: SessionModeEnum.WEB,
        code: 'ABCDEF',
        name: 'TV',
        onLeave: (): void => undefined,
      });
      activeController = retryController;
      await flushMicrotasks();
      expect(retryController.state.get().phase).toBe(PlayerPhaseEnum.RECONNECTING);

      await vi.advanceTimersByTimeAsync(1000);
      await flushMicrotasks();
      const recoveredPc = active.pcRegistry.instances.at(-1);
      recoveredPc?.setConnectionState('connected');
      recoveredPc?.emitTrack();
      await flushMicrotasks();
      expect(retryController.state.get().phase).toBe(PlayerPhaseEnum.PLAYING);

      retryController.dispose();
      activeController = null;
      active.fetchHandle?.restore();
      document.body.innerHTML = '';
    }

    // Other HTML statuses keep their existing mapping (e.g. 400 -> UNKNOWN).
    defaultReceiverFetch(active, {
      onWhepPost: (): Promise<Response> => Promise.resolve(htmlError(400)),
    });
    const badRequestController = createPlayer({
      mode: SessionModeEnum.WEB,
      code: 'ABCDEF',
      name: 'TV',
      onLeave: (): void => undefined,
    });
    activeController = badRequestController;
    await flushMicrotasks();
    expect(badRequestController.state.get().phase).toBe(PlayerPhaseEnum.ERROR);
    expect(badRequestController.state.get().errorKind).toBe(ReceiverErrorEnum.UNKNOWN);
  });

  it('ignores a stats poll that resolves after the stats poller was stopped', async (): Promise<void> => {
    vi.useFakeTimers();
    const active = requireHarness();
    const { controller, pc } = await setupConnectedPlayer();

    const statsUpdates: PlayerStateType['stats'][] = [];
    const unsubscribe = controller.state.subscribe((next): void => {
      statsUpdates.push(next.stats);
    });
    statsUpdates.length = 0;

    const deferredStats = createDeferred<RTCStatsReport>();
    pc.getStats.mockReturnValueOnce(deferredStats.promise);

    await vi.advanceTimersByTimeAsync(1000);
    await flushMicrotasks();

    // Stop the poller via teardown before the in-flight getStats() resolves.
    pc.setConnectionState('failed');
    await flushMicrotasks();
    const updatesBeforeResolve = statsUpdates.length;

    const report = new Map<string, Record<string, unknown>>([
      [
        'inbound-audio',
        {
          id: 'inbound-audio',
          type: 'inbound-rtp',
          kind: 'audio',
          bytesReceived: 12_000,
          packetsLost: 4,
          jitter: 0.02,
          jitterBufferDelay: 0.4,
          jitterBufferEmittedCount: 10,
          timestamp: 2000,
        },
      ],
    ]);
    deferredStats.resolve(report);
    await flushMicrotasks();

    expect(controller.state.get().stats).toBeNull();
    expect(statsUpdates).toHaveLength(updatesBeforeResolve);
    unsubscribe();

    // Also verify stopping via dispose() suppresses an in-flight stats poll.
    controller.dispose();
    activeController = null;
    active.fetchHandle?.restore();
    document.body.innerHTML = '';

    const disposeSetup = await setupConnectedPlayer();
    const disposeUpdates: PlayerStateType['stats'][] = [];
    const unsubscribeDispose = disposeSetup.controller.state.subscribe((next): void => {
      disposeUpdates.push(next.stats);
    });
    disposeUpdates.length = 0;

    const deferredDisposeStats = createDeferred<RTCStatsReport>();
    disposeSetup.pc.getStats.mockReturnValueOnce(deferredDisposeStats.promise);

    await vi.advanceTimersByTimeAsync(1000);
    await flushMicrotasks();

    disposeSetup.controller.dispose();
    activeController = null;
    await flushMicrotasks();

    deferredDisposeStats.resolve(report);
    await flushMicrotasks();

    expect(disposeSetup.controller.state.get().stats).toBeNull();
    expect(disposeUpdates).toHaveLength(0);
    unsubscribeDispose();
  });

  it('reconnects at once when the connection fails while a resume from PAUSED is still starting', async (): Promise<void> => {
    const active = requireHarness();
    const { controller, pc, streamEl, keepAliveEl } = await setupConnectedPlayer();

    active.mediaSession.triggerAction('pause');
    await flushMicrotasks();

    // eslint-disable-next-line @typescript-eslint/no-invalid-void-type -- the fake's pending play resolves with no value
    const pendingPlay = createDeferred<void>();
    active.mediaHandle.setPendingPlay(streamEl, pendingPlay);
    getButtonByText(controller.element, 'Tap to play').click();
    await flushMicrotasks();

    pc.setConnectionState('failed');
    await flushMicrotasks();

    expect(pc.close).toHaveBeenCalledTimes(1);
    expect(controller.state.get().phase).toBe(PlayerPhaseEnum.RECONNECTING);
    expect(keepAliveEl.paused).toBe(false);
    expect(active.pcRegistry.instances).toHaveLength(2);

    const pc2 = active.pcRegistry.instances[1];
    pc2?.setConnectionState('connected');
    pc2?.emitTrack();
    await flushMicrotasks();
    expect(controller.state.get().phase).toBe(PlayerPhaseEnum.PLAYING);

    pendingPlay.resolve();
    await flushMicrotasks();
    expect(controller.state.get().phase).toBe(PlayerPhaseEnum.PLAYING);
  });

  it('clears the starting-resume mark on teardown and ERROR so pausing in ERROR stays ignored', async (): Promise<void> => {
    const active = requireHarness();
    const { controller, pc, streamEl, keepAliveEl } = await setupConnectedPlayer({
      onWhepPost: (attemptIndex): Promise<Response> => {
        if (attemptIndex === 1) {
          return Promise.resolve(sdpResponse(REALISTIC_ANSWER_SDP, '/api/sessions/ABCDEF/whep/v1'));
        }
        return Promise.resolve(jsonResponse(404, { code: ErrorCodeEnum.SESSION_NOT_FOUND, message: 'Ended' }));
      },
    });

    active.mediaSession.triggerAction('pause');
    await flushMicrotasks();

    // eslint-disable-next-line @typescript-eslint/no-invalid-void-type -- the fake's pending play resolves with no value
    const pendingPlay = createDeferred<void>();
    active.mediaHandle.setPendingPlay(streamEl, pendingPlay);
    getButtonByText(controller.element, 'Tap to play').click();
    await flushMicrotasks();

    // Connection failure while starting a resume triggers an immediate reconnect, which enters ERROR on 404.
    pc.setConnectionState('failed');
    await flushMicrotasks();
    expect(controller.state.get().phase).toBe(PlayerPhaseEnum.ERROR);

    active.mediaSession.triggerAction('pause');
    keepAliveEl.pause();
    await flushMicrotasks();

    expect(controller.state.get().phase).toBe(PlayerPhaseEnum.ERROR);
    expect(getButtonByText(controller.element, 'Try again').hidden).toBe(false);

    pendingPlay.resolve();
    await flushMicrotasks();
    expect(controller.state.get().phase).toBe(PlayerPhaseEnum.ERROR);
  });

  it('gives the status line role="status" and avoids rewriting its text during 1 Hz stats updates', async (): Promise<void> => {
    vi.useFakeTimers();
    const active = requireHarness();
    const { controller, pc } = await setupConnectedPlayer();

    const statusEl = controller.element.querySelector('.player__status');
    if (statusEl === null) {
      throw new Error('Expected .player__status element');
    }
    expect(statusEl.getAttribute('role')).toBe('status');
    expect(statusEl.textContent).toBe('Playing');

    let textChanges = 0;
    const observer = new MutationObserver((records): void => {
      textChanges += records.length;
    });
    observer.observe(statusEl, { childList: true, characterData: true, subtree: true });

    try {
      pc.setStats({ bytesReceived: 10_000, packetsLost: 1, timestamp: 1000 });
      await vi.advanceTimersByTimeAsync(1000);
      await flushMicrotasks();

      pc.setStats({ bytesReceived: 26_000, packetsLost: 2, timestamp: 2000 });
      await vi.advanceTimersByTimeAsync(1000);
      await flushMicrotasks();

      pc.setStats({ bytesReceived: 42_000, packetsLost: 3, timestamp: 3000 });
      await vi.advanceTimersByTimeAsync(1000);
      await flushMicrotasks();

      textChanges += observer.takeRecords().length;
      expect(controller.state.get().stats?.bitrateKbps).toBe(128);
      expect(textChanges).toBe(0);

      // An actual phase transition still updates the status text.
      active.mediaSession.triggerAction('pause');
      await flushMicrotasks();
      textChanges += observer.takeRecords().length;
      expect(statusEl.textContent).toBe('Paused');
      expect(textChanges).toBeGreaterThan(0);
    } finally {
      observer.disconnect();
    }
  });

  it('stays PAUSED if user pauses before system pause arrives and system plays keep-alive', async (): Promise<void> => {
    const active = requireHarness();
    const { controller, streamEl, keepAliveEl } = await setupConnectedPlayer();

    // User pause wins when it lands synchronously after a system pause before its event arrives.
    keepAliveEl.pause();
    active.mediaSession.triggerAction('pause');
    await flushMicrotasks();
    expect(controller.state.get().phase).toBe(PlayerPhaseEnum.PAUSED);

    await keepAliveEl.play().catch((): void => undefined);
    await flushMicrotasks();

    expect(controller.state.get().phase).toBe(PlayerPhaseEnum.PAUSED);
    expect(streamEl.paused).toBe(true);
    expect(keepAliveEl.paused).toBe(true);
    expect(active.mediaSession.playbackState).toBe('paused');
  });

  it('sets playbackState to playing when connection fails while resume play() is pending', async (): Promise<void> => {
    const active = requireHarness();
    const { controller, pc, streamEl } = await setupConnectedPlayer();

    active.mediaSession.triggerAction('pause');
    await flushMicrotasks();

    // eslint-disable-next-line @typescript-eslint/no-invalid-void-type -- the fake's pending play resolves with no value
    const pendingPlay = createDeferred<void>();
    active.mediaHandle.setPendingPlay(streamEl, pendingPlay);
    active.mediaSession.triggerAction('play');
    await flushMicrotasks();

    pc.setConnectionState('failed');
    await flushMicrotasks();

    expect(controller.state.get().phase).toBe(PlayerPhaseEnum.RECONNECTING);
    expect(active.mediaSession.playbackState).toBe('playing');

    pendingPlay.resolve();
    await flushMicrotasks();
    expect(controller.state.get().phase).toBe(PlayerPhaseEnum.RECONNECTING);
    expect(active.mediaSession.playbackState).toBe('playing');
  });

  it('sets playbackState to playing on stale-byte reconnect while resume play() is pending', async (): Promise<void> => {
    vi.useFakeTimers();
    const active = requireHarness();
    const { controller, pc, streamEl } = await setupConnectedPlayer();

    active.mediaSession.triggerAction('pause');
    await flushMicrotasks();

    // eslint-disable-next-line @typescript-eslint/no-invalid-void-type -- the fake's pending play resolves with no value
    const pendingPlay = createDeferred<void>();
    active.mediaHandle.setPendingPlay(streamEl, pendingPlay);
    pc.setStats({ bytesReceived: 2000 });

    active.mediaSession.triggerAction('play');
    await flushMicrotasks();

    await vi.advanceTimersByTimeAsync(2000);
    await flushMicrotasks();

    expect(pc.close).toHaveBeenCalledTimes(1);
    expect(active.pcRegistry.instances).toHaveLength(2);
    expect(controller.state.get().phase).toBe(PlayerPhaseEnum.RECONNECTING);
    expect(active.mediaSession.playbackState).toBe('playing');

    pendingPlay.resolve();
    await flushMicrotasks();
    expect(controller.state.get().phase).toBe(PlayerPhaseEnum.RECONNECTING);
    expect(active.mediaSession.playbackState).toBe('playing');
  });

  it('stops a running byte check on failure so old getStats() is never called again', async (): Promise<void> => {
    vi.useFakeTimers();
    const active = requireHarness();
    const { controller, pc } = await setupConnectedPlayer();
    pc.setStats({ bytesReceived: 2000 });

    active.visibility.setVisibility('visible');
    await flushMicrotasks();

    await vi.advanceTimersByTimeAsync(1000);
    await flushMicrotasks();

    pc.setConnectionState('failed');
    await flushMicrotasks();
    expect(pc.close).toHaveBeenCalledTimes(1);
    expect(controller.state.get().phase).toBe(PlayerPhaseEnum.RECONNECTING);

    const statsCallsAtFailure = pc.getStats.mock.calls.length;
    await vi.advanceTimersByTimeAsync(5000);
    await flushMicrotasks();

    expect(pc.getStats).toHaveBeenCalledTimes(statsCallsAtFailure);
  });

  it('gives a second connection after retry() its own 5 s disconnect grace period', async (): Promise<void> => {
    vi.useFakeTimers();
    const active = requireHarness();
    const { controller, pc } = await setupConnectedPlayer();

    pc.setConnectionState('disconnected');
    await flushMicrotasks();

    await vi.advanceTimersByTimeAsync(2000);
    await flushMicrotasks();
    controller.retry();
    await flushMicrotasks();
    expect(pc.close).toHaveBeenCalledTimes(1);

    const pc2 = active.pcRegistry.instances[1];
    if (pc2 === undefined) {
      throw new Error('Expected second RTCPeerConnection');
    }

    await vi.advanceTimersByTimeAsync(2000);
    await flushMicrotasks();
    pc2.setConnectionState('disconnected');
    await flushMicrotasks();

    await vi.advanceTimersByTimeAsync(4999);
    await flushMicrotasks();
    expect(pc2.close).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    await flushMicrotasks();
    expect(pc2.close).toHaveBeenCalledTimes(1);
    expect(controller.state.get().phase).toBe(PlayerPhaseEnum.RECONNECTING);
  });

  it('ignores a failed event from the replaced connection after controller.retry()', async (): Promise<void> => {
    vi.useFakeTimers();
    const active = requireHarness();
    const { controller, pc } = await setupConnectedPlayer();

    controller.retry();
    await flushMicrotasks();

    const pc2 = active.pcRegistry.instances[1];
    if (pc2 === undefined) {
      throw new Error('Expected second RTCPeerConnection');
    }
    const phaseAfterRetry = controller.state.get().phase;

    pc.setConnectionState('failed');
    await flushMicrotasks();
    await vi.advanceTimersByTimeAsync(5000);
    await flushMicrotasks();

    expect(pc2.close).not.toHaveBeenCalled();
    expect(active.pcRegistry.instances).toHaveLength(2);
    expect(controller.state.get().phase).toBe(phaseAfterRetry);
  });

  it('removes all document, window, and keep-alive event listeners on dispose()', async (): Promise<void> => {
    const docAddSpy = vi.spyOn(document, 'addEventListener');
    const docRemoveSpy = vi.spyOn(document, 'removeEventListener');
    const winAddSpy = vi.spyOn(window, 'addEventListener');
    const winRemoveSpy = vi.spyOn(window, 'removeEventListener');

    try {
      const active = requireHarness();
      defaultReceiverFetch(active);
      const controller = createPlayer({
        mode: SessionModeEnum.WEB,
        code: 'ABCDEF',
        name: 'TV',
        onLeave: (): void => undefined,
      });
      activeController = controller;
      await flushMicrotasks();

      const { keepAliveEl } = findAudioElements();
      const keepAliveRemoveSpy = vi.spyOn(keepAliveEl, 'removeEventListener');

      try {
        controller.dispose();
        activeController = null;
        await flushMicrotasks();

        const addedVisibilityListeners = docAddSpy.mock.calls
          .filter((call): boolean => call[0] === 'visibilitychange')
          .map((call): unknown => call[1]);
        const removedVisibilityListeners = docRemoveSpy.mock.calls
          .filter((call): boolean => call[0] === 'visibilitychange')
          .map((call): unknown => call[1]);

        expect(addedVisibilityListeners.length).toBeGreaterThanOrEqual(2);
        for (const listener of addedVisibilityListeners) {
          expect(typeof listener).toBe('function');
          expect(removedVisibilityListeners).toContain(listener);
        }

        const addedOnlineListeners = winAddSpy.mock.calls
          .filter((call): boolean => call[0] === 'online')
          .map((call): unknown => call[1]);
        const removedOnlineListeners = winRemoveSpy.mock.calls
          .filter((call): boolean => call[0] === 'online')
          .map((call): unknown => call[1]);

        expect(addedOnlineListeners.length).toBeGreaterThanOrEqual(1);
        for (const listener of addedOnlineListeners) {
          expect(typeof listener).toBe('function');
          expect(removedOnlineListeners).toContain(listener);
        }

        const removedPlayCalls = keepAliveRemoveSpy.mock.calls.filter((call): boolean => call[0] === 'play');
        expect(removedPlayCalls.length).toBeGreaterThanOrEqual(2);
      } finally {
        keepAliveRemoveSpy.mockRestore();
      }
    } finally {
      docAddSpy.mockRestore();
      docRemoveSpy.mockRestore();
      winAddSpy.mockRestore();
      winRemoveSpy.mockRestore();
    }
  });

  it('keeps sending playback reports while PAUSED as long as the connection stays open', async (): Promise<void> => {
    vi.useFakeTimers();
    const active = requireHarness();
    const { controller, pc, keepAliveEl } = await setupConnectedPlayer();

    const dc = pc.dataChannels[0];
    if (dc === undefined) {
      throw new Error('Expected playback-report data channel');
    }
    expect(dc.label).toBe(PLAYBACK_REPORT_CHANNEL);

    pc.setStats({ timestamp: 1000, packetsReceived: 50, packetsLost: 0, bytesReceived: 6400 });
    dc.open();
    await flushMicrotasks();

    await vi.advanceTimersByTimeAsync(PLAYBACK_REPORT_INTERVAL_MS);
    await flushMicrotasks();
    const sentWhilePlaying = dc.sent.length;
    expect(sentWhilePlaying).toBeGreaterThanOrEqual(1);

    // Pausing via media controls keeps the peer connection open, so reports continue in PAUSED.
    active.mediaSession.triggerAction('pause');
    await flushMicrotasks();
    expect(controller.state.get().phase).toBe(PlayerPhaseEnum.PAUSED);

    pc.setStats({ timestamp: 1250, packetsReceived: 62, packetsLost: 1, bytesReceived: 7936 });
    await vi.advanceTimersByTimeAsync(PLAYBACK_REPORT_INTERVAL_MS);
    await flushMicrotasks();
    expect(dc.sent).toHaveLength(sentWhilePlaying + 1);

    const parsedUserPause = playbackReportSchema.safeParse(JSON.parse(dc.sent.at(-1) ?? ''));
    expect(parsedUserPause.success).toBe(true);
    if (parsedUserPause.success) {
      expect(parsedUserPause.data).toEqual({
        timestampMs: 1250,
        packetsReceived: 62,
        packetsLost: 1,
        bytesReceived: 7936,
      });
    }

    // System keep-alive interruption also enters PAUSED with reports still flowing until the peer closes.
    active.mediaSession.triggerAction('play');
    await flushMicrotasks();
    keepAliveEl.pause();
    await flushMicrotasks();
    expect(controller.state.get().phase).toBe(PlayerPhaseEnum.PAUSED);

    pc.setStats({ timestamp: 1500, packetsReceived: 75, packetsLost: 1, bytesReceived: 9600 });
    await vi.advanceTimersByTimeAsync(PLAYBACK_REPORT_INTERVAL_MS);
    await flushMicrotasks();
    expect(dc.sent).toHaveLength(sentWhilePlaying + 2);

    pc.setConnectionState('failed');
    await flushMicrotasks();
    const sentAtFailure = dc.sent.length;
    const statsAtFailure = pc.getStats.mock.calls.length;
    await vi.advanceTimersByTimeAsync(PLAYBACK_REPORT_INTERVAL_MS * 4);
    await flushMicrotasks();
    expect(dc.sent).toHaveLength(sentAtFailure);
    expect(pc.getStats).toHaveBeenCalledTimes(statsAtFailure);
  });
});
