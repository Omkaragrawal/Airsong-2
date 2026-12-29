import { Readable } from 'node:stream';

import { ErrorCodeEnum, SseEventEnum, type SseEventType } from '@airsong/protocol';

import { PendingOffers } from '#sessions/pending_offers';
import { SessionRegistry } from '#sessions/session_registry';

/** Options for a hub. Time and timers are injected, so the hub never reads real time or arms a real timer itself. */
export type SignalingHubOptionsType = {
  now: () => number;
  /** A one-shot timer: it runs the callback once after `ms` and returns a function that cancels it. */
  setTimer: (callback: () => void, ms: number) => () => void;
  graceMs: number;
  offerTimeoutMs: number;
  pingMs: number;
  sweepMs: number;
  /** The most live sessions one network may hold; passed to the session registry. */
  maxSessionsPerNetwork: number;
  /** The most listeners of one session that may wait for an answer at once; passed to the offer store as maxPerSession. */
  maxWaitingListenersPerSession: number;
};

/** One open SSE stream and the handle that cancels its repeating ping. */
type StreamEntryType = {
  stream: Readable;
  cancelPing: () => void;
};

/**
 * Cap on data buffered for a sender that has stopped reading its SSE stream. Past this the hub drops the
 * stream rather than let the buffer grow without bound (see {@link SignalingHub.writeFrame}).
 */
const MAX_UNREAD_BYTES = 1024 * 1024;

/**
 * Builds one SSE frame: an `event:` line, a `data:` line with the JSON payload, then a blank line.
 * JSON.stringify escapes newlines, so the payload is always a single `data:` line and a CRLF or
 * non-ASCII character in the payload survives the round trip.
 */
function formatFrame(event: SseEventType): string {
  return `event: ${event.event}\ndata: ${JSON.stringify(event.data)}\n\n`;
}

/**
 * The signaling core: it owns the session registry and the pending-offer store and drives each sender's
 * SSE stream. It holds no HTTP or AdonisJS type and reads no real time or real timer, so tests drive it
 * deterministically while a provider wires it to production clocks.
 */
export class SignalingHub {
  public readonly sessions: SessionRegistry;

  public readonly offers: PendingOffers;

  private readonly setTimer: (callback: () => void, ms: number) => () => void;

  private readonly pingMs: number;

  private readonly sweepMs: number;

  private readonly streams = new Map<string, StreamEntryType>();

  private cancelSweep: () => void = (): void => undefined;

  private closed = false;

  public constructor(options: SignalingHubOptionsType) {
    this.sessions = new SessionRegistry({
      now: options.now,
      graceMs: options.graceMs,
      maxSessionsPerNetwork: options.maxSessionsPerNetwork,
    });
    this.offers = new PendingOffers({
      timeoutMs: options.offerTimeoutMs,
      maxPerSession: options.maxWaitingListenersPerSession,
      setTimer: options.setTimer,
    });
    this.setTimer = options.setTimer;
    this.pingMs = options.pingMs;
    this.sweepMs = options.sweepMs;
    // The sweep runs from construction and keeps re-arming, so expired sessions are reaped even with no traffic.
    this.armSweep();
  }

  public openStream(sessionId: string): Readable | null {
    if (this.closed) {
      return null;
    }
    // Attaching first rejects an unknown or expired session and bumps the connection id, so a previous
    // stream's later detach carries a stale id and is a no-op: superseding never detaches the sender.
    const connectionId = this.sessions.attachSender(sessionId);
    if (connectionId === null) {
      return null;
    }

    const previous = this.streams.get(sessionId);

    // The hub pushes frames in; there is nothing to pull, so read() is a no-op.
    const stream = new Readable({ read: (): void => undefined });
    const entry: StreamEntryType = {
      stream,
      cancelPing: (): void => undefined,
    };
    // Register the new entry before ending the previous one, so the previous stream's close handler sees
    // it is no longer current and neither detaches the sender nor drops the new entry.
    this.streams.set(sessionId, entry);

    // A late 'error' (for example a destroy carrying an error) must not go unhandled; the hub has no error path.
    stream.on('error', (): void => undefined);
    // On close (client disconnect, or a hub-initiated destroy/end), cancel the ping and, if this entry is
    // still the current one, remove it and detach its sender (starting the grace period). A superseded or
    // already-removed entry is no longer current, so the detach is a safe, idempotent no-op.
    stream.on('close', (): void => {
      entry.cancelPing();
      if (this.streams.get(sessionId) === entry) {
        this.streams.delete(sessionId);
        this.sessions.detachSender(sessionId, connectionId);
      }
    });

    // The client only learns it is connected from the first bytes, so a PING goes out at once, then one
    // every pingMs (each tick re-arms the next).
    this.writeFrame(entry, { event: SseEventEnum.PING, data: {} });
    this.armPing(entry);

    if (previous !== undefined) {
      this.endEntry(previous);
    }

    return stream;
  }

  public send(sessionId: string, event: SseEventType): boolean {
    if (this.closed) {
      return false;
    }
    const entry = this.streams.get(sessionId);
    if (entry === undefined) {
      return false;
    }
    return this.writeFrame(entry, event);
  }

  public removeSession(sessionId: string): boolean {
    // Remove the session once and act on the result: an unknown or already-expired session is a no-op.
    const removed = this.sessions.remove(sessionId);
    if (!removed) {
      return false;
    }
    const entry = this.streams.get(sessionId);
    if (entry !== undefined) {
      // Drop the entry from the map before ending the stream. The session is gone, so there is nothing
      // to detach; leaving the entry would let a concurrent send() push a frame after push(null)'s EOF
      // (readableEnded is still false until the buffer drains), throwing ERR_STREAM_PUSH_AFTER_EOF. The
      // stream's close handler still runs but finds this entry is no longer current, so it is a no-op.
      this.streams.delete(sessionId);
      this.endEntry(entry);
    }
    this.offers.rejectSession(sessionId, ErrorCodeEnum.SESSION_NOT_FOUND);
    return true;
  }

  public close(): void {
    if (this.closed) {
      // Already closed: the sweep is cancelled and every stream ended, so there is nothing left to do.
      return;
    }
    this.closed = true;
    this.cancelSweep();
    // End every open stream but leave the entries in the map: each stream's close handler detaches its
    // sender (starting the grace period) and removes its own entry, exactly as a normal
    // disconnect does. `closed` already makes send() a no-op, so no stream can be written after this.
    for (const entry of this.streams.values()) {
      this.endEntry(entry);
    }
    this.offers.rejectAll(ErrorCodeEnum.SESSION_NOT_FOUND);
  }

  /**
   * Ends one stream's delivery and cancels its ping. If the client has stopped reading (data is still
   * buffered), or its connection is stalled (the pipe is paused by backpressure, so readableFlowing is
   * false even when nothing is buffered), the stream is destroyed with an error, so AdonisJS's streamBody
   * tears down the HTTP response in its 'error' handler rather than leaving it open — push(null) on a
   * paused stream never emits 'end'. Otherwise it is ended cleanly with push(null). A null readableFlowing
   * means the stream is not piped yet, which is not stalled. The sender is detached by the stream's own
   * close handler, not here.
   */
  private endEntry(entry: StreamEntryType): void {
    entry.cancelPing();
    const { stream } = entry;
    if (stream.readableLength > 0 || stream.readableFlowing === false) {
      stream.destroy(new Error('SSE stream ended with unread data'));
      return;
    }
    stream.push(null);
  }

  private writeFrame(entry: StreamEntryType, event: SseEventType): boolean {
    const { stream } = entry;
    // Nothing may be written to a stream that has ended or been destroyed.
    if (stream.destroyed || stream.readableEnded) {
      return false;
    }
    stream.push(formatFrame(event));
    // A sender that has stopped reading must not buffer without bound. Once too much is queued, destroy
    // the stream with an error so AdonisJS's streamBody closes the HTTP response; the close handler then
    // detaches the sender, as for every other close.
    if (stream.readableLength > MAX_UNREAD_BYTES) {
      stream.destroy(new Error('SSE stream exceeded the unread-data limit'));
      return false;
    }
    return true;
  }

  private armPing(entry: StreamEntryType): void {
    entry.cancelPing = this.setTimer((): void => {
      this.writeFrame(entry, { event: SseEventEnum.PING, data: {} });
      this.armPing(entry);
    }, this.pingMs);
  }

  private armSweep(): void {
    this.cancelSweep = this.setTimer((): void => {
      for (const sessionId of this.sessions.sweep()) {
        this.offers.rejectSession(sessionId, ErrorCodeEnum.SESSION_NOT_FOUND);
      }
      this.armSweep();
    }, this.sweepMs);
  }
}
