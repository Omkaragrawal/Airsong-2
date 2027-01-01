/**
 * Thin wrapper over the Media Session API: metadata, playback state and play/pause actions, so a
 * backgrounded page shows a proper media notification and its lock-screen controls work. Entirely
 * feature-detected — on a browser without it, every method is a silent no-op.
 */

export type MediaControlsDepsType = {
  onPlay: () => void;
  onPause: () => void;
};

export type MediaControlsType = {
  setTitle: (title: string) => void;
  setPlaying: (playing: boolean) => void;
  dispose: () => void;
};

const ARTWORK: MediaImage[] = [
  { src: '/pwa-192x192.png', sizes: '192x192', type: 'image/png' },
  { src: '/pwa-512x512.png', sizes: '512x512', type: 'image/png' },
];

const NO_OP_CONTROLS: MediaControlsType = {
  setTitle: (): void => undefined,
  setPlaying: (): void => undefined,
  dispose: (): void => undefined,
};

/** Registers one action handler, ignoring a browser that does not know that action. */
function setHandler(
  session: MediaSession,
  action: MediaSessionAction,
  handler: MediaSessionActionHandler | null,
): void {
  try {
    session.setActionHandler(action, handler);
  } catch {
    // The browser does not support this action; nothing to wire up.
  }
}

export function createMediaControls(deps: MediaControlsDepsType): MediaControlsType {
  const session = navigator.mediaSession as MediaSession | undefined;
  if (session === undefined || typeof MediaMetadata === 'undefined') {
    return NO_OP_CONTROLS;
  }

  setHandler(session, 'play', (): void => {
    deps.onPlay();
  });
  setHandler(session, 'pause', (): void => {
    deps.onPause();
  });

  const setTitle = (title: string): void => {
    session.metadata = new MediaMetadata({ title, artist: 'Airsong', artwork: ARTWORK });
  };

  const setPlaying = (playing: boolean): void => {
    session.playbackState = playing ? 'playing' : 'paused';
    try {
      // Duration Infinity keeps the looping keep-alive from showing as a seekable progress bar.
      session.setPositionState({ duration: Number.POSITIVE_INFINITY, playbackRate: 1, position: 0 });
    } catch {
      // Some browsers reject an infinite duration; the notification still works without it.
    }
  };

  const dispose = (): void => {
    setHandler(session, 'play', null);
    setHandler(session, 'pause', null);
    session.metadata = null;
    session.playbackState = 'none';
  };

  return { setTitle, setPlaying, dispose };
}
