import type { IceServerType, SessionModeEnum } from '@airsong/protocol';
import { ICE_GATHERING_TIMEOUT_MS, OpusParamsConst, tuneOpusSdp, waitForIceGathering } from '@airsong/sender-core';

import { buildWhepUrl, deleteWhep, postWhep } from './api.js';
import { ReceiverError, ReceiverErrorEnum } from './errors.js';

export type ConnectParamsType = {
  mode: SessionModeEnum;
  code: string;
  /** Display name shown in the sender's viewer list; '' to stay anonymous. */
  name: string;
  iceServers: IceServerType[];
  onTrack: (stream: MediaStream) => void;
  onConnectionStateChange: (state: RTCPeerConnectionState) => void;
};

/** One live WHEP connection. `close()` ends the session on the sender and tears down the peer. */
export type WhepHandleType = {
  pc: RTCPeerConnection;
  location: string | null;
  /** Closes the peer at once and fires the WHEP DELETE without waiting for its answer. */
  close: () => void;
};

/**
 * Makes one WHEP connection attempt (reconnection/backoff is the player's job):
 * a recvonly audio offer, tuned for Opus stereo, with ICE gathered up front (no trickle),
 * POSTed in one piece; the answer is applied and the remote track surfaced via `onTrack`.
 *
 * Cancellation is observed after every await: once the WHEP resource exists, a cancel or a late
 * failure DELETEs it on the sender (best-effort) and closes the peer before rejecting.
 */
export async function connectWhep(params: ConnectParamsType, signal?: AbortSignal): Promise<WhepHandleType> {
  const pc = new RTCPeerConnection({ iceServers: params.iceServers });
  pc.addTransceiver('audio', { direction: 'recvonly' });

  pc.addEventListener('track', (event: RTCTrackEvent): void => {
    const stream = event.streams[0] ?? new MediaStream([event.track]);
    params.onTrack(stream);
  });
  pc.addEventListener('connectionstatechange', (): void => {
    params.onConnectionStateChange(pc.connectionState);
  });

  // Set once the WHEP resource has been created on the sender; any later failure or cancel DELETEs it.
  let location: string | null = null;
  const throwIfAborted = (): void => {
    if (signal?.aborted ?? false) {
      throw new ReceiverError(ReceiverErrorEnum.WEBRTC_FAILED, 'The connection was cancelled.');
    }
  };

  // Closes the peer immediately and fires the WHEP DELETE without waiting for its answer, so a
  // teardown never blocks a reconnect behind a slow sender. Best-effort: deleteWhep never throws.
  // Closing the peer and sending the DELETE each happen at most once, but independently: an attempt
  // cancelled before its 201 arrived closes the peer with no Location yet, and when that 201 lands
  // afterwards a later call still sends the DELETE for the resource it created.
  let peerClosed = false;
  let deleteSent = false;
  const closeNow = (): void => {
    if (!peerClosed) {
      peerClosed = true;
      try {
        pc.close();
      } catch {
        // Already closed.
      }
    }
    if (!deleteSent && location !== null) {
      deleteSent = true;
      void deleteWhep(location);
    }
  };

  // Cancelling the attempt closes the peer at once — even mid ICE-gathering or awaiting the answer,
  // not only when that step ends. The listener is dropped once the handle is handed back.
  const onAbort = (): void => {
    closeNow();
  };
  signal?.addEventListener('abort', onAbort);

  try {
    throwIfAborted();
    const offer = await pc.createOffer();
    throwIfAborted();

    // The browser configures its own Opus decoder from its local description, so the stereo
    // preference has to be in the offer we set locally — not only in the copy we POST. Munging a
    // local SDP is rejected by some browsers, so fall back to the untouched offer if it refuses.
    const tunedSdp = tuneOpusSdp(offer.sdp ?? '', OpusParamsConst.RECEIVER);
    try {
      await pc.setLocalDescription({ type: 'offer', sdp: tunedSdp });
    } catch {
      try {
        await pc.setLocalDescription(offer);
      } catch {
        throw new ReceiverError(ReceiverErrorEnum.WEBRTC_FAILED, 'The browser rejected the audio offer.');
      }
    }
    throwIfAborted();

    // Gather candidates before POSTing: the offer is sent whole, so wait (bounded) for them.
    await waitForIceGathering(pc, ICE_GATHERING_TIMEOUT_MS);
    throwIfAborted();

    // Re-tune the gathered local description (idempotent — a key already present is not duplicated),
    // so the POSTed offer carries stereo=1 once and the gathered ICE candidates.
    const localSdp = pc.localDescription?.sdp ?? offer.sdp ?? '';
    const offerSdp = tuneOpusSdp(localSdp, OpusParamsConst.RECEIVER);

    const url = buildWhepUrl(params.mode, params.code, params.name);
    const result = await postWhep(url, offerSdp, signal);
    location = result.location;
    throwIfAborted();
    await pc.setRemoteDescription({ type: 'answer', sdp: result.answerSdp });
    throwIfAborted();

    signal?.removeEventListener('abort', onAbort);
    return { pc, location, close: closeNow };
  } catch (error) {
    // A cancel or failure (including after the 201 that set `location`) closes the peer and
    // releases the WHEP resource on the sender, without waiting for the DELETE.
    signal?.removeEventListener('abort', onAbort);
    closeNow();
    throw error;
  }
}
