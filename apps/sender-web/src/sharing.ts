import { NAME_MAX_LENGTH, PlatformEnum } from '@airsong/protocol';
import {
  type CreatePeerConnectionType,
  SenderSession,
  TransportStateEnum,
  type ViewerType,
  type WarningListenerType,
  WebSignalingTransport,
} from '@airsong/sender-core';

import { captureDisplayAudio, createTestToneTrack } from './capture.js';
import { SenderWebErrorEnum, toSenderError } from './errors.js';
import { createEventStream } from './event_stream.js';
import { getIceServers } from './net.js';

export enum SharePhaseEnum {
  IDLE = 'IDLE',
  STARTING = 'STARTING',
  SHARING = 'SHARING',
  ERROR = 'ERROR',
}

export type ShareStateType = {
  phase: SharePhaseEnum;
  code: string | null;
  transportState: TransportStateEnum | null;
  viewers: ViewerType[];
  errorKind: SenderWebErrorEnum | null;
  discoverable: boolean;
  useTestTone: boolean;
};

export type ShareListenerType = (state: ShareStateType) => void;

export type SharingControllerType = {
  getState: () => ShareStateType;
  subscribe: (listener: ShareListenerType) => () => void;
  setDiscoverable: (value: boolean) => void;
  setUseTestTone: (value: boolean) => void;
  start: (name: string) => Promise<void>;
  stop: () => Promise<void>;
};

/** The resources that make up one live sharing session, torn down together. */
type ActiveSessionType = {
  session: SenderSession;
  transport: WebSignalingTransport;
  audioTrack: MediaStreamTrack;
  disposeTestTone: (() => void) | null;
  stopViewers: () => void;
  stopState: () => void;
  /** The last visibility value the server confirmed, used to revert a failed change. */
  confirmed: boolean;
  /** True while a visibility PATCH is in flight; only one runs at a time, per session. */
  patchInFlight: boolean;
  /** The value of the in-flight PATCH, so a settle can tell if a newer choice needs sending. */
  lastSent: boolean;
};

/** The resources a `start()` attempt builds up, each released once by its teardown. */
type StartingPartsType = {
  audioTrack: MediaStreamTrack | null;
  disposeTestTone: (() => void) | null;
  session: SenderSession | null;
  transport: WebSignalingTransport | null;
  stopViewers: (() => void) | null;
  stopState: (() => void) | null;
};

function resolveName(name: string): string {
  // Cut by code point (not UTF-16 unit) so an emoji or other astral character is never split,
  // matching nameSchema's `[...name].length` count. Trim again in case the cut left a trailing space.
  const trimmed = [...name.trim()].slice(0, NAME_MAX_LENGTH).join('').trim();
  return trimmed.length > 0 ? trimmed : 'Airsong sender';
}

/**
 * Owns a sharing session: captures audio, builds a {@link SenderSession} + {@link WebSignalingTransport},
 * and exposes an observable state (phase, code, viewers, transport state) for the UI.
 */
export function createSharingController(): SharingControllerType {
  let state: ShareStateType = {
    phase: SharePhaseEnum.IDLE,
    code: null,
    transportState: null,
    viewers: [],
    errorKind: null,
    discoverable: true,
    useTestTone: false,
  };
  const listeners = new Set<ShareListenerType>();

  const onWarning: WarningListenerType = (message, cause) => {
    console.warn('[airsong-sender]', message, cause);
  };

  // Isolate each listener so one that throws can't leave start()/stop() half-finished.
  const deliver = (listener: ShareListenerType): void => {
    try {
      listener(state);
    } catch (cause) {
      onWarning('A share-state listener threw an error', cause);
    }
  };
  const notify = (): void => {
    for (const listener of listeners) {
      deliver(listener);
    }
  };
  const patch = (partial: Partial<ShareStateType>): void => {
    state = { ...state, ...partial };
    notify();
  };

  const createPeerConnection: CreatePeerConnectionType = (config) =>
    new RTCPeerConnection({ iceServers: config.iceServers });

  // The one live session, or null. A `start()` or `stop()` bumps `generation` so a slower, superseded
  // attempt can tell it is no longer the current one and tear down only its own resources.
  let active: ActiveSessionType | null = null;
  // The in-progress `start()` attempt's teardown, so `stop()` can end it before it commits.
  let releaseStarting: (() => void) | null = null;
  let generation = 0;

  /** Releases a committed session's local media and viewer connections (no server DELETE). Synchronous. */
  const releaseLocal = (current: ActiveSessionType): void => {
    current.stopViewers();
    current.stopState();
    current.session.close();
    current.audioTrack.stop();
    current.disposeTestTone?.();
  };

  /** The transport reached CLOSED on its own (the server no longer has the session). */
  const handleSessionEnded = (): void => {
    const current = active;
    if (current === null) {
      return;
    }
    active = null;
    releaseLocal(current);
    // One final update: the transport is already closed, so there is no DELETE to send. Publishing
    // ERROR together with CLOSED here means a SHARING + CLOSED state is never shown, and viewers clear.
    patch({
      phase: SharePhaseEnum.ERROR,
      errorKind: SenderWebErrorEnum.SESSION_ENDED,
      transportState: TransportStateEnum.CLOSED,
      code: null,
      viewers: [],
    });
  };

  /**
   * Sends one visibility PATCH for `session`. Only one runs at a time; when it settles, if the user's
   * latest choice differs from what was sent, a follow-up PATCH is sent. A result is ignored once the
   * session is no longer the active one (stopped, or ended by the server).
   */
  const sendVisibilityPatch = async (session: ActiveSessionType, value: boolean): Promise<void> => {
    session.patchInFlight = true;
    session.lastSent = value;
    let ok = true;
    try {
      await session.transport.updateDiscoverable(value);
    } catch {
      ok = false;
    }
    if (active !== session) {
      return;
    }
    session.patchInFlight = false;
    if (ok) {
      session.confirmed = value;
    }
    const latest = state.discoverable;
    if (latest !== value) {
      // A newer choice arrived while this PATCH was in flight. Start the follow-up BEFORE notifying,
      // so patchInFlight is already true again and a subscriber can't start a second PATCH in parallel.
      void sendVisibilityPatch(session, latest);
      if (ok) {
        patch({ errorKind: null });
      }
      return;
    }
    if (ok) {
      patch({ errorKind: null });
    } else {
      patch({ discoverable: session.confirmed, errorKind: SenderWebErrorEnum.VISIBILITY_UPDATE_FAILED });
    }
  };

  const start = async (name: string): Promise<void> => {
    if (state.phase === SharePhaseEnum.STARTING || state.phase === SharePhaseEnum.SHARING) {
      return;
    }
    const myGen = (generation += 1);
    const isCurrent = (): boolean => myGen === generation;
    patch({ phase: SharePhaseEnum.STARTING, errorKind: null, viewers: [], code: null });

    const parts: StartingPartsType = {
      audioTrack: null,
      disposeTestTone: null,
      session: null,
      transport: null,
      stopViewers: null,
      stopState: null,
    };
    let committed = false;
    // Releases whatever this attempt has created so far, each resource exactly once (nulled after), so a
    // resource captured after an earlier teardown is still released by the attempt when it resumes.
    const teardown = (): void => {
      if (committed) {
        return;
      }
      parts.stopViewers?.();
      parts.stopViewers = null;
      parts.stopState?.();
      parts.stopState = null;
      parts.session?.close();
      parts.session = null;
      parts.audioTrack?.stop();
      parts.audioTrack = null;
      parts.disposeTestTone?.();
      parts.disposeTestTone = null;
      const transport = parts.transport;
      parts.transport = null;
      if (transport !== null) {
        // Deletes a session already created, and makes a create still in flight delete itself with no stream.
        void transport.stop().catch((): void => undefined);
      }
      if (releaseStarting === teardown) {
        releaseStarting = null;
      }
    };
    releaseStarting = teardown;

    try {
      if (state.useTestTone && __AIRSONG_TEST_TONE__) {
        const tone = createTestToneTrack();
        parts.audioTrack = tone.track;
        parts.disposeTestTone = tone.dispose;
      } else {
        parts.audioTrack = await captureDisplayAudio();
      }
      if (!isCurrent()) {
        teardown();
        return;
      }

      const sessionTrack = parts.audioTrack;
      // If the user stops sharing from the browser's own control bar, end the session too.
      sessionTrack.addEventListener('ended', (): void => {
        if (myGen === generation) {
          void stop();
        }
      });

      const session = new SenderSession({ createPeerConnection, getIceServers, onWarning });
      parts.session = session;
      parts.stopViewers = session.onViewerChange((viewers): void => {
        if (isCurrent()) {
          patch({ viewers });
        }
      });
      await session.setTrack(sessionTrack);
      if (!isCurrent()) {
        teardown();
        return;
      }

      const transport = new WebSignalingTransport({
        baseUrl: '',
        eventStream: createEventStream,
        session,
        onWarning,
      });
      parts.transport = transport;
      parts.stopState = transport.onStateChange((transportState): void => {
        if (!isCurrent()) {
          return;
        }
        if (transportState === TransportStateEnum.CLOSED && state.phase === SharePhaseEnum.SHARING) {
          // The server dropped the session; go straight to the final state without a SHARING + CLOSED step.
          handleSessionEnded();
          return;
        }
        patch({ transportState });
      });

      const discoverable = state.discoverable;
      const created = await transport.start({
        name: resolveName(name),
        platform: PlatformEnum.WEB,
        discoverable,
      });
      if (!isCurrent()) {
        teardown();
        return;
      }

      committed = true;
      if (releaseStarting === teardown) {
        releaseStarting = null;
      }
      active = {
        session,
        transport,
        audioTrack: sessionTrack,
        disposeTestTone: parts.disposeTestTone,
        stopViewers: parts.stopViewers,
        stopState: parts.stopState,
        confirmed: discoverable,
        patchInFlight: false,
        lastSent: discoverable,
      };
      patch({ phase: SharePhaseEnum.SHARING, code: created.code });

      // A visibility toggle made while the POST was in flight was only stored; sync it now.
      if (state.discoverable !== discoverable) {
        void sendVisibilityPatch(active, state.discoverable);
      }
    } catch (error) {
      teardown();
      if (isCurrent()) {
        patch({ phase: SharePhaseEnum.ERROR, errorKind: toSenderError(error).kind });
      }
    }
  };

  const stop = async (): Promise<void> => {
    const current = active;
    const starting = releaseStarting;
    active = null;
    releaseStarting = null;
    // Supersede any in-flight start(), and tell the committed session's state listener CLOSED is expected.
    generation += 1;
    if (current !== null) {
      // Release local resources and publish IDLE at once, so a slow DELETE can't delay the UI or, once it
      // resolves, overwrite a session the user started meanwhile. Nothing is published after the await.
      releaseLocal(current);
      patch({ phase: SharePhaseEnum.IDLE, code: null, transportState: null, viewers: [], errorKind: null });
      try {
        await current.transport.stop();
      } catch {
        // Best-effort: the server expires the session on its own if the delete fails.
      }
      return;
    }
    if (starting !== null) {
      // Stopped mid-start: release the captured media at once; the transport deletes a late create itself.
      starting();
    }
    patch({ phase: SharePhaseEnum.IDLE, code: null, transportState: null, viewers: [], errorKind: null });
  };

  return {
    getState: (): ShareStateType => state,
    subscribe: (listener: ShareListenerType): (() => void) => {
      listeners.add(listener);
      deliver(listener);
      return (): void => {
        listeners.delete(listener);
      };
    },
    // While sharing, this records the choice at once and syncs it to the server (one PATCH at a time);
    // otherwise it just stores the value (the checkbox already reflects it) for the next `start()`.
    setDiscoverable: (value: boolean): void => {
      const current = active;
      if (state.phase !== SharePhaseEnum.SHARING || current === null) {
        state = { ...state, discoverable: value };
        return;
      }
      patch({ discoverable: value });
      if (!current.patchInFlight) {
        void sendVisibilityPatch(current, value);
      }
    },
    setUseTestTone: (value: boolean): void => {
      state = { ...state, useTestTone: value };
    },
    start,
    stop,
  };
}
