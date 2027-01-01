import { SessionModeEnum } from '@airsong/protocol';

import { getIceServers, getSessionSummary } from '../api.js';
import { type ReceiverError, ReceiverErrorEnum, toReceiverError, userMessageFor } from '../errors.js';
import { createStore, type StoreType } from '../store.js';
import { button, create, mount } from '../ui/dom.js';
import { connectWhep, type WhepHandleType } from '../whep.js';

import { createAudio } from './audio.js';
import { createKeepAlive } from './keep_alive.js';
import { createMediaControls } from './media_session.js';
import { createStatsPoller, readInboundAudio, type PlaybackStatsType } from './stats.js';
import { createWakeLock, type WakeLockControllerType } from './wake_lock.js';

export enum PlayerPhaseEnum {
  CONNECTING = 'CONNECTING',
  PLAYING = 'PLAYING',
  AUTOPLAY_BLOCKED = 'AUTOPLAY_BLOCKED',
  RECONNECTING = 'RECONNECTING',
  PAUSED = 'PAUSED',
  ERROR = 'ERROR',
}

export type PlayerStateType = {
  phase: PlayerPhaseEnum;
  code: string;
  sessionName: string | null;
  errorKind: ReceiverErrorEnum | null;
  stats: PlaybackStatsType | null;
  volumeSupported: boolean;
};

export type PlayerDepsType = {
  mode: SessionModeEnum;
  code: string;
  name: string;
  onLeave: () => void;
};

export type PlayerControllerType = {
  readonly element: HTMLElement;
  readonly state: StoreType<PlayerStateType>;
  retry: () => void;
  leave: () => void;
  dispose: () => void;
};

const BACKOFF_MS = [1000, 2000, 4000, 8000, 15000];
const DISCONNECT_GRACE_MS = 5000;
const RESUME_CHECK_MS = 2000;
/** Fifth SESSION_FULL/RATE_LIMITED in a row during reconnection surfaces the error page. */
const MAX_LIMIT_FAILURES = 5;
/**
 * Failures a connection attempt retries with backoff. SERVER_ERROR is a transient server fault such
 * as a 5xx during signalling: a dead end there would strand a listener whose sender just hiccuped,
 * so it is retried. UNKNOWN is deliberately not here — it also covers programming errors and
 * rejected requests, which would otherwise loop forever behind "Reconnecting…". SESSION_FULL and
 * RATE_LIMITED are retried too, but only during a reconnect and through their own counter, so they
 * are handled separately below.
 */
const RETRIABLE = new Set<ReceiverErrorEnum>([
  ReceiverErrorEnum.SERVER_UNREACHABLE,
  ReceiverErrorEnum.TIMEOUT,
  ReceiverErrorEnum.WEBRTC_FAILED,
  ReceiverErrorEnum.SERVER_ERROR,
]);

/** connectionState values that mean the peer connection can carry media right now. */
function isConnected(pc: RTCPeerConnection): boolean {
  return pc.connectionState === 'connected';
}

/**
 * connectionState values that mean a connection is beyond saving and must be replaced. 'new' and
 * 'connecting' are deliberately absent: a still-connecting peer is kept, not torn down.
 */
function isUnusable(pc: RTCPeerConnection): boolean {
  const connectionState = pc.connectionState;
  return connectionState === 'disconnected' || connectionState === 'failed' || connectionState === 'closed';
}

export function createPlayer(deps: PlayerDepsType): PlayerControllerType {
  const element = create('section', { className: 'player' });
  const audio = createAudio();
  const keepAlive = createKeepAlive();
  const wakeLock: WakeLockControllerType = createWakeLock();

  const state = createStore<PlayerStateType>({
    phase: PlayerPhaseEnum.CONNECTING,
    code: deps.code,
    sessionName: null,
    errorKind: null,
    stats: null,
    volumeSupported: audio.volumeSupported,
  });

  let handle: WhepHandleType | null = null;
  let stopStats: (() => void) | null = null;
  let connectAbort: AbortController | null = null;
  let disconnectTimer: number | null = null;
  let reconnectTimer: number | null = null;
  // Backoff index for the retry waits (reset to 0 on connect and on coming back).
  let attempt = 0;
  // Consecutive SESSION_FULL/RATE_LIMITED failures during reconnection, shared by both and kept
  // separate from `attempt` so that coming back to the page does not reset it, but a resume does.
  let limitFailures = 0;
  // True once the peer has reached 'connected' at least once, so the first connection and a later
  // reconnection can be told apart (SESSION_FULL/RATE_LIMITED error at once only on the first).
  let connectedBefore = false;
  // Which side paused: a user pause stays until the user plays again; a system pause is undone by
  // coming back to the page.
  let pausedByUser = false;
  // True only while a resume from PAUSED is still starting its stream play(). A pause in that
  // window must win even though the phase is still PAUSED, so it is treated like PLAYING here.
  let resuming = false;
  let disposed = false;
  // Bumped whenever a pending stream play() must stop deciding PLAYING vs AUTOPLAY_BLOCKED — on a
  // pause (so an aborted play is not mistaken for a block) and on teardown.
  let playToken = 0;
  // Bumped to invalidate any in-flight post-resume byte check.
  let resumeCheckToken = 0;
  let resumeCheckTimer: number | null = null;
  // Coalesces a burst of visibilitychange/online into one "coming back".
  let comeBackScheduled = false;

  const patch = (partial: Partial<PlayerStateType>): void => {
    state.set({ ...state.get(), ...partial });
  };

  const phaseIs = (...phases: PlayerPhaseEnum[]): boolean => phases.includes(state.get().phase);

  // True when a connect attempt must stop: the player is gone, or the user paused while it ran.
  // Read through a call so each check (including after an await) sees the live `disposed` flag.
  const isStopped = (): boolean => disposed || phaseIs(PlayerPhaseEnum.PAUSED);

  // Genuinely paused — not mid-resume. A failure while a resume is still starting reconnects (the
  // user wants to listen); only a true pause closes a dying connection and leaves it unreplaced.
  const isPausedIdle = (): boolean => phaseIs(PlayerPhaseEnum.PAUSED) && !resuming;

  const clearReconnectTimer = (): void => {
    if (reconnectTimer !== null) {
      window.clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
  };

  const clearDisconnectTimer = (): void => {
    if (disconnectTimer !== null) {
      window.clearTimeout(disconnectTimer);
      disconnectTimer = null;
    }
  };

  const clearResumeCheck = (): void => {
    resumeCheckToken += 1;
    if (resumeCheckTimer !== null) {
      window.clearTimeout(resumeCheckTimer);
      resumeCheckTimer = null;
    }
  };

  // Starts (once) the 5 s grace for a 'disconnected' connection. The timer belongs to that one
  // connection and survives a pause. When it fires it acts only if that peer is still the current
  // one and still 'disconnected': it is closed and not replaced while genuinely paused, and
  // reconnected in every other phase (CONNECTING, AUTOPLAY_BLOCKED, PLAYING, RECONNECTING, or a
  // resume still starting — the user wants to listen).
  const startDisconnectGrace = (connection: WhepHandleType): void => {
    if (disconnectTimer !== null) {
      return;
    }
    disconnectTimer = window.setTimeout((): void => {
      disconnectTimer = null;
      if (disposed || handle !== connection || connection.pc.connectionState !== 'disconnected') {
        return;
      }
      if (isPausedIdle()) {
        teardownConnection();
      } else if (resuming) {
        reconnectImmediately();
      } else {
        reconnect();
      }
    }, DISCONNECT_GRACE_MS);
  };

  const updateMediaTitle = (): void => {
    mediaControls.setTitle(state.get().sessionName ?? 'Airsong');
  };

  // --- connection lifecycle ---------------------------------------------------------------------

  // Closes the current peer connection at once and fires its DELETE without waiting. A pending
  // stream play() from the old connection is also made to stop deciding the phase. Every teardown
  // clears the disconnect grace (it belonged to the connection being closed) and ends any resume
  // in progress, so a stale `resuming` can never leak into a later phase.
  const teardownConnection = (): void => {
    playToken += 1;
    resuming = false;
    clearDisconnectTimer();
    // The byte check reads a connection's stats; this one is being closed, so end any check first.
    clearResumeCheck();
    if (stopStats !== null) {
      stopStats();
      stopStats = null;
    }
    if (connectAbort !== null) {
      connectAbort.abort();
      connectAbort = null;
    }
    const current = handle;
    handle = null;
    if (current !== null) {
      current.close();
    }
  };

  const scheduleReconnect = (): void => {
    if (isStopped()) {
      return;
    }
    const delay = BACKOFF_MS[Math.min(attempt, BACKOFF_MS.length - 1)] ?? 15000;
    attempt += 1;
    patch({ phase: PlayerPhaseEnum.RECONNECTING });
    clearReconnectTimer();
    reconnectTimer = window.setTimeout((): void => {
      reconnectTimer = null;
      void start(PlayerPhaseEnum.RECONNECTING);
    }, delay);
  };

  // Tears down the current connection and reconnects with no wait, counter at 0.
  const reconnectImmediately = (): void => {
    if (disposed) {
      return;
    }
    clearReconnectTimer();
    clearDisconnectTimer();
    teardownConnection();
    attempt = 0;
    // Every immediate reconnect means the user wants playback, so the notification shows playing —
    // including a reconnect from a resume that failed before the stream ever started.
    mediaControls.setPlaying(true);
    // Leave PAUSED here (a resume reconnect starts in it) so start()'s PAUSED guard does not bail.
    patch({ phase: PlayerPhaseEnum.RECONNECTING });
    void start(PlayerPhaseEnum.RECONNECTING);
  };

  const enterError = (kind: ReceiverErrorEnum): void => {
    clearReconnectTimer();
    clearDisconnectTimer();
    teardownConnection();
    audio.pause();
    keepAlive.pause();
    mediaControls.setPlaying(false);
    void wakeLock.release();
    patch({ phase: PlayerPhaseEnum.ERROR, errorKind: kind });
  };

  // Decides what a failed connection attempt leads to: retry with backoff, the shared
  // SESSION_FULL/RATE_LIMITED counter, or the error page.
  const handleConnectFailure = (received: ReceiverError): void => {
    const kind = received.kind;
    if (kind === ReceiverErrorEnum.SESSION_FULL || kind === ReceiverErrorEnum.RATE_LIMITED) {
      if (!connectedBefore) {
        enterError(kind);
        return;
      }
      limitFailures += 1;
      if (limitFailures >= MAX_LIMIT_FAILURES) {
        enterError(kind);
        return;
      }
      scheduleReconnect();
      return;
    }
    if (RETRIABLE.has(kind)) {
      // Any other retriable result starts the shared SESSION_FULL/RATE_LIMITED count again.
      limitFailures = 0;
      scheduleReconnect();
      return;
    }
    enterError(kind);
  };

  // A connection-state change only counts while its attempt is still the current one: a superseded
  // or torn-down attempt (its controller is no longer connectAbort) is ignored, so a stale peer
  // can't drive a reconnect or close the live connection.
  const handleConnectionState = (abort: AbortController, connState: RTCPeerConnectionState): void => {
    if (disposed || abort !== connectAbort) {
      return;
    }
    if (connState === 'disconnected') {
      // A brief 'disconnected' often recovers on its own; the 5 s grace, tied to this peer, decides
      // by phase whether it is reconnected or (when genuinely paused) closed and left unreplaced.
      // Before the first 'connected' there is no handle yet; such a case is left to 'failed'.
      if (handle !== null) {
        startDisconnectGrace(handle);
      }
      return;
    }
    // Any other state means this peer is no longer 'disconnected', so a grace counting down for it
    // ends; a fresh 'disconnected' later starts a full 5 s again.
    clearDisconnectTimer();
    if (connState === 'connected') {
      connectedBefore = true;
      attempt = 0;
      limitFailures = 0;
      return;
    }
    if (connState !== 'failed') {
      // 'new' and 'connecting' keep connecting; 'closed' only ever comes from our own teardown, so
      // reacting to it would fight a close we already chose.
      return;
    }
    if (isPausedIdle()) {
      // Genuinely paused: close the dead peer and do not replace it; the phase stays PAUSED.
      teardownConnection();
    } else if (resuming) {
      // A failure while a resume is still starting reconnects at once — the user wants to listen.
      reconnectImmediately();
    } else {
      reconnect();
    }
  };

  const reconnect = (): void => {
    // A connection lost at the WebRTC level is "any other result" for the shared SESSION_FULL/
    // RATE_LIMITED count, so it starts that count again (a connection that reached 'connected'
    // already reset it; this also covers one that failed before ever connecting).
    limitFailures = 0;
    teardownConnection();
    scheduleReconnect();
  };

  const start = async (phaseWhileConnecting: PlayerPhaseEnum): Promise<void> => {
    if (isStopped()) {
      return;
    }
    clearReconnectTimer();
    patch({ phase: phaseWhileConnecting, errorKind: null });
    const abort = new AbortController();
    connectAbort = abort;
    const signal = abort.signal;
    // Read through a call so each check after an await sees the live `aborted` flag (a plain
    // `signal.aborted` would be narrowed to false by the earlier guard and never re-checked).
    const cancelled = (): boolean => signal.aborted;
    try {
      const summaryPromise =
        deps.mode === SessionModeEnum.WEB
          ? getSessionSummary(deps.code, signal).catch((): null => null)
          : Promise.resolve(null);
      const ice = await getIceServers(signal);
      const summary = await summaryPromise;
      // Tie every later effect to this attempt's signal, not the phase: once the attempt is
      // cancelled (a pause, a teardown, a newer attempt) nothing it does afterwards takes hold.
      if (cancelled()) {
        return;
      }
      if (summary !== null) {
        patch({ sessionName: summary.name });
        updateMediaTitle();
      }
      const newHandle = await connectWhep(
        {
          mode: deps.mode,
          code: deps.code,
          name: deps.name,
          iceServers: ice.iceServers,
          onTrack: (stream: MediaStream): void => {
            // A track from a cancelled attempt, or one arriving while paused, plays nothing.
            if (cancelled()) {
              return;
            }
            audio.attach(stream);
            playStreamAndKeepAlive();
          },
          onConnectionStateChange: (connState: RTCPeerConnectionState): void => {
            handleConnectionState(abort, connState);
          },
        },
        signal,
      );
      if (cancelled()) {
        // Cancelled while the offer/answer was in flight: close the orphan so it can't leak.
        newHandle.close();
        return;
      }
      handle = newHandle;
    } catch (error) {
      if (cancelled()) {
        return;
      }
      handleConnectFailure(toReceiverError(error));
    }
  };

  const retry = (): void => {
    attempt = 0;
    limitFailures = 0;
    teardownConnection();
    void start(PlayerPhaseEnum.CONNECTING);
  };

  // --- playback ---------------------------------------------------------------------------------

  const enterPlaying = (): void => {
    resuming = false;
    patch({ phase: PlayerPhaseEnum.PLAYING, errorKind: null });
    void wakeLock.acquire();
    mediaControls.setPlaying(true);
    if (handle !== null && stopStats === null) {
      stopStats = createStatsPoller(handle.pc, (stats: PlaybackStatsType): void => {
        patch({ stats });
      });
    }
  };

  // Starts both the stream and the keep-alive together (no await between, so a single tap unlocks
  // both), then lets only the stream decide PLAYING vs AUTOPLAY_BLOCKED.
  const playStreamAndKeepAlive = (): void => {
    const token = (playToken += 1);
    const streamPlay = audio.play();
    void keepAlive.play();
    void streamPlay.then(
      (): void => {
        if (token !== playToken || disposed) {
          return;
        }
        enterPlaying();
      },
      (): void => {
        // A rejection from our own pause (AbortError) bumps playToken, so only a genuine autoplay
        // block reaches here with the token still current; the stream stays silent.
        if (token !== playToken || disposed) {
          return;
        }
        resuming = false;
        // The stream is refused, so there is nothing to rescue: a post-resume byte check started
        // alongside this play is cancelled. (A merely pending play leaves the check running.)
        clearResumeCheck();
        keepAlive.pause();
        mediaControls.setPlaying(false);
        patch({ phase: PlayerPhaseEnum.AUTOPLAY_BLOCKED });
      },
    );
  };

  // After any resume, the connection may have died unnoticed: play on, then if no further bytes
  // arrive within RESUME_CHECK_MS the "connected" state is stale, so reconnect at once.
  const runResumeByteCheck = (): void => {
    const current = handle;
    if (current === null) {
      return;
    }
    // Replace any check already running: there is only ever one, so two "coming back" events in
    // separate tasks don't stack. clearResumeCheck also bumps the token the in-flight reads carry.
    clearResumeCheck();
    const token = (resumeCheckToken += 1);
    // If reading the stats ever fails, the check just ends: no unhandled rejection and no reconnect.
    const endSilently = (): void => undefined;
    void readInboundAudio(current.pc)
      .then((before): void => {
        if (token !== resumeCheckToken || disposed || handle !== current) {
          return;
        }
        const baseline = before?.bytesReceived ?? 0;
        resumeCheckTimer = window.setTimeout((): void => {
          resumeCheckTimer = null;
          void readInboundAudio(current.pc)
            .then((after): void => {
              if (token !== resumeCheckToken || disposed || handle !== current) {
                return;
              }
              // Only a peer that still claims to be 'connected' but sent nothing is dead; a peer
              // that is merely still connecting is left alone to finish.
              if (isConnected(current.pc) && (after?.bytesReceived ?? 0) <= baseline) {
                reconnectImmediately();
              }
            })
            .catch(endSilently);
        }, RESUME_CHECK_MS);
      })
      .catch(endSilently);
  };

  // Media-control pause or a system interruption of the keep-alive. Works in PLAYING and
  // RECONNECTING, and while a resume is still starting, so a pause mid-resume still wins.
  const pausePlayback = (byUser: boolean): void => {
    if (!phaseIs(PlayerPhaseEnum.PLAYING, PlayerPhaseEnum.RECONNECTING) && !resuming) {
      return;
    }
    playToken += 1;
    resuming = false;
    clearReconnectTimer();
    clearResumeCheck();
    // Cancel a running attempt; an already-open connection is left open. A 'disconnected' grace
    // already counting down is left running on purpose: it closes this connection after the 5 s.
    if (connectAbort !== null) {
      connectAbort.abort();
    }
    audio.pause();
    keepAlive.pause();
    mediaControls.setPlaying(false);
    void wakeLock.release();
    pausedByUser = byUser;
    patch({ phase: PlayerPhaseEnum.PAUSED });
  };

  // Media-control play, 'Tap to play', or a system resume of the keep-alive.
  const resumeFromPaused = (): void => {
    if (!phaseIs(PlayerPhaseEnum.PAUSED)) {
      return;
    }
    pausedByUser = false;
    limitFailures = 0;
    clearDisconnectTimer();
    const current = handle;
    if (current !== null && !isUnusable(current.pc)) {
      // Connected, or still connecting — keep it. The resume is "starting" until the stream's
      // play() settles; a pause in that window wins.
      resuming = true;
      playStreamAndKeepAlive();
      runResumeByteCheck();
    } else {
      // No connection, or one past saving: reconnect at once; the keep-alive plays from now and the
      // new track is played when it arrives. reconnectImmediately() sets the notification to playing.
      void keepAlive.play();
      reconnectImmediately();
    }
  };

  // --- coming back to the page ------------------------------------------------------------------

  const comeBack = (): void => {
    if (disposed) {
      return;
    }
    if (phaseIs(PlayerPhaseEnum.RECONNECTING)) {
      // End a pending wait and start at once with the counter reset; leave a running attempt alone.
      if (reconnectTimer !== null) {
        clearReconnectTimer();
        attempt = 0;
        void start(PlayerPhaseEnum.RECONNECTING);
      }
      return;
    }
    if (phaseIs(PlayerPhaseEnum.PLAYING) && handle !== null) {
      if (isUnusable(handle.pc)) {
        reconnectImmediately();
      } else {
        // Connected or still connecting: keep it and play whatever is paused. The stream goes
        // through the normal play path, so a refused resume lands in AUTOPLAY_BLOCKED, not silence.
        if (audio.element.paused) {
          playStreamAndKeepAlive();
        } else if (keepAlive.element.paused) {
          void keepAlive.play();
        }
        runResumeByteCheck();
      }
      return;
    }
    if (phaseIs(PlayerPhaseEnum.PAUSED) && !pausedByUser) {
      resumeFromPaused();
    }
  };

  const scheduleComeBack = (): void => {
    if (comeBackScheduled) {
      return;
    }
    comeBackScheduled = true;
    queueMicrotask((): void => {
      comeBackScheduled = false;
      comeBack();
    });
  };

  const onVisibilityChange = (): void => {
    if (document.visibilityState === 'visible') {
      scheduleComeBack();
    }
  };
  const onOnline = (): void => {
    scheduleComeBack();
  };
  document.addEventListener('visibilitychange', onVisibilityChange);
  window.addEventListener('online', onOnline);

  keepAlive.onInterrupted((): void => {
    pausePlayback(false);
  });
  keepAlive.onResumed((): void => {
    // A system resume brings playback back — unless the user has paused. The keep-alive's own 'pause'
    // event can arrive after the user has already paused through the media controls and mark a late
    // interruption; without this guard a later system play would start the stream despite the pause.
    if (!pausedByUser) {
      resumeFromPaused();
    }
  });
  // While the user wants silence, the system can still start the keep-alive; catch that through the
  // element's own 'play' and pause it again. onResumed handles a resume after a system
  // interruption, so this only fires for a system play during a pause by the user.
  const onKeepAliveElementPlay = (): void => {
    if (phaseIs(PlayerPhaseEnum.PAUSED) && pausedByUser && !resuming) {
      keepAlive.pause();
    }
  };
  keepAlive.element.addEventListener('play', onKeepAliveElementPlay);

  const mediaControls = createMediaControls({
    onPlay: (): void => {
      resumeFromPaused();
    },
    onPause: (): void => {
      pausePlayback(true);
    },
  });

  // --- teardown ---------------------------------------------------------------------------------

  const dispose = (): void => {
    disposed = true;
    clearReconnectTimer();
    clearDisconnectTimer();
    document.removeEventListener('visibilitychange', onVisibilityChange);
    window.removeEventListener('online', onOnline);
    keepAlive.element.removeEventListener('play', onKeepAliveElementPlay);
    teardownConnection();
    mediaControls.dispose();
    keepAlive.dispose();
    // dispose() (not release()) so the wake lock's own visibilitychange listener is removed too.
    wakeLock.dispose();
    audio.destroy();
  };

  const leave = (): void => {
    dispose();
    deps.onLeave();
  };

  // --- view (built once; render() updates it in place so the volume slider keeps its value and
  // focus across the 1 Hz stats updates — the slider and stats rows are never re-created) --------
  const titleEl = create('h1', { className: 'player__title', text: 'Session' });
  const codeEl = create('p', { className: 'player__code', text: `Code ${deps.code}` });
  const statusEl = create('p', { className: 'player__status', attrs: { role: 'status' } });
  const tapButton = button('Tap to play', 'btn btn--primary', (): void => {
    if (phaseIs(PlayerPhaseEnum.PAUSED)) {
      resumeFromPaused();
    } else {
      playStreamAndKeepAlive();
    }
  });
  const retryButton = button('Try again', 'btn btn--primary', retry);

  const statsEl = create('dl', { className: 'stats' });
  const bitrateDd = create('dd');
  const lostDd = create('dd');
  const jitterDd = create('dd');
  const latencyDd = create('dd');
  statsEl.append(
    create('dt', { text: 'Bitrate' }),
    bitrateDd,
    create('dt', { text: 'Lost' }),
    lostDd,
    create('dt', { text: 'Jitter' }),
    jitterDd,
    create('dt', { text: 'Latency' }),
    latencyDd,
  );

  const leaveButton = button('Leave', 'btn btn--ghost', leave);

  const children: Node[] = [titleEl, codeEl, statusEl, tapButton, retryButton, statsEl];
  if (audio.volumeSupported) {
    const slider = create('input', {
      className: 'volume',
      attrs: { 'type': 'range', 'min': '0', 'max': '100', 'value': '100', 'aria-label': 'Volume' },
    });
    slider.addEventListener('input', (): void => {
      audio.setVolume(Number(slider.value) / 100);
    });
    children.push(slider);
  }
  children.push(leaveButton);
  mount(element, ...children);

  const STATUS_TEXT: Record<PlayerPhaseEnum, string> = {
    [PlayerPhaseEnum.CONNECTING]: 'Connecting…',
    [PlayerPhaseEnum.PLAYING]: 'Playing',
    [PlayerPhaseEnum.AUTOPLAY_BLOCKED]: userMessageFor(ReceiverErrorEnum.AUTOPLAY_BLOCKED),
    [PlayerPhaseEnum.RECONNECTING]: 'Reconnecting…',
    [PlayerPhaseEnum.PAUSED]: 'Paused',
    [PlayerPhaseEnum.ERROR]: 'Error',
  };

  const render = (current: PlayerStateType): void => {
    titleEl.textContent = current.sessionName ?? 'Session';
    statusEl.className = `player__status player__status--${current.phase.toLowerCase()}`;
    // role="status" announces on change, so only write when the text actually differs — otherwise
    // the 1 Hz stats refresh would re-announce "Playing" every second.
    const statusText =
      current.phase === PlayerPhaseEnum.ERROR && current.errorKind !== null
        ? userMessageFor(current.errorKind)
        : STATUS_TEXT[current.phase];
    if (statusEl.textContent !== statusText) {
      statusEl.textContent = statusText;
    }
    tapButton.hidden = !(
      current.phase === PlayerPhaseEnum.AUTOPLAY_BLOCKED || current.phase === PlayerPhaseEnum.PAUSED
    );
    retryButton.hidden = current.phase !== PlayerPhaseEnum.ERROR;

    const showStats = current.phase === PlayerPhaseEnum.PLAYING && current.stats !== null;
    statsEl.hidden = !showStats;
    if (showStats && current.stats !== null) {
      bitrateDd.textContent = `${String(current.stats.bitrateKbps)} kbps`;
      lostDd.textContent = String(current.stats.packetsLost);
      jitterDd.textContent = `${String(current.stats.jitterMs)} ms`;
      latencyDd.textContent = `${String(current.stats.jitterBufferMs)} ms`;
    }
  };

  state.subscribe(render);
  updateMediaTitle();
  void start(PlayerPhaseEnum.CONNECTING);

  return { element, state, retry, leave, dispose };
}
