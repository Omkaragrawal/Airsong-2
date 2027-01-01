import {
  type IceServerType,
  PLAYBACK_REPORT_CHANNEL,
  PLAYBACK_REPORT_INTERVAL_MS,
  type PlaybackReportType,
  type SessionModeEnum,
} from '@airsong/protocol';
import { ICE_GATHERING_TIMEOUT_MS, OpusParamsConst, tuneOpusSdp, waitForIceGathering } from '@airsong/sender-core';

import { buildWhepUrl, deleteWhep, postWhep } from './api.js';
import { ReceiverError, ReceiverErrorEnum } from './errors.js';
import { readInboundAudio } from './player/stats.js';

/**
 * Sends a playback report over `channel` every interval while it is open, so the sender can steer
 * this listener's bitrate. Each report is one reading of inbound-audio stats; there is never more
 * than one read in flight, so a getStats slower than the interval just skips a tick, and a failed
 * read or send is swallowed and retried next tick. Returns a function that stops the reports.
 */
function beginPlaybackReports(pc: RTCPeerConnection, channel: RTCDataChannel): () => void {
  let reading = false;
  let stopped = false;
  let timer: ReturnType<typeof setInterval> | null = null;
  // Read through a call so a check before the await doesn't let the one after it be treated as
  // settled: both the stop flag and the channel state can change while getStats is in flight.
  const isOpen = (): boolean => !stopped && channel.readyState === 'open';

  const tick = async (): Promise<void> => {
    // One read at a time; and skip while the channel still has unsent data, so on a stuck line old
    // reports don't pile up behind it.
    if (reading || !isOpen() || channel.bufferedAmount > 0) {
      return;
    }
    reading = true;
    try {
      const inbound = await readInboundAudio(pc);
      if (inbound === null || !isOpen()) {
        return;
      }
      const report: PlaybackReportType = {
        timestampMs: inbound.timestamp,
        packetsReceived: inbound.packetsReceived,
        packetsLost: inbound.packetsLost,
        bytesReceived: inbound.bytesReceived,
      };
      channel.send(JSON.stringify(report));
    } catch {
      // A failed read or send is ignored; the next tick tries again.
    } finally {
      reading = false;
    }
  };

  // The timer starts when the channel opens, so the first report goes out one interval later.
  const start = (): void => {
    if (stopped || timer !== null) {
      return;
    }
    timer = setInterval((): void => {
      void tick();
    }, PLAYBACK_REPORT_INTERVAL_MS);
  };
  if (channel.readyState === 'open') {
    start();
  } else {
    channel.addEventListener('open', start);
  }

  return (): void => {
    stopped = true;
    channel.removeEventListener('open', start);
    if (timer !== null) {
      clearInterval(timer);
      timer = null;
    }
  };
}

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
  // Stops the playback-report timer; set once the report channel exists. Every teardown path runs
  // closeNow, so a cancelled, failed or closed attempt stops reporting and reads no more stats.
  let stopReports: (() => void) | null = null;
  const closeNow = (): void => {
    if (stopReports !== null) {
      stopReports();
      stopReports = null;
    }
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

  // Create the report channel before the offer, so its media section is in the SDP. A browser
  // without data channels (createDataChannel missing or throwing) still connects and plays.
  try {
    const channel = pc.createDataChannel(PLAYBACK_REPORT_CHANNEL, { ordered: false, maxRetransmits: 0 });
    const stop = beginPlaybackReports(pc, channel);
    stopReports = stop;
    // The channel closing on its own stops reporting only; the connection and audio carry on.
    channel.addEventListener('close', (): void => {
      stop();
    });
  } catch {
    stopReports = null;
  }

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
