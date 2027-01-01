export type PlaybackStatsType = {
  bitrateKbps: number;
  packetsLost: number;
  jitterMs: number;
  /** Average jitter-buffer delay — the playout latency the buffer adds, in milliseconds. */
  jitterBufferMs: number;
};

export type InboundAudioStatsType = {
  bytesReceived: number;
  packetsReceived: number;
  packetsLost: number;
  jitter: number;
  jitterBufferDelay: number;
  jitterBufferEmittedCount: number;
  timestamp: number;
};

function numberField(record: Record<string, unknown>, key: string): number {
  const value = record[key];
  return typeof value === 'number' ? value : 0;
}

/** Narrows one raw getStats entry to an inbound audio report, or null if it is something else. */
function asInboundAudio(value: unknown): InboundAudioStatsType | null {
  if (typeof value !== 'object' || value === null) {
    return null;
  }
  const record = value as Record<string, unknown>;
  if (record['type'] !== 'inbound-rtp' || record['kind'] !== 'audio') {
    return null;
  }
  return {
    bytesReceived: numberField(record, 'bytesReceived'),
    packetsReceived: numberField(record, 'packetsReceived'),
    packetsLost: numberField(record, 'packetsLost'),
    jitter: numberField(record, 'jitter'),
    jitterBufferDelay: numberField(record, 'jitterBufferDelay'),
    jitterBufferEmittedCount: numberField(record, 'jitterBufferEmittedCount'),
    timestamp: numberField(record, 'timestamp'),
  };
}

/**
 * Reads one inbound-audio report from `pc.getStats()`, or null if there is none yet. The single
 * source of inbound-audio stats: both the stats poller and the player's post-resume byte check
 * read through this, so "how much audio has arrived" is measured one way everywhere.
 */
export async function readInboundAudio(pc: RTCPeerConnection): Promise<InboundAudioStatsType | null> {
  const report = await pc.getStats();
  const candidates: InboundAudioStatsType[] = [];
  report.forEach((value: unknown): void => {
    const parsed = asInboundAudio(value);
    if (parsed !== null) {
      candidates.push(parsed);
    }
  });
  return candidates[0] ?? null;
}

/**
 * Polls `pc.getStats()` for the inbound audio track and reports bitrate, packet loss, jitter
 * and jitter-buffer latency once per `intervalMs`. Returns a function that stops polling.
 */
export function createStatsPoller(
  pc: RTCPeerConnection,
  onStats: (stats: PlaybackStatsType) => void,
  intervalMs = 1000,
): () => void {
  let lastBytes = 0;
  let lastTimestamp = 0;
  let stopped = false;

  const poll = async (): Promise<void> => {
    const inbound = await readInboundAudio(pc);
    // A read that resolves after the poller was stopped reports nothing.
    if (stopped || inbound === null) {
      return;
    }

    const deltaMs = inbound.timestamp - lastTimestamp;
    const deltaBytes = inbound.bytesReceived - lastBytes;
    const bitrateKbps = lastTimestamp > 0 && deltaMs > 0 ? Math.round((deltaBytes * 8) / deltaMs) : 0;
    lastBytes = inbound.bytesReceived;
    lastTimestamp = inbound.timestamp;

    const jitterBufferMs =
      inbound.jitterBufferEmittedCount > 0
        ? Math.round((inbound.jitterBufferDelay / inbound.jitterBufferEmittedCount) * 1000)
        : 0;

    onStats({
      bitrateKbps,
      packetsLost: inbound.packetsLost,
      jitterMs: Math.round(inbound.jitter * 1000),
      jitterBufferMs,
    });
  };

  const timer = setInterval((): void => {
    // A failed getStats() must not surface as an unhandled rejection; skip this tick quietly.
    void poll().catch((): void => undefined);
  }, intervalMs);

  return (): void => {
    stopped = true;
    clearInterval(timer);
  };
}
