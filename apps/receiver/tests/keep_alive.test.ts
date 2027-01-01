import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createKeepAlive, type KeepAliveControllerType } from '../src/player/keep_alive.js';

import { createDeferred, flushMicrotasks } from './helpers/async_helpers.js';
import { installFakeObjectUrls, type FakeObjectUrlsHandleType } from './helpers/fake_browser_apis.js';
import { installFakeMediaElements, type FakeMediaElementsHandleType } from './helpers/fake_media_elements.js';

function readAscii(bytes: Uint8Array, start: number, length: number): string {
  return String.fromCharCode(...bytes.slice(start, start + length));
}

describe('keepAlive', (): void => {
  let mediaHandle: FakeMediaElementsHandleType | null = null;
  let objectUrls: FakeObjectUrlsHandleType | null = null;
  let activeKeepAlive: KeepAliveControllerType | null = null;

  beforeEach((): void => {
    mediaHandle = installFakeMediaElements();
    objectUrls = installFakeObjectUrls();
  });

  afterEach((): void => {
    activeKeepAlive?.dispose();
    activeKeepAlive = null;
    mediaHandle?.restore();
    mediaHandle = null;
    objectUrls?.restore();
    objectUrls = null;
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('creates an unmuted looping audio element with volume 1, a blob URL, and no srcObject', (): void => {
    activeKeepAlive = createKeepAlive();

    const { element } = activeKeepAlive;
    expect(element.tagName).toBe('AUDIO');
    expect(element.loop).toBe(true);
    expect(element.muted).toBe(false);
    expect(element.volume).toBe(1);
    expect(element.srcObject).toBeNull();
    expect(element.src.startsWith('blob:')).toBe(true);
    expect(document.body.contains(element)).toBe(true);
  });

  it('generates a valid 10 s 8 kHz mono 16-bit 20 Hz sine WAV with peak 16 and seamless loop', async (): Promise<void> => {
    activeKeepAlive = createKeepAlive();

    const blob = objectUrls?.getBlob(activeKeepAlive.element.src);
    if (blob === undefined) {
      throw new Error('Expected createObjectURL to receive a Blob');
    }

    const buffer = await blob.arrayBuffer();
    const bytes = new Uint8Array(buffer);
    const view = new DataView(buffer);

    const expectedSampleRate = 8000;
    const expectedChannels = 1;
    const expectedBitsPerSample = 16;
    const expectedDurationSeconds = 10;
    const expectedSampleCount = expectedSampleRate * expectedDurationSeconds;
    const expectedDataSize = expectedSampleCount * expectedChannels * (expectedBitsPerSample / 8);
    const headerSize = 44;

    expect(bytes.byteLength).toBe(headerSize + expectedDataSize);
    expect(readAscii(bytes, 0, 4)).toBe('RIFF');
    expect(view.getUint32(4, true)).toBe(36 + expectedDataSize);
    expect(readAscii(bytes, 8, 4)).toBe('WAVE');
    expect(readAscii(bytes, 12, 4)).toBe('fmt ');
    expect(view.getUint32(16, true)).toBe(16);
    expect(view.getUint16(20, true)).toBe(1);
    expect(view.getUint16(22, true)).toBe(expectedChannels);
    expect(view.getUint32(24, true)).toBe(expectedSampleRate);
    expect(view.getUint32(28, true)).toBe(expectedSampleRate * expectedChannels * (expectedBitsPerSample / 8));
    expect(view.getUint16(32, true)).toBe(expectedChannels * (expectedBitsPerSample / 8));
    expect(view.getUint16(34, true)).toBe(expectedBitsPerSample);
    expect(readAscii(bytes, 36, 4)).toBe('data');
    expect(view.getUint32(40, true)).toBe(expectedDataSize);

    let maxDeviation = 0;
    let peak = 0;
    for (let index = 0; index < expectedSampleCount; index += 1) {
      const sample = view.getInt16(headerSize + index * 2, true);
      const ideal = 16 * Math.sin((2 * Math.PI * 20 * index) / expectedSampleRate);
      maxDeviation = Math.max(maxDeviation, Math.abs(sample - ideal));
      peak = Math.max(peak, Math.abs(sample));
    }

    const firstSample = view.getInt16(headerSize, true);
    const lastSample = view.getInt16(headerSize + (expectedSampleCount - 1) * 2, true);

    expect(maxDeviation).toBeLessThanOrEqual(1);
    expect(peak).toBe(16);
    expect(firstSample).toBe(0);
    expect(Math.abs(lastSample - firstSample)).toBeLessThanOrEqual(1);
  });

  it('fires onInterrupted on external pause and onResumed on external play while ignoring own play and pause', async (): Promise<void> => {
    activeKeepAlive = createKeepAlive();
    const onInterrupted = vi.fn<() => void>();
    const onResumed = vi.fn<() => void>();
    const domEvents: string[] = [];

    activeKeepAlive.element.addEventListener('play', (): void => {
      domEvents.push('play');
    });
    activeKeepAlive.element.addEventListener('pause', (): void => {
      domEvents.push('pause');
    });

    activeKeepAlive.onInterrupted(onInterrupted);
    activeKeepAlive.onResumed(onResumed);

    await activeKeepAlive.play();
    await flushMicrotasks();
    expect(activeKeepAlive.element.paused).toBe(false);
    expect(domEvents).toEqual(['play']);
    expect(onResumed).not.toHaveBeenCalled();
    expect(onInterrupted).not.toHaveBeenCalled();

    // System interrupts playback by pausing the element directly without calling keepAlive.pause().
    activeKeepAlive.element.pause();
    await flushMicrotasks();
    expect(activeKeepAlive.element.paused).toBe(true);
    expect(domEvents).toEqual(['play', 'pause']);
    expect(onInterrupted).toHaveBeenCalledTimes(1);
    expect(onResumed).not.toHaveBeenCalled();

    // System resumes playback directly without calling keepAlive.play().
    await activeKeepAlive.element.play();
    await flushMicrotasks();
    expect(activeKeepAlive.element.paused).toBe(false);
    expect(domEvents).toEqual(['play', 'pause', 'play']);
    expect(onResumed).toHaveBeenCalledTimes(1);
    expect(onInterrupted).toHaveBeenCalledTimes(1);

    // Our own pause() must not fire onInterrupted even though the DOM pause event fires.
    activeKeepAlive.pause();
    await flushMicrotasks();
    expect(activeKeepAlive.element.paused).toBe(true);
    expect(domEvents).toEqual(['play', 'pause', 'play', 'pause']);
    expect(onInterrupted).toHaveBeenCalledTimes(1);

    // Our own play() after our own pause() must not fire onResumed.
    await activeKeepAlive.play();
    await flushMicrotasks();
    expect(activeKeepAlive.element.paused).toBe(false);
    expect(domEvents).toEqual(['play', 'pause', 'play', 'pause', 'play']);
    expect(onResumed).toHaveBeenCalledTimes(1);
  });

  it('calls no listener on pause() directly followed by play() or play() directly followed by pause()', async (): Promise<void> => {
    activeKeepAlive = createKeepAlive();
    const onInterrupted = vi.fn<() => void>();
    const onResumed = vi.fn<() => void>();
    const domEvents: string[] = [];

    activeKeepAlive.element.addEventListener('play', (): void => {
      domEvents.push('play');
    });
    activeKeepAlive.element.addEventListener('pause', (): void => {
      domEvents.push('pause');
    });
    activeKeepAlive.onInterrupted(onInterrupted);
    activeKeepAlive.onResumed(onResumed);

    await activeKeepAlive.play();
    await flushMicrotasks();
    domEvents.length = 0;

    // pause() immediately followed by play() while playing emits both DOM events and triggers neither listener.
    activeKeepAlive.pause();
    const replayPromise = activeKeepAlive.play();
    await replayPromise;
    await flushMicrotasks();

    expect(activeKeepAlive.element.paused).toBe(false);
    expect(domEvents).toEqual(['pause', 'play']);
    expect(onInterrupted).not.toHaveBeenCalled();
    expect(onResumed).not.toHaveBeenCalled();

    activeKeepAlive.pause();
    await flushMicrotasks();
    domEvents.length = 0;

    // play() immediately followed by pause() while paused emits both DOM events and triggers neither listener.
    const playPromise = activeKeepAlive.play();
    activeKeepAlive.pause();
    await playPromise;
    await flushMicrotasks();

    expect(activeKeepAlive.element.paused).toBe(true);
    expect(domEvents).toEqual(['play', 'pause']);
    expect(onInterrupted).not.toHaveBeenCalled();
    expect(onResumed).not.toHaveBeenCalled();

    // A subsequent real system interruption still runs onInterrupted.
    await activeKeepAlive.play();
    await flushMicrotasks();
    activeKeepAlive.element.pause();
    await flushMicrotasks();
    expect(onInterrupted).toHaveBeenCalledTimes(1);
  });

  it('still calls onInterrupted on system pause after play() was called while already playing', async (): Promise<void> => {
    activeKeepAlive = createKeepAlive();
    const onInterrupted = vi.fn<() => void>();
    const onResumed = vi.fn<() => void>();
    activeKeepAlive.onInterrupted(onInterrupted);
    activeKeepAlive.onResumed(onResumed);

    await activeKeepAlive.play();
    await flushMicrotasks();

    // Redundant play() while already playing emits no DOM event and must not swallow the next system pause.
    await activeKeepAlive.play();
    await flushMicrotasks();

    activeKeepAlive.element.pause();
    await flushMicrotasks();

    expect(onInterrupted).toHaveBeenCalledTimes(1);
    expect(onResumed).not.toHaveBeenCalled();
  });

  it('still calls onResumed on system play after pause() on an already interrupted element', async (): Promise<void> => {
    activeKeepAlive = createKeepAlive();
    const onInterrupted = vi.fn<() => void>();
    const onResumed = vi.fn<() => void>();
    activeKeepAlive.onInterrupted(onInterrupted);
    activeKeepAlive.onResumed(onResumed);

    await activeKeepAlive.play();
    await flushMicrotasks();

    activeKeepAlive.element.pause();
    await flushMicrotasks();
    expect(onInterrupted).toHaveBeenCalledTimes(1);

    // Calling pause() when already paused and interrupted emits no event and preserves the interrupted state.
    activeKeepAlive.pause();
    await flushMicrotasks();

    await activeKeepAlive.element.play();
    await flushMicrotasks();

    expect(onResumed).toHaveBeenCalledTimes(1);
    expect(onInterrupted).toHaveBeenCalledTimes(1);
  });

  it('never rejects from play() when blocked and does not swallow a later interruption', async (): Promise<void> => {
    activeKeepAlive = createKeepAlive();
    const onInterrupted = vi.fn<() => void>();
    activeKeepAlive.onInterrupted(onInterrupted);

    mediaHandle?.setRejectPlay(activeKeepAlive.element, new DOMException('NotAllowedError', 'NotAllowedError'));

    await expect(activeKeepAlive.play()).resolves.toBeUndefined();
    expect(activeKeepAlive.element.paused).toBe(true);

    activeKeepAlive.pause();
    await flushMicrotasks();
    expect(onInterrupted).not.toHaveBeenCalled();

    mediaHandle?.setRejectPlay(activeKeepAlive.element, null);
    await activeKeepAlive.play();
    await flushMicrotasks();
    activeKeepAlive.element.pause();
    await flushMicrotasks();
    expect(onInterrupted).toHaveBeenCalledTimes(1);
  });

  it('pauses, removes the element, revokes the blob URL, and stops calling listeners on dispose()', async (): Promise<void> => {
    activeKeepAlive = createKeepAlive();
    const blobUrl = activeKeepAlive.element.src;
    const onInterrupted = vi.fn<() => void>();
    const onResumed = vi.fn<() => void>();
    const observedEvents: string[] = [];

    activeKeepAlive.element.addEventListener('pause', (): void => {
      observedEvents.push('pause');
    });
    activeKeepAlive.element.addEventListener('play', (): void => {
      observedEvents.push('play');
    });

    activeKeepAlive.onInterrupted(onInterrupted);
    activeKeepAlive.onResumed(onResumed);

    await activeKeepAlive.play();
    await flushMicrotasks();
    expect(activeKeepAlive.element.paused).toBe(false);
    observedEvents.length = 0;

    activeKeepAlive.dispose();
    expect(activeKeepAlive.element.paused).toBe(true);
    expect(document.body.contains(activeKeepAlive.element)).toBe(false);
    expect(objectUrls?.revoked).toEqual([blobUrl]);

    await flushMicrotasks();
    expect(observedEvents).toEqual(['pause']);
    expect(onInterrupted).not.toHaveBeenCalled();

    // Events emitted directly on the disposed element prove triggers still fire while listeners stay silent.
    await activeKeepAlive.element.play();
    activeKeepAlive.element.pause();
    await flushMicrotasks();
    expect(observedEvents).toEqual(['pause', 'play', 'pause']);
    expect(onResumed).not.toHaveBeenCalled();
    expect(onInterrupted).not.toHaveBeenCalled();
  });

  it('ignores a rejected earlier play() when pause() and play() follow directly after an interruption', async (): Promise<void> => {
    activeKeepAlive = createKeepAlive();
    const onInterrupted = vi.fn<() => void>();
    const onResumed = vi.fn<() => void>();
    activeKeepAlive.onInterrupted(onInterrupted);
    activeKeepAlive.onResumed(onResumed);

    await activeKeepAlive.play();
    await flushMicrotasks();

    // System interrupts playback first so an unguarded play event would fire onResumed.
    activeKeepAlive.element.pause();
    await flushMicrotasks();
    expect(onInterrupted).toHaveBeenCalledTimes(1);

    // eslint-disable-next-line @typescript-eslint/no-invalid-void-type -- the fake's pending play resolves with no value
    const pendingPlay = createDeferred<void>();
    mediaHandle?.setPendingPlay(activeKeepAlive.element, pendingPlay);
    await activeKeepAlive.play();
    await flushMicrotasks();

    // Aborting the pending play via pause() followed directly by play() must not consume the second play's arm.
    activeKeepAlive.pause();
    const secondPlay = activeKeepAlive.play();
    await secondPlay;
    await flushMicrotasks();

    expect(onResumed).not.toHaveBeenCalled();
    expect(activeKeepAlive.element.paused).toBe(false);

    // A later system pause and play still trigger onInterrupted and onResumed as normal.
    activeKeepAlive.element.pause();
    await flushMicrotasks();
    expect(onInterrupted).toHaveBeenCalledTimes(2);

    await activeKeepAlive.element.play();
    await flushMicrotasks();
    expect(onResumed).toHaveBeenCalledTimes(1);
  });

  it('clears the interrupted state on own play() so a later system play after own pause does not call onResumed', async (): Promise<void> => {
    activeKeepAlive = createKeepAlive();
    const onInterrupted = vi.fn<() => void>();
    const onResumed = vi.fn<() => void>();
    activeKeepAlive.onInterrupted(onInterrupted);
    activeKeepAlive.onResumed(onResumed);

    await activeKeepAlive.play();
    await flushMicrotasks();

    activeKeepAlive.element.pause();
    await flushMicrotasks();
    expect(onInterrupted).toHaveBeenCalledTimes(1);

    await activeKeepAlive.play();
    await flushMicrotasks();
    expect(onResumed).not.toHaveBeenCalled();

    activeKeepAlive.pause();
    await flushMicrotasks();

    await activeKeepAlive.element.play();
    await flushMicrotasks();
    expect(onResumed).not.toHaveBeenCalled();
    expect(onInterrupted).toHaveBeenCalledTimes(1);
  });

  it('runs onInterrupted and onResumed once after a refused play() then own play()', async (): Promise<void> => {
    activeKeepAlive = createKeepAlive();
    const onInterrupted = vi.fn<() => void>();
    const onResumed = vi.fn<() => void>();
    activeKeepAlive.onInterrupted(onInterrupted);
    activeKeepAlive.onResumed(onResumed);

    mediaHandle?.setRejectPlay(activeKeepAlive.element, new DOMException('NotAllowedError', 'NotAllowedError'));
    await activeKeepAlive.play();
    await flushMicrotasks();
    expect(activeKeepAlive.element.paused).toBe(true);

    mediaHandle?.setRejectPlay(activeKeepAlive.element, null);
    await activeKeepAlive.play();
    await flushMicrotasks();
    expect(activeKeepAlive.element.paused).toBe(false);
    expect(onInterrupted).not.toHaveBeenCalled();
    expect(onResumed).not.toHaveBeenCalled();

    activeKeepAlive.element.pause();
    await flushMicrotasks();
    expect(onInterrupted).toHaveBeenCalledTimes(1);
    expect(onResumed).not.toHaveBeenCalled();

    await activeKeepAlive.element.play();
    await flushMicrotasks();
    expect(onInterrupted).toHaveBeenCalledTimes(1);
    expect(onResumed).toHaveBeenCalledTimes(1);
  });
});
