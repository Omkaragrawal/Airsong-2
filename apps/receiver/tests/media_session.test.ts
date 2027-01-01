import { afterEach, describe, expect, it, vi } from 'vitest';

import { createMediaControls } from '../src/player/media_session.js';

import { installFakeMediaSession, type FakeMediaSessionHandleType } from './helpers/fake_browser_apis.js';

describe('createMediaControls', (): void => {
  let mediaSessionHandle: FakeMediaSessionHandleType | null = null;
  const originalMediaSessionDescriptor = Object.getOwnPropertyDescriptor(navigator, 'mediaSession');
  const originalMediaMetadataDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'MediaMetadata');

  afterEach((): void => {
    mediaSessionHandle?.restore();
    mediaSessionHandle = null;
    if (originalMediaSessionDescriptor === undefined) {
      Reflect.deleteProperty(navigator, 'mediaSession');
    } else {
      Object.defineProperty(navigator, 'mediaSession', originalMediaSessionDescriptor);
    }
    if (originalMediaMetadataDescriptor === undefined) {
      Reflect.deleteProperty(globalThis, 'MediaMetadata');
    } else {
      Object.defineProperty(globalThis, 'MediaMetadata', originalMediaMetadataDescriptor);
    }
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('does nothing and never throws when navigator.mediaSession is unavailable', (): void => {
    Reflect.deleteProperty(navigator, 'mediaSession');

    const controls = createMediaControls({
      onPlay: (): void => undefined,
      onPause: (): void => undefined,
    });

    expect((): void => {
      controls.setTitle('Living Room');
      controls.setPlaying(true);
      controls.setPlaying(false);
      controls.dispose();
    }).not.toThrow();
  });

  it('does nothing and never throws when MediaMetadata is unavailable', (): void => {
    mediaSessionHandle = installFakeMediaSession();
    Reflect.deleteProperty(globalThis, 'MediaMetadata');

    const controls = createMediaControls({
      onPlay: (): void => undefined,
      onPause: (): void => undefined,
    });

    expect((): void => {
      controls.setTitle('Living Room');
      controls.setPlaying(true);
      controls.setPlaying(false);
      controls.dispose();
    }).not.toThrow();

    expect(mediaSessionHandle.metadata).toBeNull();
    expect(mediaSessionHandle.playbackState).toBe('none');
    expect(mediaSessionHandle.setActionHandlerSpy).not.toHaveBeenCalled();
    expect(mediaSessionHandle.setPositionStateSpy).not.toHaveBeenCalled();
  });

  it('sets MediaMetadata with the given title, artist Airsong, and sized PNG artwork', (): void => {
    mediaSessionHandle = installFakeMediaSession();

    const controls = createMediaControls({
      onPlay: (): void => undefined,
      onPause: (): void => undefined,
    });

    controls.setTitle('Living Room');

    const metadata = mediaSessionHandle.metadata;
    expect(metadata).not.toBeNull();
    expect(metadata?.title).toBe('Living Room');
    expect(metadata?.artist).toBe('Airsong');
    expect(metadata?.artwork).toEqual([
      { src: '/pwa-192x192.png', sizes: '192x192', type: 'image/png' },
      { src: '/pwa-512x512.png', sizes: '512x512', type: 'image/png' },
    ]);
  });

  it('sets playbackState and an infinite position state in setPlaying()', (): void => {
    mediaSessionHandle = installFakeMediaSession();

    const controls = createMediaControls({
      onPlay: (): void => undefined,
      onPause: (): void => undefined,
    });

    controls.setPlaying(true);
    expect(mediaSessionHandle.playbackState).toBe('playing');
    expect(mediaSessionHandle.setPositionStateSpy).toHaveBeenCalledWith(
      expect.objectContaining({ duration: Number.POSITIVE_INFINITY }),
    );

    controls.setPlaying(false);
    expect(mediaSessionHandle.playbackState).toBe('paused');
  });

  it('ignores errors when the browser refuses position state', (): void => {
    mediaSessionHandle = installFakeMediaSession({
      positionStateError: new TypeError('Infinity duration is not supported'),
    });

    const controls = createMediaControls({
      onPlay: (): void => undefined,
      onPause: (): void => undefined,
    });

    expect((): void => {
      controls.setPlaying(true);
      controls.setPlaying(false);
    }).not.toThrow();

    expect(mediaSessionHandle.setPositionStateSpy).toHaveBeenCalled();
    expect(mediaSessionHandle.playbackState).toBe('paused');
  });

  it('invokes onPlay and onPause for play and pause actions and ignores unsupported actions', (): void => {
    mediaSessionHandle = installFakeMediaSession({ unsupportedActions: ['pause'] });
    const onPlay = vi.fn<() => void>();
    const onPause = vi.fn<() => void>();

    expect((): void => {
      createMediaControls({ onPlay, onPause });
    }).not.toThrow();

    mediaSessionHandle.triggerAction('play');
    expect(onPlay).toHaveBeenCalledTimes(1);
    expect(onPause).not.toHaveBeenCalled();

    mediaSessionHandle.restore();
    mediaSessionHandle = installFakeMediaSession();
    const onPlaySupported = vi.fn<() => void>();
    const onPauseSupported = vi.fn<() => void>();

    createMediaControls({ onPlay: onPlaySupported, onPause: onPauseSupported });
    mediaSessionHandle.triggerAction('pause');
    expect(onPauseSupported).toHaveBeenCalledTimes(1);
    expect(onPlaySupported).not.toHaveBeenCalled();
  });

  it('removes action handlers, clears metadata, and resets playbackState to none on dispose()', (): void => {
    mediaSessionHandle = installFakeMediaSession();
    const onPlay = vi.fn<() => void>();
    const onPause = vi.fn<() => void>();

    const controls = createMediaControls({ onPlay, onPause });
    controls.setTitle('Studio');
    controls.setPlaying(true);

    controls.dispose();

    expect(mediaSessionHandle.setActionHandlerSpy).toHaveBeenCalledWith('play', null);
    expect(mediaSessionHandle.setActionHandlerSpy).toHaveBeenCalledWith('pause', null);
    expect(mediaSessionHandle.metadata).toBeNull();
    expect(mediaSessionHandle.playbackState).toBe('none');

    mediaSessionHandle.triggerAction('play');
    mediaSessionHandle.triggerAction('pause');
    expect(onPlay).not.toHaveBeenCalled();
    expect(onPause).not.toHaveBeenCalled();
  });
});
