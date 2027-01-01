import { describe, expect, it } from 'vitest';

import {
  BitrateController,
  MIN_BITRATE_BPS,
  MIN_BITRATE_ON_LOSS_BPS,
  START_BITRATE_BPS,
} from '../src/bitrate_controller.js';
import { OPUS_BITRATE_BPS } from '../src/opus.js';

const PACKET_INTERVAL_MS = 20;
const REPORT_INTERVAL_MS = 250;

type LineConfigType = {
  capacityBps?: number;
  fixedDelayMs?: number;
  maxQueueMs?: number;
  lossRate?: number;
  seed?: number;
  reportLatenessMs?: number;
  initialClockOffsetMs?: number;
};

type QueuedPacketType = {
  seq: number;
  bytes: number;
  remainingBits: number;
};

type InFlightPacketType = {
  seq: number;
  bytes: number;
  arriveAtMs: number;
};

type SampleInputType = {
  timestampMs: number;
  sentAtMs: number;
  packetsSent: number;
  packetsReceived: number;
  packetsLost: number;
  bytesReceived: number;
};

type SimulationPointType = {
  timeMs: number;
  targetBps: number;
  queueDelayMs: number;
  sample: SampleInputType;
};

/**
 * Discrete 1 ms simulator of a paced 50 pps RTP audio path over a capacity-limited link with
 * propagation delay, optional bounded queue, and optional pseudo-random loss.
 */
class LineSimulator {
  private capacityBps: number;

  private fixedDelayMs: number;

  private readonly maxQueueMs: number;

  private lossRate: number;

  private reportLatenessMs: number;

  private receiverClockOffsetMs: number;

  private rngState: number;

  private nowMs = 0;

  private nextSendMs = PACKET_INTERVAL_MS;

  private sending = true;

  private extraPps = 0;

  private extraCredit = 0;

  private packetsSent = 0;

  private packetsReceived = 0;

  private highestSeqReceived = 0;

  private bytesReceived = 0;

  private readonly queue: QueuedPacketType[] = [];

  private readonly inFlight: InFlightPacketType[] = [];

  public constructor(config: LineConfigType = {}) {
    this.capacityBps = config.capacityBps ?? Number.POSITIVE_INFINITY;
    this.fixedDelayMs = config.fixedDelayMs ?? 20;
    this.maxQueueMs = config.maxQueueMs ?? Number.POSITIVE_INFINITY;
    this.lossRate = config.lossRate ?? 0;
    this.reportLatenessMs = config.reportLatenessMs ?? 0;
    this.receiverClockOffsetMs = config.initialClockOffsetMs ?? 0;
    this.rngState = (config.seed ?? 0x9e37_79b9) >>> 0;
  }

  public setCapacity(capacityBps: number): void {
    this.capacityBps = capacityBps;
  }

  public setFixedDelay(nextDelayMs: number): void {
    const delta = nextDelayMs - this.fixedDelayMs;
    if (delta > 0) {
      // Shift already in-flight packets forward so a route delay jump does not reorder packets.
      for (const packet of this.inFlight) {
        packet.arriveAtMs += delta;
      }
    }
    this.fixedDelayMs = nextDelayMs;
  }

  public setLossRate(lossRate: number): void {
    this.lossRate = lossRate;
  }

  public setReportLateness(latenessMs: number): void {
    this.reportLatenessMs = latenessMs;
  }

  public shiftReceiverClock(deltaMs: number): void {
    this.receiverClockOffsetMs += deltaMs;
  }

  public setSending(sending: boolean): void {
    this.sending = sending;
  }

  public setExtraPacketsPerSecond(pps: number): void {
    if (pps <= 0) {
      this.extraPps = 0;
      this.extraCredit = 0;
      return;
    }
    this.extraPps = pps;
  }

  public get queueDelayMs(): number {
    if (this.capacityBps === Number.POSITIVE_INFINITY) {
      return 0;
    }
    return (this.totalQueuedBits() / this.capacityBps) * 1000;
  }

  public sample(): SampleInputType {
    const sentAtMs = this.nowMs + this.reportLatenessMs;
    return {
      timestampMs: this.nowMs + this.receiverClockOffsetMs,
      sentAtMs,
      packetsSent: this.countPacketsSentAt(sentAtMs),
      packetsReceived: this.packetsReceived,
      packetsLost: this.highestSeqReceived - this.packetsReceived,
      bytesReceived: this.bytesReceived,
    };
  }

  public advanceTo(targetTimeMs: number, targetBps: number, onStep?: (ms: number, sim: LineSimulator) => void): void {
    for (let ms = this.nowMs + 1; ms <= targetTimeMs; ms += 1) {
      onStep?.(ms, this);
      this.drainLink(ms);
      this.deliverArrivals(ms);
      if (ms === this.nextSendMs) {
        this.nextSendMs += PACKET_INTERVAL_MS;
        if (this.sending) {
          this.sendPacket(ms, targetBps);
        }
      }
      if (this.sending && this.extraPps > 0) {
        this.extraCredit += this.extraPps;
        while (this.extraCredit >= 1_000) {
          this.extraCredit -= 1_000;
          this.sendEmptyPacket(ms);
        }
      }
    }
    this.nowMs = targetTimeMs;
  }

  private countPacketsSentAt(targetMs: number): number {
    if (targetMs <= this.nowMs || !this.sending) {
      return this.packetsSent;
    }
    let sent = this.packetsSent;
    if (targetMs >= this.nextSendMs) {
      sent += Math.floor((targetMs - this.nextSendMs) / PACKET_INTERVAL_MS) + 1;
    }
    if (this.extraPps > 0) {
      sent += Math.floor((this.extraCredit + (targetMs - this.nowMs) * this.extraPps) / 1_000);
    }
    return sent;
  }

  private nextRandom(): number {
    // Mulberry32 keeps packet loss deterministic across runs.
    this.rngState = (this.rngState + 0x6d2b_79f5) | 0;
    let value = Math.imul(this.rngState ^ (this.rngState >>> 15), 1 | this.rngState);
    value = (value + Math.imul(value ^ (value >>> 7), 61 | value)) ^ value;
    return ((value ^ (value >>> 14)) >>> 0) / 4_294_967_296;
  }

  private shouldDrop(): boolean {
    return this.lossRate > 0 && this.nextRandom() < this.lossRate;
  }

  private totalQueuedBits(): number {
    let bits = 0;
    for (const packet of this.queue) {
      bits += packet.remainingBits;
    }
    return bits;
  }

  private enqueueForDelivery(seq: number, bytes: number, serializedAtMs: number): void {
    if (this.shouldDrop()) {
      return;
    }
    this.inFlight.push({ seq, bytes, arriveAtMs: serializedAtMs + this.fixedDelayMs });
  }

  private drainLink(ms: number): void {
    if (this.capacityBps === Number.POSITIVE_INFINITY) {
      while (this.queue.length > 0) {
        const packet = this.queue.shift();
        if (packet !== undefined) {
          this.enqueueForDelivery(packet.seq, packet.bytes, ms);
        }
      }
      return;
    }

    let bitsBudget = this.capacityBps / 1000;
    while (this.queue.length > 0 && bitsBudget > 0) {
      const head = this.queue[0];
      if (head === undefined) {
        break;
      }
      if (head.remainingBits <= bitsBudget) {
        bitsBudget -= head.remainingBits;
        this.queue.shift();
        this.enqueueForDelivery(head.seq, head.bytes, ms);
      } else {
        head.remainingBits -= bitsBudget;
        bitsBudget = 0;
      }
    }
  }

  private deliverArrivals(ms: number): void {
    let writeIndex = 0;
    for (const packet of this.inFlight) {
      if (packet.arriveAtMs <= ms) {
        this.packetsReceived += 1;
        this.bytesReceived += packet.bytes;
        if (packet.seq > this.highestSeqReceived) {
          this.highestSeqReceived = packet.seq;
        }
      } else {
        this.inFlight[writeIndex] = packet;
        writeIndex += 1;
      }
    }
    this.inFlight.length = writeIndex;
  }

  private sendPacket(ms: number, targetBps: number): void {
    this.packetsSent += 1;
    const bytes = Math.max(1, Math.round(targetBps / 400));
    const bits = bytes * 8;

    if (this.capacityBps === Number.POSITIVE_INFINITY) {
      this.enqueueForDelivery(this.packetsSent, bytes, ms);
      return;
    }

    if (this.maxQueueMs === 0) {
      if (this.queue.length === 0) {
        this.queue.push({ seq: this.packetsSent, bytes, remainingBits: bits });
      }
      return;
    }

    const currentQueueMs = (this.totalQueuedBits() / this.capacityBps) * 1000;
    const packetTxMs = (bits / this.capacityBps) * 1000;
    if (currentQueueMs + packetTxMs <= this.maxQueueMs) {
      this.queue.push({ seq: this.packetsSent, bytes, remainingBits: bits });
    }
  }

  private sendEmptyPacket(ms: number): void {
    this.packetsSent += 1;
    if (this.capacityBps === Number.POSITIVE_INFINITY) {
      this.enqueueForDelivery(this.packetsSent, 0, ms);
      return;
    }
    this.queue.push({ seq: this.packetsSent, bytes: 0, remainingBits: 0 });
  }
}

type RunOptionsType = {
  durationMs: number;
  stepMs?: number;
  line?: LineConfigType;
  onTick?: (timeMs: number, sim: LineSimulator, targetBps: number) => void;
  onStep?: (ms: number, sim: LineSimulator) => void;
};

function assertValidTarget(targetBps: number): void {
  expect(Number.isNaN(targetBps)).toBe(false);
  expect(Number.isInteger(targetBps)).toBe(true);
  expect(targetBps).toBeGreaterThanOrEqual(MIN_BITRATE_BPS);
  expect(targetBps).toBeLessThanOrEqual(OPUS_BITRATE_BPS);
}

function runSimulation(options: RunOptionsType): SimulationPointType[] {
  const stepMs = options.stepMs ?? REPORT_INTERVAL_MS;
  const sim = new LineSimulator(options.line);
  const controller = new BitrateController();
  const points: SimulationPointType[] = [];

  const initialSample = sim.sample();
  let targetBps = controller.update(initialSample);
  assertValidTarget(targetBps);
  points.push({ timeMs: 0, targetBps, queueDelayMs: sim.queueDelayMs, sample: initialSample });

  for (let timeMs = stepMs; timeMs <= options.durationMs; timeMs += stepMs) {
    options.onTick?.(timeMs, sim, targetBps);
    sim.advanceTo(timeMs, targetBps, options.onStep);
    const sample = sim.sample();
    targetBps = controller.update(sample);
    assertValidTarget(targetBps);
    points.push({ timeMs, targetBps, queueDelayMs: sim.queueDelayMs, sample });
  }

  return points;
}

describe('BitrateController', (): void => {
  it('exports bitrate constants and returns whole targets bounded between MIN and maximum', (): void => {
    expect(START_BITRATE_BPS).toBe(256_000);
    expect(MIN_BITRATE_BPS).toBe(64_000);
    expect(MIN_BITRATE_ON_LOSS_BPS).toBe(128_000);
    expect(OPUS_BITRATE_BPS).toBe(510_000);

    const controller = new BitrateController();
    const first = controller.update({
      timestampMs: 0,
      sentAtMs: 0,
      packetsSent: 0,
      packetsReceived: 0,
      packetsLost: 0,
      bytesReceived: 0,
    });
    expect(first).toBe(START_BITRATE_BPS);
    assertValidTarget(first);
  });

  it('holds START_BITRATE_BPS until at least 450 ms of samples have elapsed', (): void => {
    const sim = new LineSimulator({ capacityBps: Number.POSITIVE_INFINITY, fixedDelayMs: 20 });
    const controller = new BitrateController();

    expect(controller.update(sim.sample())).toBe(START_BITRATE_BPS);

    sim.advanceTo(250, START_BITRATE_BPS);
    expect(controller.update(sim.sample())).toBe(START_BITRATE_BPS);

    sim.advanceTo(449, START_BITRATE_BPS);
    expect(controller.update(sim.sample())).toBe(START_BITRATE_BPS);

    sim.advanceTo(500, START_BITRATE_BPS);
    const afterWarmup = controller.update(sim.sample());
    expect(afterWarmup).toBeGreaterThan(START_BITRATE_BPS);
  });

  it('reaches OPUS_BITRATE_BPS in under 10 s on a clean line, monotonically, with no step above 5%', (): void => {
    const points = runSimulation({
      durationMs: 10_000,
      line: { capacityBps: Number.POSITIVE_INFINITY, fixedDelayMs: 20 },
    });

    expect(points[0]?.targetBps).toBe(START_BITRATE_BPS);
    const firstMax = points.find((point): boolean => point.targetBps === OPUS_BITRATE_BPS);
    expect(firstMax).toBeDefined();
    expect(firstMax?.timeMs).toBeLessThan(10_000);

    const distinctTargets = new Set<number>();
    for (const [index, point] of points.entries()) {
      distinctTargets.add(point.targetBps);
      if (index === 0) {
        continue;
      }
      const prev = points[index - 1];
      if (prev === undefined) {
        continue;
      }
      expect(point.targetBps).toBeGreaterThanOrEqual(prev.targetBps);
      const stepFraction = (point.targetBps - prev.targetBps) / prev.targetBps;
      expect(stepFraction).toBeLessThanOrEqual(0.05);
    }

    // Gliding smoothly at ~3% per 250 ms produces many intermediate targets instead of fixed steps.
    expect(distinctTargets.size).toBeGreaterThan(10);
  });

  it('ignores a large constant propagation delay and still climbs smoothly to OPUS_BITRATE_BPS', (): void => {
    const points = runSimulation({
      durationMs: 10_000,
      line: { capacityBps: Number.POSITIVE_INFINITY, fixedDelayMs: 400 },
    });

    const reachedMax = points.find((point): boolean => point.targetBps === OPUS_BITRATE_BPS);
    expect(reachedMax).toBeDefined();
    expect(reachedMax?.timeMs).toBeLessThan(10_000);

    for (const point of points) {
      expect(point.targetBps).toBeGreaterThanOrEqual(START_BITRATE_BPS);
    }
  });

  it('keeps backlog under 300 ms and averages above 300 kbps on a 400 kbps endless queue', (): void => {
    const points = runSimulation({
      durationMs: 60_000,
      line: { capacityBps: 400_000, fixedDelayMs: 20, maxQueueMs: Number.POSITIVE_INFINITY },
    });

    let sum = 0;
    for (const point of points) {
      expect(point.targetBps).toBeGreaterThan(0);
      sum += point.targetBps;
      if (point.timeMs >= 3_000) {
        expect(point.queueDelayMs).toBeLessThan(300);
      }
    }

    const averageBps = sum / points.length;
    expect(averageBps).toBeGreaterThan(300_000);
  });

  it('reacts within 1 s and clears backlog within 5 s when a 510 kbps line drops to 400 kbps', (): void => {
    const dropAtMs = 10_000;
    const points = runSimulation({
      durationMs: 20_000,
      line: { capacityBps: Number.POSITIVE_INFINITY, fixedDelayMs: 20, maxQueueMs: Number.POSITIVE_INFINITY },
      onTick: (timeMs, sim): void => {
        if (timeMs === dropAtMs) {
          sim.setCapacity(400_000);
        }
      },
    });

    const atDrop = points.find((point): boolean => point.timeMs === dropAtMs);
    expect(atDrop?.targetBps).toBe(OPUS_BITRATE_BPS);

    const reactedWithinOneSecond = points.some(
      (point): boolean => point.timeMs > dropAtMs && point.timeMs <= dropAtMs + 1_000 && point.targetBps <= 320_000,
    );
    expect(reactedWithinOneSecond).toBe(true);

    const backlogClearedWithinFiveSeconds = points.some(
      (point): boolean => point.timeMs > dropAtMs && point.timeMs <= dropAtMs + 5_000 && point.queueDelayMs < 80,
    );
    expect(backlogClearedWithinFiveSeconds).toBe(true);
    expect(points.at(-1)?.queueDelayMs).toBeLessThan(80);
  });

  it('recovers to OPUS_BITRATE_BPS within 30 s when capacity steps 400 -> 675 -> 1350 -> unlimited', (): void => {
    const stepOneMs = 15_000;
    const stepTwoMs = 25_000;
    const stepThreeMs = 35_000;
    const endMs = 65_000;

    const points = runSimulation({
      durationMs: endMs,
      line: { capacityBps: 400_000, fixedDelayMs: 20, maxQueueMs: Number.POSITIVE_INFINITY },
      onTick: (timeMs, sim): void => {
        if (timeMs === stepOneMs) {
          sim.setCapacity(675_000);
        } else if (timeMs === stepTwoMs) {
          sim.setCapacity(1_350_000);
        } else if (timeMs === stepThreeMs) {
          sim.setCapacity(Number.POSITIVE_INFINITY);
        }
      },
    });

    const during400 = points.filter((point): boolean => point.timeMs >= 8_000 && point.timeMs <= stepOneMs);
    expect(during400.some((point): boolean => point.targetBps < 400_000)).toBe(true);

    const atEnd = points.filter((point): boolean => point.timeMs >= stepThreeMs);
    const backAtMax = atEnd.find((point): boolean => point.targetBps === OPUS_BITRATE_BPS);
    expect(backAtMax).toBeDefined();
    expect((backAtMax?.timeMs ?? endMs) - stepThreeMs).toBeLessThanOrEqual(30_000);
  });

  it('climbs slowly for about 20 s after draining a queue before returning to normal growth', (): void => {
    let recoveredAtMs: number | null = null;
    let sawDrop = false;
    let openedAtMs: number | null = null;

    const points = runSimulation({
      durationMs: 45_000,
      line: { capacityBps: 400_000, fixedDelayMs: 20, maxQueueMs: Number.POSITIVE_INFINITY },
      onTick: (timeMs, sim, targetBps): void => {
        if (targetBps <= 260_000 && timeMs > 2_000) {
          sawDrop = true;
        } else if (sawDrop && recoveredAtMs === null && targetBps >= 290_000) {
          recoveredAtMs = timeMs;
          openedAtMs = timeMs + 1_000;
        }
        if (openedAtMs !== null && timeMs === openedAtMs) {
          sim.setCapacity(Number.POSITIVE_INFINITY);
        }
      },
    });

    expect(recoveredAtMs).not.toBeNull();
    // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- recoveredAtMs is set inside the onTick closure, which type-flow analysis can't see
    const startSlowMs = (recoveredAtMs ?? 0) + 4_000;
    // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- recoveredAtMs is set inside the onTick closure, which type-flow analysis can't see
    const midSlowMs = (recoveredAtMs ?? 0) + 14_000;

    // Between 4 s and 14 s after recovery, growth remains slow rather than rushing back to 510 kbps.
    const slowWindow = points.filter((point): boolean => point.timeMs >= startSlowMs && point.timeMs <= midSlowMs);
    expect(slowWindow.length).toBeGreaterThan(20);
    for (const point of slowWindow) {
      expect(point.targetBps).toBeLessThan(430_000);
    }

    // After the 20 s window ends, normal climb resumes and reaches OPUS_BITRATE_BPS.
    const postWindowMax = points.find(
      (point): boolean => point.timeMs > (recoveredAtMs ?? 0) + 20_000 && point.targetBps === OPUS_BITRATE_BPS,
    );
    expect(postWindowMax).toBeDefined();
  });

  it('drops to MIN_BITRATE_BPS when packets stop arriving and recovers after a 2 s delay jump', (): void => {
    const controller = new BitrateController();
    const sim = new LineSimulator({ capacityBps: Number.POSITIVE_INFINITY, fixedDelayMs: 20 });

    // Reach OPUS_BITRATE_BPS first, then stop delivering any packets.
    let target = controller.update(sim.sample());
    for (let timeMs = 250; timeMs <= 10_000; timeMs += 250) {
      sim.advanceTo(timeMs, target);
      target = controller.update(sim.sample());
    }
    expect(target).toBe(OPUS_BITRATE_BPS);

    // Next sample has the exact same received counters (0 pps between samples).
    const stalledSample = sim.sample();
    const stalledTarget = controller.update({
      ...stalledSample,
      timestampMs: 10_250,
      sentAtMs: 10_250,
      packetsSent: stalledSample.packetsSent + 12,
    });
    expect(stalledTarget).toBe(MIN_BITRATE_BPS);

    // Full line test: constant delay jumps by 2 s while running at 510 kbps.
    const jumpAtMs = 10_000;
    const delayJumpPoints = runSimulation({
      durationMs: 20_000,
      line: { capacityBps: Number.POSITIVE_INFINITY, fixedDelayMs: 20 },
      onTick: (timeMs, simInstance): void => {
        if (timeMs === jumpAtMs) {
          simInstance.setFixedDelay(2_020);
        }
      },
    });

    const silentPoints = delayJumpPoints.filter(
      (point): boolean => point.timeMs >= jumpAtMs + 500 && point.timeMs <= jumpAtMs + 1_750,
    );
    expect(silentPoints.length).toBeGreaterThan(0);
    for (const point of silentPoints) {
      expect(point.targetBps).toBe(MIN_BITRATE_BPS);
    }

    const firstPacketBack = delayJumpPoints.find(
      (point, index): boolean =>
        point.timeMs > jumpAtMs &&
        point.sample.packetsReceived > (delayJumpPoints[index - 1]?.sample.packetsReceived ?? 0),
    );
    expect(firstPacketBack).toBeDefined();

    const resumeMs = firstPacketBack?.timeMs ?? jumpAtMs + 2_000;
    const recoveredWithinFiveSeconds = delayJumpPoints.some(
      (point): boolean => point.timeMs >= resumeMs && point.timeMs <= resumeMs + 5_000 && point.targetBps >= 200_000,
    );
    expect(recoveredWithinFiveSeconds).toBe(true);
  });

  it('stays at MIN_BITRATE_BPS on a 50 kbps line without crashes or NaN', (): void => {
    const endlessPoints = runSimulation({
      durationMs: 20_000,
      line: { capacityBps: 50_000, fixedDelayMs: 20, maxQueueMs: Number.POSITIVE_INFINITY },
    });
    const boundedPoints = runSimulation({
      durationMs: 20_000,
      line: { capacityBps: 50_000, fixedDelayMs: 20, maxQueueMs: 160 },
    });

    for (const points of [endlessPoints, boundedPoints]) {
      for (const point of points) {
        assertValidTarget(point.targetBps);
        if (point.timeMs >= 1_500) {
          expect(point.targetBps).toBe(MIN_BITRATE_BPS);
        }
      }
    }
  });

  it('stays at or above MIN_BITRATE_ON_LOSS_BPS under 15% random loss and climbs afterwards', (): void => {
    const lossEndsAtMs = 15_000;
    const points = runSimulation({
      durationMs: 55_000,
      line: { capacityBps: Number.POSITIVE_INFINITY, fixedDelayMs: 20, lossRate: 0.15, seed: 42 },
      onTick: (timeMs, sim): void => {
        if (timeMs === lossEndsAtMs) {
          sim.setLossRate(0);
        }
      },
    });

    const duringLoss = points.filter((point): boolean => point.timeMs <= lossEndsAtMs);
    for (const point of duringLoss) {
      expect(point.targetBps).toBeGreaterThanOrEqual(MIN_BITRATE_ON_LOSS_BPS);
    }

    const endOfLossTarget = duringLoss.at(-1)?.targetBps ?? START_BITRATE_BPS;
    const afterLossTarget = points.at(-1)?.targetBps ?? 0;
    expect(afterLossTarget).toBeGreaterThan(endOfLossTarget);
    expect(afterLossTarget).toBeGreaterThanOrEqual(400_000);
  });

  it('drops by 20% at most every 1.5 s above 10% loss and floors at MIN_BITRATE_ON_LOSS_BPS', (): void => {
    const controller = new BitrateController();
    let packetsSent = 0;
    let packetsReceived = 0;
    let packetsLost = 0;
    let bytesReceived = 0;

    // 10% loss (not > 10%) should not trigger loss-based drops.
    let target = controller.update({
      timestampMs: 0,
      sentAtMs: 0,
      packetsSent,
      packetsReceived,
      packetsLost,
      bytesReceived,
    });
    for (let timeMs = 200; timeMs <= 3_000; timeMs += 200) {
      packetsSent += 10;
      packetsReceived += 9;
      packetsLost += 1;
      bytesReceived += 9 * 640;
      target = controller.update({
        timestampMs: timeMs,
        sentAtMs: timeMs,
        packetsSent,
        packetsReceived,
        packetsLost,
        bytesReceived,
      });
    }
    expect(target).toBeGreaterThan(START_BITRATE_BPS);

    // 20% loss (> 10%) drops by ~20%, never twice inside 1.5 s, and floors at MIN_BITRATE_ON_LOSS_BPS.
    const dropTimes: number[] = [];
    let prevTarget = target;
    for (let timeMs = 3_200; timeMs <= 12_000; timeMs += 200) {
      packetsSent += 10;
      packetsReceived += 8;
      packetsLost += 2;
      bytesReceived += 8 * Math.round(prevTarget / 400);
      const next = controller.update({
        timestampMs: timeMs,
        sentAtMs: timeMs,
        packetsSent,
        packetsReceived,
        packetsLost,
        bytesReceived,
      });
      expect(next).toBeGreaterThanOrEqual(MIN_BITRATE_ON_LOSS_BPS);
      if (next < prevTarget) {
        dropTimes.push(timeMs);
        expect(next).toBeGreaterThanOrEqual(Math.floor(prevTarget * 0.79));
        expect(next).toBeLessThanOrEqual(Math.max(MIN_BITRATE_ON_LOSS_BPS, Math.ceil(prevTarget * 0.81)));
      }
      prevTarget = next;
    }

    expect(dropTimes.length).toBeGreaterThanOrEqual(2);
    for (const [index, timeMs] of dropTimes.entries()) {
      if (index > 0) {
        const previousDrop = dropTimes[index - 1] ?? 0;
        expect(timeMs - previousDrop).toBeGreaterThanOrEqual(1_500);
      }
    }
  });

  it('ignores older or repeated timestamps and restarts cleanly on falling received counters', (): void => {
    const sim = new LineSimulator({ capacityBps: Number.POSITIVE_INFINITY, fixedDelayMs: 20 });
    const controller = new BitrateController();

    let target = controller.update(sim.sample());
    for (let timeMs = 250; timeMs <= 2_500; timeMs += 250) {
      sim.advanceTo(timeMs, target);
      target = controller.update(sim.sample());
    }
    expect(target).toBeGreaterThan(300_000);

    const lastGoodSample = sim.sample();

    // Repeated timestamp must be ignored regardless of weird counters.
    const afterRepeated = controller.update({
      timestampMs: lastGoodSample.timestampMs,
      sentAtMs: lastGoodSample.sentAtMs,
      packetsSent: lastGoodSample.packetsSent,
      packetsReceived: 0,
      packetsLost: 0,
      bytesReceived: 0,
    });
    expect(afterRepeated).toBe(target);

    // Older timestamp must be ignored as well.
    const afterOlder = controller.update({
      timestampMs: lastGoodSample.timestampMs - 500,
      sentAtMs: lastGoodSample.sentAtMs,
      packetsSent: lastGoodSample.packetsSent,
      packetsReceived: 0,
      packetsLost: 0,
      bytesReceived: 0,
    });
    expect(afterOlder).toBe(target);

    // Next normal sample continues smoothly without a jump.
    sim.advanceTo(2_750, target);
    const nextNormal = controller.update(sim.sample());
    expect(nextNormal).toBeGreaterThanOrEqual(target);
    expect((nextNormal - target) / target).toBeLessThanOrEqual(0.05);
    target = nextNormal;

    // Falling received counters (e.g. receiver reset) restart measurement at the present target.
    const resetTarget = target;
    let resetPacketsSent = sim.sample().packetsSent + 12;
    let resetPacketsReceived = 10;
    let resetBytesReceived = 10 * Math.round(resetTarget / 400);
    expect(
      controller.update({
        timestampMs: 3_000,
        sentAtMs: 3_000,
        packetsSent: resetPacketsSent,
        packetsReceived: resetPacketsReceived,
        packetsLost: 0,
        bytesReceived: resetBytesReceived,
      }),
    ).toBe(resetTarget);

    // Holds present target while rebuilding >= 450 ms of new samples, then climbs smoothly.
    resetPacketsSent += 13;
    resetPacketsReceived += 13;
    resetBytesReceived += 13 * Math.round(resetTarget / 400);
    expect(
      controller.update({
        timestampMs: 3_250,
        sentAtMs: 3_250,
        packetsSent: resetPacketsSent,
        packetsReceived: resetPacketsReceived,
        packetsLost: 0,
        bytesReceived: resetBytesReceived,
      }),
    ).toBe(resetTarget);

    resetPacketsSent += 12;
    resetPacketsReceived += 12;
    resetBytesReceived += 12 * Math.round(resetTarget / 400);
    const resumedTarget = controller.update({
      timestampMs: 3_500,
      sentAtMs: 3_500,
      packetsSent: resetPacketsSent,
      packetsReceived: resetPacketsReceived,
      packetsLost: 0,
      bytesReceived: resetBytesReceived,
    });
    expect(resumedTarget).toBeGreaterThanOrEqual(resetTarget);
    expect((resumedTarget - resetTarget) / resetTarget).toBeLessThanOrEqual(0.05);

    // Falling bytesReceived alone must also restart cleanly without jumping down.
    const afterBytesDrop = controller.update({
      timestampMs: 3_750,
      sentAtMs: 3_750,
      packetsSent: resetPacketsSent + 13,
      packetsReceived: resetPacketsReceived + 13,
      packetsLost: 0,
      bytesReceived: 500,
    });
    expect(afterBytesDrop).toBe(resumedTarget);
  });

  it('climbs at the same speed for samples every 100 ms, 250 ms, 1 s and 2 s', (): void => {
    const line = { capacityBps: Number.POSITIVE_INFINITY, fixedDelayMs: 20 };
    const targets = [100, 250, 1_000, 2_000].map((stepMs): number => {
      return runSimulation({ durationMs: 4_000, stepMs, line }).at(-1)?.targetBps ?? 0;
    });

    for (const target of targets) {
      expect(target).toBeGreaterThan(330_000);
      expect(target).toBeLessThan(480_000);
    }
    expect(Math.min(...targets) / Math.max(...targets)).toBeGreaterThan(0.8);
  });

  it('counts at most 2 s of climbing after a long gap between samples', (): void => {
    const points = runSimulation({
      durationMs: 10_000,
      stepMs: 10_000,
      line: { capacityBps: Number.POSITIVE_INFINITY, fixedDelayMs: 20 },
    });

    expect(points.at(-1)?.targetBps).toBeGreaterThan(START_BITRATE_BPS);
    expect(points.at(-1)?.targetBps).toBeLessThanOrEqual(START_BITRATE_BPS * 1.3);
  });

  it('is back at a good rate soon after a short stall on a fast line', (): void => {
    const points = runSimulation({
      durationMs: 20_000,
      line: { capacityBps: Number.POSITIVE_INFINITY, fixedDelayMs: 20 },
      onTick: (timeMs, sim): void => {
        if (timeMs === 10_000) {
          sim.setCapacity(1);
        } else if (timeMs === 11_000) {
          sim.setCapacity(Number.POSITIVE_INFINITY);
        }
      },
    });

    expect(points.find((point): boolean => point.timeMs === 10_750)?.targetBps).toBe(MIN_BITRATE_BPS);
    expect(points.find((point): boolean => point.timeMs === 13_000)?.targetBps).toBeGreaterThanOrEqual(
      START_BITRATE_BPS,
    );
    expect(points.at(-1)?.targetBps).toBe(OPUS_BITRATE_BPS);
  });

  it('forgets a limit measured long ago when a fast line stalls for a moment', (): void => {
    const points = runSimulation({
      durationMs: 85_000,
      line: { capacityBps: Number.POSITIVE_INFINITY, fixedDelayMs: 20 },
      onTick: (timeMs, sim): void => {
        if (timeMs === 10_000) {
          sim.setCapacity(100_000);
        } else if (timeMs === 20_000 || timeMs === 81_000) {
          sim.setCapacity(Number.POSITIVE_INFINITY);
        } else if (timeMs === 80_000) {
          sim.setCapacity(1);
        }
      },
    });
    const targetAt = (timeMs: number): number | undefined => {
      return points.find((point): boolean => point.timeMs === timeMs)?.targetBps;
    };

    expect(targetAt(79_750)).toBe(OPUS_BITRATE_BPS);
    expect(targetAt(80_750)).toBe(MIN_BITRATE_BPS);
    expect(targetAt(83_000)).toBeGreaterThanOrEqual(START_BITRATE_BPS);
  });

  it('settles just below a line that drops to 100 kbps', (): void => {
    const points = runSimulation({
      durationMs: 30_000,
      line: { capacityBps: Number.POSITIVE_INFINITY, fixedDelayMs: 20 },
      onTick: (timeMs, sim): void => {
        if (timeMs === 10_000) {
          sim.setCapacity(100_000);
        }
      },
    });

    const settled = points.filter((point): boolean => point.timeMs >= 20_000);
    for (const point of settled) {
      expect(point.targetBps).toBeLessThanOrEqual(125_000);
      expect(point.queueDelayMs).toBeLessThan(500);
    }
  });

  it('caps target at 100 kbps from 1.5 s after drop until drained across 12 sub-interval drop times', (): void => {
    for (let dropAtMs = 10_000; dropAtMs <= 10_990; dropAtMs += 90) {
      const points = runSimulation({
        durationMs: 45_000,
        line: { capacityBps: Number.POSITIVE_INFINITY, fixedDelayMs: 20, maxQueueMs: Number.POSITIVE_INFINITY },
        onStep: (ms, sim): void => {
          if (ms === dropAtMs) {
            sim.setCapacity(100_000);
          }
        },
      });

      expect(points.find((point): boolean => point.timeMs === 10_000)?.targetBps).toBe(OPUS_BITRATE_BPS);

      const drained = points.find((point): boolean => point.timeMs >= dropAtMs + 1_500 && point.queueDelayMs < 20);
      expect(drained).toBeDefined();

      const drainingWindow = points.filter(
        (point): boolean => point.timeMs >= dropAtMs + 1_500 && point.timeMs <= (drained?.timeMs ?? 0),
      );
      expect(drainingWindow.length).toBeGreaterThan(0);
      for (const point of drainingWindow) {
        expect(point.targetBps).toBeLessThanOrEqual(100_000);
      }

      const settledWindow = points.filter((point): boolean => point.timeMs >= dropAtMs + 15_000);
      expect(settledWindow.length).toBeGreaterThan(0);
      for (const point of settledWindow) {
        expect(point.queueDelayMs).toBeLessThan(500);
      }
    }
  });

  it('clears queue under 150 ms within 10 s after dropping to 160 kbps across 12 drop times', (): void => {
    for (let dropAtMs = 10_000; dropAtMs <= 10_990; dropAtMs += 90) {
      const points = runSimulation({
        durationMs: 26_000,
        line: { capacityBps: Number.POSITIVE_INFINITY, fixedDelayMs: 20, maxQueueMs: Number.POSITIVE_INFINITY },
        onStep: (ms, sim): void => {
          if (ms === dropAtMs) {
            sim.setCapacity(160_000);
          }
        },
      });

      expect(points.find((point): boolean => point.timeMs === 10_000)?.targetBps).toBe(OPUS_BITRATE_BPS);

      const afterTenSeconds = points.filter(
        (point): boolean => point.timeMs >= dropAtMs + 10_000 && point.timeMs <= dropAtMs + 15_000,
      );
      expect(afterTenSeconds.length).toBeGreaterThan(0);
      for (const point of afterTenSeconds) {
        expect(point.queueDelayMs).toBeLessThan(150);
      }
    }
  });

  it('never drops and reaches OPUS_BITRATE_BPS when 150 empty packets/s are added for 1 s every 5 s', (): void => {
    const points = runSimulation({
      durationMs: 20_000,
      line: { capacityBps: Number.POSITIVE_INFINITY, fixedDelayMs: 100 },
      onStep: (ms, sim): void => {
        const cycleMs = (ms - 1) % 5_000;
        sim.setExtraPacketsPerSecond(cycleMs < 1_000 ? 150 : 0);
      },
    });

    for (const [index, point] of points.entries()) {
      if (index > 0) {
        const prev = points[index - 1];
        if (prev !== undefined) {
          expect(point.targetBps).toBeGreaterThanOrEqual(prev.targetBps);
        }
      }
    }
    expect(points.at(-1)?.targetBps).toBe(OPUS_BITRATE_BPS);
    expect(points.at(-1)?.sample.packetsSent).toBeGreaterThan(1_500);
  });

  it('finds the limit of a line that gets 2 s longer and drops to 390 kbps with one short dip', (): void => {
    const changeAtMs = 10_000;
    const points = runSimulation({
      durationMs: 45_000,
      line: { capacityBps: Number.POSITIVE_INFINITY, fixedDelayMs: 20, maxQueueMs: Number.POSITIVE_INFINITY },
      onTick: (timeMs, sim): void => {
        if (timeMs === changeAtMs) {
          sim.setFixedDelay(2_020);
          sim.setCapacity(390_000);
        }
      },
    });

    // The stall says nothing about the capacity, so the target has to run into the limit once to find it.
    for (const point of points.filter((candidate): boolean => candidate.timeMs >= changeAtMs + 5_000)) {
      expect(point.targetBps).toBeGreaterThanOrEqual(220_000);
    }
    const settledWindow = points.filter(
      (point): boolean => point.timeMs >= changeAtMs + 16_000 && point.timeMs <= changeAtMs + 34_000,
    );
    expect(settledWindow.length).toBeGreaterThan(0);
    for (const point of settledWindow) {
      expect(point.targetBps).toBeGreaterThanOrEqual(280_000);
      expect(point.queueDelayMs).toBeLessThan(150);
    }
  });

  it('never drops at the start of a fast line with a fixed delay of 100 to 400 ms', (): void => {
    for (const fixedDelayMs of [100, 130, 160, 190, 220, 249, 250, 300, 400]) {
      const points = runSimulation({
        durationMs: 12_000,
        line: { capacityBps: Number.POSITIVE_INFINITY, fixedDelayMs },
      });

      expect(Math.min(...points.map((point): number => point.targetBps))).toBe(START_BITRATE_BPS);
      expect(points.at(-1)?.targetBps).toBe(OPUS_BITRATE_BPS);
    }
  });

  it('gets below a slow line that drops packets instead of queueing them', (): void => {
    const slowDownMs = 10_000;
    const points = runSimulation({
      durationMs: 30_000,
      line: { capacityBps: Number.POSITIVE_INFINITY, fixedDelayMs: 20, maxQueueMs: 60 },
      onTick: (timeMs, sim): void => {
        if (timeMs === slowDownMs) {
          sim.setCapacity(90_000);
        }
      },
    });

    // A queue of 60 ms never looks like a delay, so only the lost packets show that the line is full.
    const settledWindow = points.filter((point): boolean => point.timeMs >= slowDownMs + 6_000);
    const belowCapacity = settledWindow.filter((point): boolean => point.targetBps <= 90_000);
    expect(settledWindow.length).toBeGreaterThan(0);
    expect(belowCapacity.length / settledWindow.length).toBeGreaterThan(0.8);
  });

  it('keeps reacting to loss and climbs again after the receiver clock jumped back', (): void => {
    const lossStartMs = 8_000;
    const clockJumpMs = 9_000;
    const lossEndMs = 14_000;
    const points = runSimulation({
      durationMs: 55_000,
      line: { capacityBps: Number.POSITIVE_INFINITY, fixedDelayMs: 20, initialClockOffsetMs: 10_000_000 },
      onTick: (timeMs, sim): void => {
        if (timeMs === lossStartMs) {
          sim.setLossRate(0.25);
        }
        if (timeMs === clockJumpMs) {
          sim.shiftReceiverClock(-3_600_000);
        }
        if (timeMs === lossEndMs) {
          sim.setLossRate(0);
        }
      },
    });

    const beforeJump = points.find((point): boolean => point.timeMs === clockJumpMs)?.targetBps ?? 0;
    const atLossEnd = points.find((point): boolean => point.timeMs === lossEndMs)?.targetBps ?? 0;
    expect(beforeJump).toBeGreaterThan(300_000);
    expect(atLossEnd).toBeLessThan(beforeJump * 0.8);
    expect(points.at(-1)?.targetBps).toBe(OPUS_BITRATE_BPS);
  });

  it('never drops and reaches OPUS_BITRATE_BPS when report lateness varies from 0 to 200 ms', (): void => {
    const latenessSchedule = [0, 200, 35, 185, 70, 150, 15, 200, 0, 110, 50, 195];
    const sim = new LineSimulator({ capacityBps: Number.POSITIVE_INFINITY, fixedDelayMs: 20 });
    const controller = new BitrateController();
    const targets: number[] = [];

    sim.setReportLateness(latenessSchedule[0] ?? 0);
    let target = controller.update(sim.sample());
    assertValidTarget(target);
    targets.push(target);

    for (let step = 1; step * REPORT_INTERVAL_MS <= 10_000; step += 1) {
      sim.advanceTo(step * REPORT_INTERVAL_MS, target);
      sim.setReportLateness(latenessSchedule[step % latenessSchedule.length] ?? 0);
      target = controller.update(sim.sample());
      assertValidTarget(target);
      expect(target).toBeGreaterThanOrEqual(targets.at(-1) ?? START_BITRATE_BPS);
      targets.push(target);
    }

    expect(targets.at(-1)).toBe(OPUS_BITRATE_BPS);
  });

  it('keeps the target steady while no track is sent for 3 s and does not drop when sending resumes', (): void => {
    const sim = new LineSimulator({ capacityBps: Number.POSITIVE_INFINITY, fixedDelayMs: 20 });
    const controller = new BitrateController();

    let target = controller.update(sim.sample());
    for (let timeMs = 250; timeMs <= 3_000; timeMs += 250) {
      sim.advanceTo(timeMs, target);
      target = controller.update(sim.sample());
      assertValidTarget(target);
    }
    expect(target).toBeGreaterThan(START_BITRATE_BPS);
    expect(target).toBeLessThan(OPUS_BITRATE_BPS);

    const targetBeforePause = target;
    sim.setSending(false);
    for (let timeMs = 3_250; timeMs <= 6_000; timeMs += 250) {
      sim.advanceTo(timeMs, target);
      target = controller.update(sim.sample());
      assertValidTarget(target);
      expect(target).toBe(targetBeforePause);
    }

    sim.setSending(true);
    for (let timeMs = 6_250; timeMs <= 12_000; timeMs += 250) {
      sim.advanceTo(timeMs, target);
      const next = controller.update(sim.sample());
      assertValidTarget(next);
      expect(next).toBeGreaterThanOrEqual(target);
      target = next;
    }

    expect(target).toBe(OPUS_BITRATE_BPS);
  });

  it('handles receiver clock jumps back and forward by 1 hour without a jump and climbs within 2 s', (): void => {
    const oneHourMs = 3_600_000;
    const sim = new LineSimulator({
      capacityBps: Number.POSITIVE_INFINITY,
      fixedDelayMs: 20,
      initialClockOffsetMs: 10_000_000,
    });
    const controller = new BitrateController();

    let target = controller.update(sim.sample());
    for (let timeMs = 250; timeMs <= 1_000; timeMs += 250) {
      sim.advanceTo(timeMs, target);
      target = controller.update(sim.sample());
      assertValidTarget(target);
    }
    const targetBeforeBackJump = target;
    expect(targetBeforeBackJump).toBeGreaterThan(START_BITRATE_BPS);
    expect(targetBeforeBackJump).toBeLessThan(OPUS_BITRATE_BPS);

    sim.shiftReceiverClock(-oneHourMs);
    sim.advanceTo(1_250, target);
    target = controller.update(sim.sample());
    expect(target).toBe(targetBeforeBackJump);

    for (let timeMs = 1_500; timeMs <= 3_000; timeMs += 250) {
      sim.advanceTo(timeMs, target);
      const next = controller.update(sim.sample());
      assertValidTarget(next);
      expect(next).toBeGreaterThanOrEqual(target);
      expect((next - target) / target).toBeLessThanOrEqual(0.05);
      target = next;
    }
    expect(target).toBeGreaterThan(targetBeforeBackJump);

    const targetBeforeForwardJump = target;
    expect(targetBeforeForwardJump).toBeLessThan(OPUS_BITRATE_BPS);

    sim.shiftReceiverClock(oneHourMs);
    sim.advanceTo(3_250, target);
    const targetRightAfterForwardJump = controller.update(sim.sample());
    assertValidTarget(targetRightAfterForwardJump);
    expect(targetRightAfterForwardJump).toBeGreaterThanOrEqual(targetBeforeForwardJump);
    // Even if the jump counts as a single step, the 2 s step cap bounds growth to at most ~30%.
    expect(targetRightAfterForwardJump).toBeLessThanOrEqual(Math.min(OPUS_BITRATE_BPS, targetBeforeForwardJump * 1.3));
    target = targetRightAfterForwardJump;

    for (let timeMs = 3_500; timeMs <= 5_250; timeMs += 250) {
      sim.advanceTo(timeMs, target);
      const next = controller.update(sim.sample());
      assertValidTarget(next);
      expect(next).toBeGreaterThanOrEqual(target);
      expect((next - target) / target).toBeLessThanOrEqual(0.05);
      target = next;
    }
    expect(target).toBeGreaterThan(targetRightAfterForwardJump);
  });

  it('ignores 10_000 samples 1 ms apart and handles the next normal sample', (): void => {
    const sim = new LineSimulator({ capacityBps: Number.POSITIVE_INFINITY, fixedDelayMs: 20 });
    const controller = new BitrateController();

    let target = controller.update(sim.sample());
    for (let timeMs = 250; timeMs <= 1_000; timeMs += 250) {
      sim.advanceTo(timeMs, target);
      target = controller.update(sim.sample());
      assertValidTarget(target);
    }
    const targetBeforeBurst = target;
    expect(targetBeforeBurst).toBeGreaterThan(START_BITRATE_BPS);
    expect(targetBeforeBurst).toBeLessThan(OPUS_BITRATE_BPS);

    // Step 1 ms at a time within < 50 ms of the last accepted sample so all 10_000 samples are filtered.
    const base = sim.sample();
    let offset = 0;
    let direction = 1;
    for (let count = 0; count < 10_000; count += 1) {
      if (offset >= 40) {
        direction = -1;
      } else if (offset <= 1) {
        direction = 1;
      }
      offset += direction;
      const result = controller.update({
        timestampMs: base.timestampMs + offset,
        sentAtMs: base.sentAtMs + offset,
        packetsSent: base.packetsSent,
        packetsReceived: base.packetsReceived,
        packetsLost: base.packetsLost,
        bytesReceived: base.bytesReceived,
      });
      expect(result).toBe(targetBeforeBurst);
    }

    sim.advanceTo(1_250, targetBeforeBurst);
    const afterBurst = controller.update(sim.sample());
    assertValidTarget(afterBurst);
    expect(afterBurst).toBeGreaterThan(targetBeforeBurst);
    expect((afterBurst - targetBeforeBurst) / targetBeforeBurst).toBeLessThanOrEqual(0.05);
  });

  it('notices a slowdown to 200 kbps within 2 s after a 10 s gap between samples', (): void => {
    const sim = new LineSimulator({
      capacityBps: Number.POSITIVE_INFINITY,
      fixedDelayMs: 20,
      maxQueueMs: Number.POSITIVE_INFINITY,
    });
    const controller = new BitrateController();

    let target = controller.update(sim.sample());
    for (let timeMs = 250; timeMs <= 10_000; timeMs += 250) {
      sim.advanceTo(timeMs, target);
      target = controller.update(sim.sample());
      assertValidTarget(target);
    }
    expect(target).toBe(OPUS_BITRATE_BPS);

    sim.setCapacity(200_000);
    sim.advanceTo(20_000, target);
    target = controller.update(sim.sample());
    assertValidTarget(target);

    const targetsWithinTwoSeconds: number[] = [target];
    for (let timeMs = 20_250; timeMs <= 22_000; timeMs += 250) {
      sim.advanceTo(timeMs, target);
      target = controller.update(sim.sample());
      assertValidTarget(target);
      targetsWithinTwoSeconds.push(target);
    }

    expect(targetsWithinTwoSeconds.some((value): boolean => value < 200_000)).toBe(true);
    expect(targetsWithinTwoSeconds.at(-1)).toBeLessThan(200_000);
  });

  it('restarts without a jump when counters fall during a drain and climbs again afterwards', (): void => {
    // Part 1: receiver counters fall during a drain while packetsSent keeps advancing.
    const sim1 = new LineSimulator({
      capacityBps: Number.POSITIVE_INFINITY,
      fixedDelayMs: 20,
      maxQueueMs: Number.POSITIVE_INFINITY,
    });
    const controller1 = new BitrateController();
    let time1Ms: number;
    let target1 = controller1.update(sim1.sample());
    for (time1Ms = 250; time1Ms <= 8_000; time1Ms += 250) {
      sim1.advanceTo(time1Ms, target1);
      target1 = controller1.update(sim1.sample());
    }
    expect(target1).toBe(OPUS_BITRATE_BPS);

    sim1.setCapacity(250_000);
    while (target1 >= 200_000 && time1Ms < 12_000) {
      time1Ms += 250;
      sim1.advanceTo(time1Ms, target1);
      target1 = controller1.update(sim1.sample());
    }
    expect(target1).toBeLessThan(200_000);

    const drainTarget1 = target1;
    let sent1 = sim1.sample().packetsSent + 12;
    let received1 = 10;
    let bytes1 = received1 * Math.round(drainTarget1 / 400);
    time1Ms += 250;
    expect(
      controller1.update({
        timestampMs: time1Ms,
        sentAtMs: time1Ms,
        packetsSent: sent1,
        packetsReceived: received1,
        packetsLost: 0,
        bytesReceived: bytes1,
      }),
    ).toBe(drainTarget1);

    for (let step = 1; step <= 40; step += 1) {
      time1Ms += 250;
      const added = step % 2 === 1 ? 13 : 12;
      sent1 += added;
      received1 += added;
      bytes1 += added * Math.round(target1 / 400);
      target1 = controller1.update({
        timestampMs: time1Ms,
        sentAtMs: time1Ms,
        packetsSent: sent1,
        packetsReceived: received1,
        packetsLost: 0,
        bytesReceived: bytes1,
      });
      assertValidTarget(target1);
      expect(target1).toBeGreaterThanOrEqual(drainTarget1);
    }
    expect(target1).toBeGreaterThan(drainTarget1);

    // Part 2: both packetsSent and received counters fall during a drain.
    const sim2 = new LineSimulator({
      capacityBps: Number.POSITIVE_INFINITY,
      fixedDelayMs: 20,
      maxQueueMs: Number.POSITIVE_INFINITY,
    });
    const controller2 = new BitrateController();
    let time2Ms: number;
    let target2 = controller2.update(sim2.sample());
    for (time2Ms = 250; time2Ms <= 8_000; time2Ms += 250) {
      sim2.advanceTo(time2Ms, target2);
      target2 = controller2.update(sim2.sample());
    }

    sim2.setCapacity(250_000);
    while (target2 >= 200_000 && time2Ms < 12_000) {
      time2Ms += 250;
      sim2.advanceTo(time2Ms, target2);
      target2 = controller2.update(sim2.sample());
    }
    expect(target2).toBeLessThan(200_000);

    const drainTarget2 = target2;
    let sent2 = 12;
    let received2 = 11;
    let bytes2 = received2 * Math.round(drainTarget2 / 400);
    time2Ms += 250;
    expect(
      controller2.update({
        timestampMs: time2Ms,
        sentAtMs: time2Ms,
        packetsSent: sent2,
        packetsReceived: received2,
        packetsLost: 0,
        bytesReceived: bytes2,
      }),
    ).toBe(drainTarget2);

    for (let step = 1; step <= 40; step += 1) {
      time2Ms += 250;
      const added = step % 2 === 1 ? 13 : 12;
      sent2 += added;
      received2 += added;
      bytes2 += added * Math.round(target2 / 400);
      target2 = controller2.update({
        timestampMs: time2Ms,
        sentAtMs: time2Ms,
        packetsSent: sent2,
        packetsReceived: received2,
        packetsLost: 0,
        bytesReceived: bytes2,
      });
      assertValidTarget(target2);
      expect(target2).toBeGreaterThanOrEqual(drainTarget2);
    }
    expect(target2).toBeGreaterThan(drainTarget2);
  });

  it('keeps the target through a pause of the sender, whenever it starts and however long the line is', (): void => {
    for (const fixedDelayMs of [20, 150, 300, 600]) {
      for (let phaseMs = 0; phaseMs < REPORT_INTERVAL_MS; phaseMs += 30) {
        const points = runSimulation({
          durationMs: 18_000,
          line: { capacityBps: Number.POSITIVE_INFINITY, fixedDelayMs },
          onStep: (ms, sim): void => {
            if (ms === 10_001 + phaseMs) {
              sim.setSending(false);
            }
            if (ms === 13_001 + 2 * phaseMs) {
              sim.setSending(true);
            }
          },
        });

        for (const [index, point] of points.entries()) {
          expect(point.targetBps).toBeGreaterThanOrEqual(points[index - 1]?.targetBps ?? START_BITRATE_BPS);
        }
        expect(points.at(-1)?.targetBps).toBe(OPUS_BITRATE_BPS);
      }
    }
  });

  it('notices a slow line after a pause of the sender', (): void => {
    const points = runSimulation({
      durationMs: 25_000,
      line: { capacityBps: Number.POSITIVE_INFINITY, fixedDelayMs: 100, maxQueueMs: Number.POSITIVE_INFINITY },
      onTick: (timeMs, sim): void => {
        if (timeMs === 10_250) {
          sim.setSending(false);
        }
        if (timeMs === 12_250) {
          sim.setCapacity(200_000);
          sim.setSending(true);
        }
      },
    });

    const afterPause = points.filter((point): boolean => point.timeMs >= 14_500);
    expect(afterPause.length).toBeGreaterThan(0);
    for (const point of afterPause) {
      expect(point.targetBps).toBeLessThan(230_000);
    }
  });

  it('holds START_BITRATE_BPS as long as packets are sent but none arrives', (): void => {
    const points = runSimulation({
      durationMs: 12_000,
      line: { capacityBps: Number.POSITIVE_INFINITY, fixedDelayMs: 5_000 },
    });

    for (const point of points.filter((candidate): boolean => candidate.timeMs < 5_000)) {
      expect(point.targetBps).toBe(START_BITRATE_BPS);
    }
    expect(points.at(-1)?.targetBps).toBeGreaterThan(START_BITRATE_BPS);
  });

  it('leaves at least 1.5 s between two drops when nearly half of the packets are lost', (): void => {
    const points = runSimulation({
      durationMs: 14_000,
      line: { capacityBps: Number.POSITIVE_INFINITY, fixedDelayMs: 20, lossRate: 0.45 },
    });

    const dropTimes = points
      .filter((point, index): boolean => point.targetBps < (points[index - 1]?.targetBps ?? 0))
      .map((point): number => point.timeMs);
    expect(dropTimes.length).toBeGreaterThan(1);
    for (const [index, dropTime] of dropTimes.entries()) {
      if (index > 0) {
        expect(dropTime - (dropTimes[index - 1] ?? 0)).toBeGreaterThanOrEqual(1_500);
      }
    }
  });

  it('does not come back faster than before when a slow line stalls', (): void => {
    const points = runSimulation({
      durationMs: 34_000,
      line: { capacityBps: Number.POSITIVE_INFINITY, fixedDelayMs: 20, maxQueueMs: Number.POSITIVE_INFINITY },
      onTick: (timeMs, sim): void => {
        if (timeMs === 10_000 || timeMs === 29_000) {
          sim.setCapacity(100_000);
        }
        if (timeMs === 28_000) {
          sim.setCapacity(1);
        }
      },
    });

    const before = points.find((point): boolean => point.timeMs === 28_000)?.targetBps ?? 0;
    expect(before).toBeLessThan(110_000);
    const afterStall = points.filter((point): boolean => point.timeMs > 29_000);
    expect(afterStall.some((point): boolean => point.targetBps > MIN_BITRATE_BPS)).toBe(true);
    for (const point of afterStall) {
      expect(point.targetBps).toBeLessThan(130_000);
    }
  });

  it('climbs quickly again 20 s after a loss even if the receiver clock went back meanwhile', (): void => {
    const points = runSimulation({
      durationMs: 45_000,
      line: { capacityBps: Number.POSITIVE_INFINITY, fixedDelayMs: 20, initialClockOffsetMs: 10_000_000 },
      onTick: (timeMs, sim): void => {
        if (timeMs === 8_000) {
          sim.setLossRate(0.25);
        }
        if (timeMs === 11_000) {
          sim.setLossRate(0);
        }
        if (timeMs === 13_000) {
          sim.shiftReceiverClock(-3_600_000);
        }
      },
    });

    expect(points.find((point): boolean => point.timeMs === 13_000)?.targetBps).toBeLessThan(OPUS_BITRATE_BPS * 0.8);
    expect(points.at(-1)?.targetBps).toBe(OPUS_BITRATE_BPS);
  });

  it('does not drop when the first report comes while packets are already on their way', (): void => {
    for (const fixedDelayMs of [50, 150, 300, 600]) {
      const sim = new LineSimulator({ capacityBps: Number.POSITIVE_INFINITY, fixedDelayMs });
      const controller = new BitrateController();
      let target = START_BITRATE_BPS;
      for (let timeMs = 1_000; timeMs <= 12_000; timeMs += 250) {
        sim.advanceTo(timeMs, target);
        const next = controller.update(sim.sample());
        expect(next).toBeGreaterThanOrEqual(target);
        target = next;
      }
      expect(target).toBe(OPUS_BITRATE_BPS);
    }
  });

  it('does not take reports that were held up and then come all at once for a stall', (): void => {
    const sim = new LineSimulator({ capacityBps: Number.POSITIVE_INFINITY, fixedDelayMs: 20 });
    const controller = new BitrateController();
    let target = controller.update(sim.sample());
    for (let timeMs = 250; timeMs <= 14_000; timeMs += 250) {
      sim.advanceTo(timeMs, target);
      // The way back is stuck from 6 s to 7.3 s, so these reports are all processed at 7.3 s.
      sim.setReportLateness(timeMs >= 6_000 && timeMs < 7_300 ? 7_300 - timeMs : 0);
      const next = controller.update(sim.sample());
      expect(next).toBeGreaterThanOrEqual(target);
      target = next;
    }
    expect(target).toBe(OPUS_BITRATE_BPS);
  });

  it('cuts again during a drain even if the receiver clock went back', (): void => {
    const points = runSimulation({
      durationMs: 30_000,
      line: {
        capacityBps: Number.POSITIVE_INFINITY,
        fixedDelayMs: 20,
        maxQueueMs: Number.POSITIVE_INFINITY,
        initialClockOffsetMs: 10_000_000,
      },
      onTick: (timeMs, sim): void => {
        if (timeMs === 10_000) {
          sim.setCapacity(400_000);
        }
        if (timeMs === 11_500) {
          sim.setCapacity(90_000);
        }
        if (timeMs === 11_750) {
          sim.shiftReceiverClock(-3_600_000);
        }
      },
    });

    const settledWindow = points.filter((point): boolean => point.timeMs >= 22_000);
    expect(settledWindow.length).toBeGreaterThan(0);
    for (const point of settledWindow) {
      expect(point.queueDelayMs).toBeLessThan(500);
    }
  });

  it('does not go back to an old limit when the line starts to drop packets during a drain', (): void => {
    const points = runSimulation({
      durationMs: 16_000,
      line: { capacityBps: Number.POSITIVE_INFINITY, fixedDelayMs: 20, maxQueueMs: 220 },
      onTick: (timeMs, sim): void => {
        if (timeMs === 10_000) {
          sim.setCapacity(400_000);
        }
        if (timeMs === 11_250) {
          sim.setCapacity(90_000);
        }
      },
    });

    for (const point of points.filter((candidate): boolean => candidate.timeMs >= 12_500)) {
      expect(point.targetBps).toBeLessThan(200_000);
    }
  });

  it('ignores a sample that is exactly 5 s older', (): void => {
    const sim = new LineSimulator({ capacityBps: 90_000, fixedDelayMs: 20, maxQueueMs: 60 });
    const controller = new BitrateController();
    let target = controller.update(sim.sample());
    for (let timeMs = 250; timeMs <= 6_000; timeMs += 250) {
      sim.advanceTo(timeMs, target);
      target = controller.update(sim.sample());
    }
    const last = sim.sample();
    expect(controller.update({ ...last, timestampMs: last.timestampMs - 5_000 })).toBe(target);
    sim.advanceTo(6_250, target);
    const reference = new BitrateController();
    const replay = new LineSimulator({ capacityBps: 90_000, fixedDelayMs: 20, maxQueueMs: 60 });
    let expected = reference.update(replay.sample());
    for (let timeMs = 250; timeMs <= 6_250; timeMs += 250) {
      replay.advanceTo(timeMs, expected);
      expected = reference.update(replay.sample());
    }
    expect(controller.update(sim.sample())).toBe(expected);
  });

  it('stays below a slow line while its queue drains even if reports are held up meanwhile', (): void => {
    for (const heldFromMs of [10_500, 11_000, 12_000, 13_000]) {
      const heldUntilMs = heldFromMs + 1_300;
      const points = runSimulation({
        durationMs: 40_000,
        line: { capacityBps: Number.POSITIVE_INFINITY, fixedDelayMs: 20, maxQueueMs: Number.POSITIVE_INFINITY },
        onTick: (timeMs, sim): void => {
          if (timeMs === 10_000) {
            sim.setCapacity(100_000);
          }
          sim.setReportLateness(timeMs >= heldFromMs && timeMs < heldUntilMs ? heldUntilMs - timeMs : 0);
        },
      });

      const drained = points.find((point): boolean => point.timeMs >= 11_500 && point.queueDelayMs < 20);
      expect(drained).toBeDefined();
      for (const point of points.filter(
        (candidate): boolean => candidate.timeMs >= 11_500 && candidate.timeMs <= (drained?.timeMs ?? 0),
      )) {
        expect(point.targetBps).toBeLessThanOrEqual(100_000);
      }
    }
  });

  it('comes back to at least 200 kbps within 3 s after a dropout of 1 s, whenever it starts', (): void => {
    for (let phaseMs = 0; phaseMs < REPORT_INTERVAL_MS; phaseMs += 40) {
      const startMs = 10_000 + phaseMs;
      const points = runSimulation({
        durationMs: 14_000,
        line: { capacityBps: Number.POSITIVE_INFINITY, fixedDelayMs: 20 },
        onStep: (ms, sim): void => {
          if (ms === startMs) {
            sim.setFixedDelay(1_020);
          }
          // The packets of the dropout arrive after newer ones, so for a moment they look lost.
          if (ms === startMs + 1_000) {
            sim.setFixedDelay(20);
          }
        },
      });

      expect(points.at(-1)?.targetBps).toBeGreaterThanOrEqual(200_000);
    }
  });

  it('resumes at the target from before when a lossy line stalls and gets longer', (): void => {
    const stallMs = 18_000;
    const points = runSimulation({
      durationMs: 21_000,
      line: { capacityBps: Number.POSITIVE_INFINITY, fixedDelayMs: 20 },
      onTick: (timeMs, sim): void => {
        if (timeMs === 6_000) {
          sim.setLossRate(0.25);
        }
        if (timeMs === stallMs) {
          sim.setLossRate(0);
          sim.setFixedDelay(1_020);
        }
      },
    });

    const before = points.find((point): boolean => point.timeMs === stallMs)?.targetBps ?? 0;
    expect(before).toBeLessThan(160_000);
    const afterStall = points.filter((point): boolean => point.timeMs > stallMs);
    expect(afterStall.some((point): boolean => point.targetBps === MIN_BITRATE_BPS)).toBe(true);
    expect(points.at(-1)?.targetBps).toBeGreaterThan(MIN_BITRATE_BPS);
    for (const point of afterStall) {
      expect(point.targetBps).toBeLessThan(START_BITRATE_BPS * 0.8);
    }
  });
});
