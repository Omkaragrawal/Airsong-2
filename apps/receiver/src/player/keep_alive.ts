/**
 * A near-silent looping audio element that keeps the page eligible for background audio.
 *
 * Chrome and Firefox only grant a page a media notification — and on Android the right to keep
 * running once backgrounded — when an ordinary media element is playing; a live MediaStream alone
 * does not qualify. So alongside the real stream we loop a tiny generated WAV. It is quiet enough
 * to be inaudible but, per Firefox, not so quiet that it is treated as silence.
 */

export type KeepAliveControllerType = {
  readonly element: HTMLAudioElement;
  play: () => Promise<void>;
  pause: () => void;
  onInterrupted: (listener: () => void) => void;
  onResumed: (listener: () => void) => void;
  dispose: () => void;
};

const SAMPLE_RATE = 8000;
const DURATION_SECONDS = 10;
const TONE_HZ = 20;
const PEAK_AMPLITUDE = 16;
const HEADER_SIZE = 44;

/**
 * Builds a 10 s, 8 kHz, mono, 16-bit PCM WAV of a 20 Hz sine at peak amplitude 16 (~-66 dBFS).
 * The sample count is an exact multiple of the tone's period, so the loop seam has no click.
 */
function buildKeepAliveWav(): Blob {
  const sampleCount = SAMPLE_RATE * DURATION_SECONDS;
  const dataSize = sampleCount * 2;
  const buffer = new ArrayBuffer(HEADER_SIZE + dataSize);
  const view = new DataView(buffer);

  const writeAscii = (offset: number, text: string): void => {
    for (let index = 0; index < text.length; index += 1) {
      view.setUint8(offset + index, text.charCodeAt(index));
    }
  };

  writeAscii(0, 'RIFF');
  view.setUint32(4, 36 + dataSize, true);
  writeAscii(8, 'WAVE');
  writeAscii(12, 'fmt ');
  view.setUint32(16, 16, true); // PCM fmt chunk size
  view.setUint16(20, 1, true); // audio format: PCM
  view.setUint16(22, 1, true); // channels: mono
  view.setUint32(24, SAMPLE_RATE, true);
  view.setUint32(28, SAMPLE_RATE * 2, true); // byte rate = rate * channels * bytesPerSample
  view.setUint16(32, 2, true); // block align = channels * bytesPerSample
  view.setUint16(34, 16, true); // bits per sample
  writeAscii(36, 'data');
  view.setUint32(40, dataSize, true);

  for (let index = 0; index < sampleCount; index += 1) {
    const sample = Math.round(PEAK_AMPLITUDE * Math.sin((2 * Math.PI * TONE_HZ * index) / SAMPLE_RATE));
    view.setInt16(HEADER_SIZE + index * 2, sample, true);
  }

  return new Blob([buffer], { type: 'audio/wav' });
}

export function createKeepAlive(): KeepAliveControllerType {
  const element = new Audio();
  element.loop = true;
  element.volume = 1;
  const blobUrl = URL.createObjectURL(buildKeepAliveWav());
  element.src = blobUrl;
  element.style.display = 'none';
  document.body.append(element);

  const interruptedListeners = new Set<() => void>();
  const resumedListeners = new Set<() => void>();

  // Browsers emit 'play'/'pause' only on a real state change, and only after the call returns. We
  // arm a one-shot counter when our own call makes that change — seen synchronously, as the
  // element's paused flag flipping — so the matching event is recognised as self-caused and fires
  // no listener. A call that changes nothing (play while playing, pause while paused, a refused
  // play that leaves the element paused) arms nothing, and a rejected play() never un-arms, so
  // neither can swallow nor make us misread the next real event.
  let ignorePlayEvents = 0;
  let ignorePauseEvents = 0;
  // True after the system paused us (not after our own pause), cleared by any play. A play we did
  // not make while this holds is the system resuming us, so it runs onResumed; our own play ends
  // the interruption itself, so a self-caused play never does.
  let interrupted = false;
  let disposed = false;

  const onPlayEvent = (): void => {
    if (ignorePlayEvents > 0) {
      ignorePlayEvents -= 1;
      interrupted = false;
      return;
    }
    if (interrupted) {
      interrupted = false;
      for (const listener of resumedListeners) {
        listener();
      }
    }
  };

  const onPauseEvent = (): void => {
    if (ignorePauseEvents > 0) {
      // Our own pause: not a system interruption, so it leaves no interruption to resume from.
      ignorePauseEvents -= 1;
      return;
    }
    interrupted = true;
    for (const listener of interruptedListeners) {
      listener();
    }
  };

  element.addEventListener('play', onPlayEvent);
  element.addEventListener('pause', onPauseEvent);

  // Read through a call so the before/after reads below are re-evaluated rather than narrowed to a
  // constant by the compiler (the element's paused flag changes inside element.play()/pause()).
  const isPaused = (): boolean => element.paused;

  const play = (): Promise<void> => {
    // Ownership is decided by the synchronous paused→playing flip, not by the play() promise: a
    // refused play leaves the element paused (so we arm nothing), and a later rejection changes
    // nothing, so a pending play aborted by a pause can't make us misread the next real event. We
    // never tie our own resolution to element.play(): it may hang or reject, and listening matters.
    const wasPaused = isPaused();
    void element.play().catch((): void => undefined);
    if (wasPaused && !isPaused()) {
      ignorePlayEvents += 1;
    }
    return Promise.resolve();
  };

  const pause = (): void => {
    // Only a real playing→paused flip emits a 'pause' event; arm it as self-caused only then.
    const wasPlaying = !isPaused();
    element.pause();
    if (wasPlaying && isPaused()) {
      ignorePauseEvents += 1;
    }
  };

  const onInterrupted = (listener: () => void): void => {
    interruptedListeners.add(listener);
  };

  const onResumed = (listener: () => void): void => {
    resumedListeners.add(listener);
  };

  const dispose = (): void => {
    if (disposed) {
      return;
    }
    disposed = true;
    element.removeEventListener('play', onPlayEvent);
    element.removeEventListener('pause', onPauseEvent);
    interruptedListeners.clear();
    resumedListeners.clear();
    element.pause();
    element.remove();
    URL.revokeObjectURL(blobUrl);
  };

  return { element, play, pause, onInterrupted, onResumed, dispose };
}
