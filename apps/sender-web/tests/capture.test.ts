import { afterEach, describe, expect, it, vi, type Mock } from 'vitest';

import { captureDisplayAudio, createTestToneTrack } from '../src/capture.js';
import { SenderWebError, SenderWebErrorEnum } from '../src/errors.js';

type FakeTrackType = {
  kind: 'audio' | 'video';
  stop: Mock<() => void>;
};

type FakeOscillatorType = {
  frequency: { value: number };
  connect: Mock<(destination: unknown) => void>;
  start: Mock<() => void>;
  stop: Mock<() => void>;
};

type FakeAudioHandlesType = {
  oscillator: FakeOscillatorType;
  destination: MediaStreamAudioDestinationNode;
  contextClose: Mock<() => Promise<void>>;
};

type GetDisplayMediaFnType = (constraints?: DisplayMediaStreamOptions) => Promise<MediaStream>;

const originalMediaDevices = Object.getOwnPropertyDescriptor(navigator, 'mediaDevices');

function createFakeTrack(kind: 'audio' | 'video'): FakeTrackType {
  return {
    kind,
    stop: vi.fn<() => void>(),
  };
}

function installFakeAudioContext(audioTracks: FakeTrackType[]): FakeAudioHandlesType {
  const oscillator: FakeOscillatorType = {
    frequency: { value: 0 },
    connect: vi.fn<(destination: unknown) => void>(),
    start: vi.fn<() => void>(),
    stop: vi.fn<() => void>(),
  };
  const contextClose = vi.fn<() => Promise<void>>().mockResolvedValue(undefined);
  const destination = {
    stream: {
      getAudioTracks: (): MediaStreamTrack[] => audioTracks as unknown as MediaStreamTrack[],
    } as unknown as MediaStream,
  } as unknown as MediaStreamAudioDestinationNode;

  class FakeAudioContext {
    public createOscillator(): OscillatorNode {
      return oscillator as unknown as OscillatorNode;
    }

    public createMediaStreamDestination(): MediaStreamAudioDestinationNode {
      return destination;
    }

    public close(): Promise<void> {
      return contextClose();
    }
  }

  vi.stubGlobal('AudioContext', FakeAudioContext);
  return { oscillator, destination, contextClose };
}

function setGetDisplayMedia(mockFn: Mock<GetDisplayMediaFnType>): void {
  Object.defineProperty(navigator, 'mediaDevices', {
    configurable: true,
    writable: true,
    value: { getDisplayMedia: mockFn },
  });
}

describe('capture', (): void => {
  afterEach((): void => {
    if (originalMediaDevices === undefined) {
      Reflect.deleteProperty(navigator, 'mediaDevices');
    } else {
      Object.defineProperty(navigator, 'mediaDevices', originalMediaDevices);
    }
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('returns test-tone track and a dispose handle that stops oscillator and closes AudioContext', (): void => {
    const fakeTrack = createFakeTrack('audio');
    const { oscillator, destination, contextClose } = installFakeAudioContext([fakeTrack]);

    const source = createTestToneTrack();

    expect(source.track).toBe(fakeTrack as unknown as MediaStreamTrack);
    expect(oscillator.frequency.value).toBe(440);
    expect(oscillator.connect).toHaveBeenCalledWith(destination);
    expect(oscillator.start).toHaveBeenCalledTimes(1);
    expect(oscillator.stop).not.toHaveBeenCalled();
    expect(contextClose).not.toHaveBeenCalled();

    source.dispose();

    expect(oscillator.stop).toHaveBeenCalledTimes(1);
    expect(contextClose).toHaveBeenCalledTimes(1);
  });

  it('disposes oscillator and closes AudioContext when test-tone track creation yields no track', (): void => {
    const { oscillator, contextClose } = installFakeAudioContext([]);

    let caught: unknown;
    try {
      createTestToneTrack();
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(SenderWebError);
    if (caught instanceof SenderWebError) {
      expect(caught.kind).toBe(SenderWebErrorEnum.NO_AUDIO_TRACK);
    }
    expect(oscillator.stop).toHaveBeenCalledTimes(1);
    expect(contextClose).toHaveBeenCalledTimes(1);
  });

  it('captures display audio with low-processing settings and stops video tracks', async (): Promise<void> => {
    const videoTrack = createFakeTrack('video');
    const audioTrack = createFakeTrack('audio');
    const stream = {
      getVideoTracks: (): MediaStreamTrack[] => [videoTrack as unknown as MediaStreamTrack],
      getAudioTracks: (): MediaStreamTrack[] => [audioTrack as unknown as MediaStreamTrack],
      getTracks: (): MediaStreamTrack[] => [videoTrack, audioTrack] as unknown as MediaStreamTrack[],
    } as unknown as MediaStream;
    const getDisplayMedia = vi.fn<GetDisplayMediaFnType>().mockResolvedValue(stream);
    setGetDisplayMedia(getDisplayMedia);

    const track = await captureDisplayAudio();

    expect(track).toBe(audioTrack as unknown as MediaStreamTrack);
    expect(getDisplayMedia).toHaveBeenCalledWith({
      video: true,
      audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
      systemAudio: 'include',
      selfBrowserSurface: 'exclude',
    });
    expect(videoTrack.stop).toHaveBeenCalledTimes(1);
    expect(audioTrack.stop).not.toHaveBeenCalled();
  });

  it('stops all tracks and throws NO_AUDIO_TRACK when display capture has no audio track', async (): Promise<void> => {
    const videoTrack = createFakeTrack('video');
    const stream = {
      getVideoTracks: (): MediaStreamTrack[] => [videoTrack as unknown as MediaStreamTrack],
      getAudioTracks: (): MediaStreamTrack[] => [],
      getTracks: (): MediaStreamTrack[] => [videoTrack as unknown as MediaStreamTrack],
    } as unknown as MediaStream;
    setGetDisplayMedia(vi.fn<GetDisplayMediaFnType>().mockResolvedValue(stream));

    await expect(captureDisplayAudio()).rejects.toMatchObject({
      kind: SenderWebErrorEnum.NO_AUDIO_TRACK,
    });
    expect(videoTrack.stop).toHaveBeenCalledTimes(1);
  });

  it('throws CAPTURE_FAILED when getDisplayMedia rejects', async (): Promise<void> => {
    setGetDisplayMedia(vi.fn<GetDisplayMediaFnType>().mockRejectedValue(new Error('Permission denied')));

    await expect(captureDisplayAudio()).rejects.toMatchObject({
      kind: SenderWebErrorEnum.CAPTURE_FAILED,
    });
  });
});
