import { OPUS_BITRATE_BPS } from './opus.js';

/** Where a fresh connection starts, before any report has been seen. */
export const START_BITRATE_BPS = 256_000;

/** The lowest rate the controller ever targets. */
export const MIN_BITRATE_BPS = 64_000;

/** Loss alone never pushes the target below this; a draining queue still can. */
export const MIN_BITRATE_ON_LOSS_BPS = 128_000;

/** One measurement from a receiver, joined with the sender's own send count and send clock. */
export type BitrateSampleType = {
  /** The receiver's clock, in milliseconds. Only differences between samples are used. */
  timestampMs: number;
  /** The sender's clock when {@link packetsSent} was read. Its differences give when packets left. */
  sentAtMs: number;
  /** Packets the sender has put on the wire so far, from its outbound-rtp stats. */
  packetsSent: number;
  /** Packets the receiver has taken in so far. */
  packetsReceived: number;
  /** Packets the receiver has reported lost so far. May be negative (RTP allows it). */
  packetsLost: number;
  /** Bytes the receiver has taken in so far. */
  bytesReceived: number;
};

/** One accepted sample, reduced to the figures the controller works from. */
type PointType = {
  now: number;
  /** The sender's clock (sentAtMs) for this sample, used to see how far the sender's clock moved. */
  sentAt: number;
  sent: number;
  received: number;
  lost: number;
  bytes: number;
  /** received + lost: the packets accounted for, whether they arrived or were reported lost. */
  arrived: number;
  /** now minus the moment the sender had sent as many packets as have arrived, in milliseconds. */
  delay: number;
};

/** One remembered reading of how many packets the sender had put on the wire, and when. */
type SentPointType = { at: number; sent: number };

/** One remembered delay reading, for the rolling minimum that the excess is measured against. */
type DelayPointType = { at: number; delay: number };

/** Rates are measured over about this much recent history. */
const RATE_WINDOW_MS = 1_000;
/** No rate is measured from a shorter span than this; only a stall may act earlier. */
const MIN_RATE_WINDOW_MS = 450;
/** A stall and the "is the sender sending?" test are read over at least this long. */
const STALL_WINDOW_MS = 250;
/** The excess delay is measured against the smallest delay seen over about this long. */
const DELAY_FLOOR_WINDOW_MS = 10_000;
/** At most this many (sent-count, time) pairs are kept to place an arriving packet in time. */
const MAX_SENT_HISTORY = 240;
/** A sample less than this much newer than the last is ignored (and limits the work a peer causes). */
const MIN_SAMPLE_STEP_MS = 50;
/** A sample older than the last by up to this is ignored; older still restarts the measurement. */
const MAX_SAMPLE_BACK_MS = 5_000;
/** One sample step is clamped to this before it drives a glide, so a long gap can't leap. */
const MAX_STEP_MS = 2_000;
/** A glide rate is quoted per this many milliseconds; a real step is scaled to it. */
const GLIDE_STEP_MS = 250;
/** A good line climbs by this factor every glide step. */
const GLIDE_UP = 1.03;
/** Near the limit the climb slows to this factor every glide step. */
const GLIDE_CREEP = 1.002;
/** How long after reaching a limit the climb stays slow. */
const CREEP_WINDOW_MS = 20_000;
/** The target is held slow until it is this close to the limit. */
const CREEP_THRESHOLD = 0.9;
/** An excess delay longer than this, with the delay not falling, is a queue. */
const QUEUE_EXCESS_MS = 120;
/** While draining, an excess under this (held twice) ends the drain. */
const DRAIN_EXCESS_MS = 80;
/** While draining, a delay this steady for this long also ends the drain (the line only got longer). */
const DRAIN_STEADY_MS = 750;
/** A stall is fewer than this fraction of the sent packets arriving over the stall window. */
const STALL_ARRIVED_FRACTION = 0.2;
/** Below this many packets sent over the stall window the sender itself is silent (no track). */
const MIN_SENT_OVER_WINDOW = 3;
/** The delay must change by more than this fraction of the time passed to count as still moving. */
const MOVING_SLOPE = 0.1;
/** On a drop, aim this fraction of what is actually arriving so the queue clears. */
const DROP_FACTOR = 0.6;
/** A measured limit is this fraction of the arriving bitrate, leaving a margin. */
const LIMIT_FACTOR = 0.92;
/** Leaving a drain, resume at this fraction of the measured limit. */
const RECOVER_FACTOR = 0.85;
/** A loss cut multiplies the target by this. */
const LOSS_FACTOR = 0.8;
/** Loss above this fraction, without a queue, triggers a gentle cut. */
const LOSS_THRESHOLD = 0.1;
/** Loss above this fraction is treated as a full queue: a small-buffer line drops rather than queues. */
const LOSS_FLOOD_FRACTION = 1 / 3;
/** Loss cuts are spaced at least this far apart. */
const LOSS_CUT_INTERVAL_MS = 1_500;

function clamp(value: number): number {
  return Math.min(OPUS_BITRATE_BPS, Math.max(MIN_BITRATE_BPS, value));
}

/**
 * Turns a stream of receiver reports into a target audio bitrate that follows the listener's
 * network. It works from the sound's delay in milliseconds, not a packet count: it remembers when
 * the sender had sent how many packets, so the delay of a sample is its receiver timestamp minus
 * the moment the sender had sent as many packets as have arrived. During loss a browser sends many
 * near-empty extra packets, so a packet is not a fixed slice of time; the delay is immune to that
 * and to a late report. Pure — no timers, no clock, no WebRTC — so every decision comes from the
 * samples and their timestamps alone. One instance belongs to one connection.
 */
export class BitrateController {
  private target = START_BITRATE_BPS;

  private draining = false;

  /** The arriving rate, less a margin, that the line last showed it could carry. 0 = unknown. */
  private limit = 0;

  /** When {@link limit} was last set, on the receiver's clock. */
  private limitAt = Number.NEGATIVE_INFINITY;

  /** True once a real capacity has been measured in the current drain, replacing the provisional. */
  private limitMeasured = false;

  /** The target just before the current drain began, so recovery need never land above it. */
  private beforeDrain = START_BITRATE_BPS;

  /** The receiver time of the last cut or stall; the limit is measured only past it. */
  private freshAt = Number.NEGATIVE_INFINITY;

  /** When the target was last cut for loss, so cuts stay rare. */
  private lossCutAt = Number.NEGATIVE_INFINITY;

  /** Consecutive samples whose excess is under the drain threshold, for ending the drain. */
  private recovered = 0;

  /** When the delay first held steady in the current drain, or null while it is still moving. */
  private steadyAt: number | null = null;

  /** Recent accepted samples, about the last second, always at least the previous one. */
  private readonly rateWindow: PointType[] = [];

  /** Recent delay readings for the rolling minimum; frozen and only lowered during a drain. */
  private delayFloor: DelayPointType[] = [];

  /** When the sender had sent how many packets, newest last, for placing a packet in time. */
  private readonly sentHistory: SentPointType[] = [];

  private last: PointType | null = null;

  /** Feeds one report in and returns the target bitrate, a whole number between MIN and the ceiling. */
  public update(sample: BitrateSampleType): number {
    const now = sample.timestampMs;
    const arrived = sample.packetsReceived + sample.packetsLost;
    const previous = this.last;

    // A sample barely newer, or up to 5 s older (that bound included), than the last tells us
    // nothing: ignore it without recording it. This also caps how often a listener makes us work.
    if (previous !== null) {
      if (now <= previous.now && now >= previous.now - MAX_SAMPLE_BACK_MS) {
        return Math.round(this.target);
      }
      if (now > previous.now && now - previous.now < MIN_SAMPLE_STEP_MS) {
        return Math.round(this.target);
      }
    }

    // The clock jumped back far, or a counter fell (a reconnect): measure again from here, holding
    // the present target so the restart causes no jump. What was sent when is only forgotten if the
    // send count itself fell.
    if (
      previous !== null &&
      (now <= previous.now ||
        sample.packetsReceived < previous.received ||
        sample.bytesReceived < previous.bytes ||
        sample.packetsSent < previous.sent)
    ) {
      if (sample.packetsSent < previous.sent) {
        this.sentHistory.length = 0;
      }
      this.restart(now);
    }

    this.sentHistory.push({ at: sample.sentAtMs, sent: sample.packetsSent });
    if (this.sentHistory.length > MAX_SENT_HISTORY) {
      this.sentHistory.shift();
    }

    // Packets have gone out but none has ever arrived: the measurement hasn't begun. Hold the
    // target, so a long delay at the start isn't mistaken for a stall.
    if (sample.packetsReceived === 0 && sample.packetsSent > 0) {
      this.restart(now);
      return Math.round(this.target);
    }

    // While nothing has arrived a sample has no delay: it still counts for the rates, but a bogus
    // near-zero delay must not become the smallest delay, or a line's normal start delay reads as a queue.
    const delay = arrived === 0 ? Number.POSITIVE_INFINITY : now - this.sentTime(arrived);
    const point: PointType = {
      now,
      sentAt: sample.sentAtMs,
      sent: sample.packetsSent,
      received: sample.packetsReceived,
      lost: sample.packetsLost,
      bytes: sample.bytesReceived,
      arrived,
      delay,
    };
    this.last = point;
    this.rateWindow.push(point);
    while (this.rateWindow.length > 2 && now - (this.rateWindow[0]?.now ?? now) > RATE_WINDOW_MS) {
      this.rateWindow.shift();
    }

    if (previous === null || this.rateWindow.length < 2) {
      this.delayFloor.push({ at: now, delay });
      return Math.round(this.target);
    }

    // The newest sample at least the stall window back, for the stall and "is the sender sending?"
    // tests. Walk down from the one before this until far enough back, or the oldest.
    let referenceIndex = this.rateWindow.length - 2;
    while (referenceIndex > 0 && now - (this.rateWindow[referenceIndex]?.now ?? now) < STALL_WINDOW_MS) {
      referenceIndex -= 1;
    }
    const reference = this.rateWindow[referenceIndex];
    const oldest = this.rateWindow[0];
    if (reference === undefined || oldest === undefined) {
      return Math.round(this.target);
    }

    const hasStallWindow = now - reference.now >= STALL_WINDOW_MS;
    const sentOverWindow = point.sent - reference.sent;
    // How far the sender's own clock moved across the window.
    const sentSpan = point.sentAt - reference.sentAt;
    // The sender put almost nothing on the wire while its own clock moved a full window too: no
    // track, or a pause. Start over, forget what was sent when, and give this sample no delay, so
    // the first packets after a pause behave like the first packets of a connection.
    if (hasStallWindow && sentSpan >= STALL_WINDOW_MS && sentOverWindow < MIN_SENT_OVER_WINDOW) {
      this.restart(now);
      point.delay = Number.POSITIVE_INFINITY;
      this.rateWindow.push(point);
      this.sentHistory.length = 0;
      return Math.round(this.target);
    }

    // Keep the rolling-minimum delay: over about ten seconds while healthy, frozen but still
    // lowered while draining, so a drain measures its excess against the delay before it began.
    if (!this.draining) {
      while (this.delayFloor.length > 0 && now - (this.delayFloor[0]?.at ?? now) > DELAY_FLOOR_WINDOW_MS) {
        this.delayFloor.shift();
      }
      this.delayFloor.push({ at: now, delay });
    } else if (delay < this.minDelay()) {
      this.delayFloor.push({ at: now, delay });
    }

    const dt = now - oldest.now;
    // A stall needs the delay to have been known at the window's start (the first packets of a long
    // line are not a stall) and the sender's clock to have moved. Held-up reports arrive together,
    // so scale the sent packets down to the span the receiver actually measured when the sender's
    // span is longer, or a burst of catch-up packets would look like a stall.
    const stall =
      hasStallWindow &&
      Number.isFinite(reference.delay) &&
      sentSpan > 0 &&
      point.arrived - reference.arrived <
        STALL_ARRIVED_FRACTION * sentOverWindow * Math.min(1, (now - reference.now) / sentSpan);
    // Not enough span yet to measure a rate; only a stall acts this early.
    if (dt < MIN_RATE_WINDOW_MS && !stall) {
      return Math.round(this.target);
    }

    const arrivedOverWindow = point.arrived - oldest.arrived;
    const arrivingBps = ((point.bytes - oldest.bytes) * 8 * 1000) / dt;
    const loss = (point.lost - oldest.lost) / Math.max(1, arrivedOverWindow);
    const excess = delay - this.minDelay();
    const slope = (delay - oldest.delay) / dt;
    const steps = Math.min(now - previous.now, MAX_STEP_MS) / GLIDE_STEP_MS;

    if (!this.draining) {
      this.stepHealthy(point, previous, { stall, arrivingBps, loss, excess, steps });
    } else if (stall) {
      // A stall during a drain: back to MIN, but keep the limit a running drain had measured.
      this.target = MIN_BITRATE_BPS;
      this.recovered = 0;
      this.steadyAt = null;
      this.freshAt = now;
    } else if (
      oldest.now >= this.freshAt &&
      loss > LOSS_FLOOD_FRACTION &&
      now - this.lossCutAt >= LOSS_CUT_INTERVAL_MS
    ) {
      // Heavy loss during a drain, once the whole window is past the last cut (right after a dropout
      // packets overtake each other and briefly look lost): cut again and search for the capacity
      // afresh, since a small-buffer line drops instead of queueing and the loss floor would hold it high.
      this.lossCutAt = now;
      this.limit = LIMIT_FACTOR * arrivingBps;
      this.limitMeasured = false;
      this.target = Math.min(this.target, DROP_FACTOR * arrivingBps);
      this.recovered = 0;
      this.steadyAt = null;
      this.freshAt = now;
    } else {
      this.stepDraining(point, { arrivingBps, excess, slope });
    }

    this.target = clamp(this.target);
    return Math.round(this.target);
  }

  private stepHealthy(
    point: PointType,
    previous: PointType,
    stats: { stall: boolean; arrivingBps: number; loss: number; excess: number; steps: number },
  ): void {
    const { stall, arrivingBps, loss, excess, steps } = stats;
    // Heavy loss without a queue (a small-buffer line drops rather than queues) is treated like a
    // queue, sharing the loss-cut spacing so the gentle loss floor can't keep it overloaded for good.
    const flood = loss > LOSS_FLOOD_FRACTION && point.now - this.lossCutAt >= LOSS_CUT_INTERVAL_MS;
    if (stall || flood || (excess > QUEUE_EXCESS_MS && point.delay >= previous.delay)) {
      // A stall, heavy loss or a growing queue: drop below what truly arrives so the queue drains. A
      // stall says nothing about the line's speed, so it forgets the limit; the rest leave a provisional one.
      if (flood) {
        this.lossCutAt = point.now;
      }
      this.beforeDrain = this.target;
      this.limit = stall ? 0 : LIMIT_FACTOR * arrivingBps;
      this.target = stall ? MIN_BITRATE_BPS : Math.min(this.target, DROP_FACTOR * arrivingBps);
      this.draining = true;
      this.limitMeasured = false;
      this.recovered = 0;
      this.steadyAt = null;
      this.freshAt = point.now;
      return;
    }
    if (loss > LOSS_THRESHOLD) {
      // Loss without a queue: ease off, but not too often and not below the loss floor, and don't
      // climb while it lasts. Where the target lands becomes the limit, so the climb back is gentle.
      if (point.now - this.lossCutAt >= LOSS_CUT_INTERVAL_MS) {
        this.lossCutAt = point.now;
        this.target = Math.min(this.target, Math.max(MIN_BITRATE_ON_LOSS_BPS, LOSS_FACTOR * this.target));
        this.limit = this.target;
        this.limitAt = point.now;
      }
      return;
    }
    this.target *= this.glideFactor() ** steps;
  }

  private stepDraining(point: PointType, stats: { arrivingBps: number; excess: number; slope: number }): void {
    const { arrivingBps, excess, slope } = stats;
    const oldest = this.rateWindow[0];
    const windowFresh = oldest !== undefined && oldest.now >= this.freshAt;
    const moving = Math.abs(slope) >= MOVING_SLOPE;
    // The whole window is newer than the last cut and the delay is still moving on a real queue:
    // the arriving bitrate is the line's true capacity. Take 92 % of the highest such in this drain;
    // the first measurement replaces the provisional limit even if it is lower.
    if (windowFresh && moving && excess > DRAIN_EXCESS_MS) {
      this.limit = Math.max(
        this.limitMeasured ? this.limit : 0,
        LIMIT_FACTOR * Math.min(arrivingBps, OPUS_BITRATE_BPS),
      );
      this.limitMeasured = true;
      if (slope > 0) {
        // Still growing: cut again and restart the "window newer than the cut" measurement.
        this.target = Math.min(this.target, DROP_FACTOR * arrivingBps);
        this.freshAt = point.now;
      }
    }

    // Two separate ways to end the drain: the excess is under the threshold twice in a row, or the
    // delay has merely held steady for long enough (the line only got longer, not congested).
    this.recovered = excess < DRAIN_EXCESS_MS ? this.recovered + 1 : 0;
    this.steadyAt = Math.abs(slope) < MOVING_SLOPE ? (this.steadyAt ?? point.now) : null;
    if (this.recovered >= 2 || (this.steadyAt !== null && point.now - this.steadyAt >= DRAIN_STEADY_MS)) {
      this.draining = false;
      // Measure the smallest delay afresh from here, so a line that is merely slower in delay isn't
      // read as a queue and braked straight away again.
      this.delayFloor = [{ at: point.now, delay: point.delay }];
      if (this.limit > 0) {
        this.limitAt = point.now;
        this.target = Math.max(this.target, RECOVER_FACTOR * this.limit);
      } else {
        // No limit was learned (a stall): resume at START, or lower if it was lower, and climb.
        this.target = Math.max(this.target, Math.min(this.beforeDrain, START_BITRATE_BPS));
      }
    }
  }

  /**
   * The factor one glide step multiplies the target by: a quick climb far from the limit, a slow
   * creep within the 20 s after a limit was set once the target is close to it, then quick again so
   * a line that has grown faster is used.
   */
  private glideFactor(): number {
    const nearLimit = this.limit > 0 && this.lastNow() - this.limitAt < CREEP_WINDOW_MS;
    return nearLimit && this.target >= CREEP_THRESHOLD * this.limit ? GLIDE_CREEP : GLIDE_UP;
  }

  /** The moment the sender had sent `packets` packets, interpolated, earliest when it idled there. */
  private sentTime(packets: number): number {
    const history = this.sentHistory;
    const first = history[0];
    if (first === undefined || packets < first.sent) {
      // Fewer packets have arrived than the oldest remembered pair had already sent: they left
      // before the first report, so their send time is unknown. −Infinity makes the delay +Infinity.
      return Number.NEGATIVE_INFINITY;
    }
    if (packets === first.sent) {
      return first.at;
    }
    for (let index = 1; index < history.length; index += 1) {
      const before = history[index - 1];
      const after = history[index];
      if (before !== undefined && after !== undefined && before.sent < packets && packets <= after.sent) {
        // The first rising segment into `packets`, so a plateau of equal counts gives its start.
        return before.at + ((after.at - before.at) * (packets - before.sent)) / (after.sent - before.sent);
      }
    }
    return history[history.length - 1]?.at ?? 0;
  }

  private minDelay(): number {
    let min = Number.POSITIVE_INFINITY;
    for (const entry of this.delayFloor) {
      if (entry.delay < min) {
        min = entry.delay;
      }
    }
    return min;
  }

  private lastNow(): number {
    return this.last?.now ?? Number.NEGATIVE_INFINITY;
  }

  /**
   * Measures again from here: clears the rate and delay windows and the drain-end counters (not the
   * learned limit or target). A restart also ends the loss wait and anchors the creep window and the
   * last cut to now, so a clock that went back cannot block them.
   */
  private restart(now: number): void {
    this.rateWindow.length = 0;
    this.delayFloor.length = 0;
    this.recovered = 0;
    this.steadyAt = null;
    this.lossCutAt = Number.NEGATIVE_INFINITY;
    this.limitAt = Math.min(this.limitAt, now);
    this.freshAt = Math.min(this.freshAt, now);
  }
}
