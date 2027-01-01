import { PLAYBACK_REPORT_CHANNEL } from '@airsong/protocol';
import { describe, expect, it, vi, type Mock } from 'vitest';

import { MIN_BITRATE_BPS, START_BITRATE_BPS } from '../src/bitrate_controller.js';
import { OPUS_BITRATE_BPS } from '../src/opus.js';
import { SenderSession } from '../src/sender_session.js';
import {
  type EncodingParametersType,
  type PeerConnectionType,
  type RtpSenderType,
  type SendParametersType,
  type TransceiverType,
} from '../src/webrtc_types.js';

const OFFER_SDP = [
  'v=0',
  'o=- 100 2 IN IP4 127.0.0.1',
  's=-',
  't=0 0',
  'm=audio 9 UDP/TLS/RTP/SAVPF 111',
  'a=rtpmap:111 opus/48000/2',
  'a=fmtp:111 minptime=10;useinbandfec=1',
  '',
].join('\r\n');

const OFFER_WITH_DATACHANNEL_SDP = [
  'v=0',
  'o=- 100 2 IN IP4 127.0.0.1',
  's=-',
  't=0 0',
  'm=audio 9 UDP/TLS/RTP/SAVPF 111',
  'a=rtpmap:111 opus/48000/2',
  'a=fmtp:111 minptime=10;useinbandfec=1',
  'm=application 9 UDP/DTLS/SCTP webrtc-datachannel',
  'c=IN IP4 0.0.0.0',
  'a=sctp-port:5000',
  '',
].join('\r\n');

const ANSWER_SDP = [
  'v=0',
  'o=- 200 2 IN IP4 127.0.0.1',
  's=-',
  't=0 0',
  'm=audio 9 UDP/TLS/RTP/SAVPF 111',
  'a=rtpmap:111 opus/48000/2',
  'a=fmtp:111 minptime=10;useinbandfec=1',
  '',
].join('\r\n');

type DeferredType<ValueType> = {
  promise: Promise<ValueType>;
  resolve: (value: ValueType) => void;
  reject: (reason?: unknown) => void;
};

function createDeferred<ValueType>(): DeferredType<ValueType> {
  let resolveFn: (value: ValueType) => void = (): void => undefined;
  let rejectFn: (reason?: unknown) => void = (): void => undefined;
  const promise = new Promise<ValueType>((resolve, reject): void => {
    resolveFn = resolve;
    rejectFn = reject;
  });
  return { promise, resolve: resolveFn, reject: rejectFn };
}

async function flushMicrotasks(): Promise<void> {
  for (let step = 0; step < 20; step += 1) {
    await Promise.resolve();
  }
}

class FakeSenderDataChannel {
  public readonly label: string;

  private readonly messageListeners = new Set<(event: { data: unknown }) => void>();

  public constructor(label: string) {
    this.label = label;
  }

  public addEventListener(type: string, listener: (event: { data: unknown }) => void): void {
    if (type === 'message') {
      this.messageListeners.add(listener);
    }
  }

  public removeEventListener(type: string, listener: (event: { data: unknown }) => void): void {
    if (type === 'message') {
      this.messageListeners.delete(listener);
    }
  }

  public get listenerCount(): number {
    return this.messageListeners.size;
  }

  public emitMessage(data: unknown): void {
    for (const listener of [...this.messageListeners]) {
      listener({ data });
    }
  }
}

type FakeSenderPeerOptionsType = {
  initialEncodings?: EncodingParametersType[];
  rejectSetParameters?: boolean;
};

class FakeSenderPeerConnection implements PeerConnectionType {
  public readonly setParametersSpy: Mock<(parameters: SendParametersType) => Promise<void>>;

  public readonly getStatsSpy: Mock<() => Promise<Map<string, Record<string, unknown>>>>;

  public localDescription: { readonly sdp: string } | null = null;

  public closed = false;

  private readonly transceivers: TransceiverType[];

  private readonly eventListeners = new Map<string, Set<(event: { channel: FakeSenderDataChannel }) => void>>();

  private readonly placeholderChannel = new FakeSenderDataChannel('');

  private currentConnectionState = 'connected';

  private packetsSent = 0;

  private statsTimestampMs = 0;

  public constructor(options: FakeSenderPeerOptionsType = {}) {
    const initialEncodings = options.initialEncodings
      ? options.initialEncodings.map((enc): EncodingParametersType => ({ ...enc }))
      : [];
    let currentParameters: SendParametersType = { encodings: initialEncodings };
    this.setParametersSpy = vi.fn<(parameters: SendParametersType) => Promise<void>>(
      (parameters: SendParametersType): Promise<void> => {
        if (options.rejectSetParameters === true) {
          return Promise.reject(new Error('setParameters not supported'));
        }
        currentParameters = { encodings: parameters.encodings.map((enc): EncodingParametersType => ({ ...enc })) };
        return Promise.resolve();
      },
    );
    this.getStatsSpy = vi.fn<() => Promise<Map<string, Record<string, unknown>>>>(
      (): Promise<Map<string, Record<string, unknown>>> => {
        // Include unrelated stat entries before and after outbound-rtp so only 'outbound-rtp' may be read.
        return Promise.resolve(
          new Map<string, Record<string, unknown>>([
            ['codec-audio', { type: 'codec', mimeType: 'audio/opus', packetsSent: 999_999, timestamp: 999_999 }],
            ['remote-inbound', { type: 'remote-inbound-rtp', kind: 'audio', packetsSent: 888_888, timestamp: 888_888 }],
            [
              'outbound-audio',
              { type: 'outbound-rtp', kind: 'audio', packetsSent: this.packetsSent, timestamp: this.statsTimestampMs },
            ],
            ['inbound-audio', { type: 'inbound-rtp', kind: 'audio', packetsSent: 777_777, timestamp: 777_777 }],
          ]),
        );
      },
    );

    const sender: RtpSenderType = {
      replaceTrack: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
      getParameters: (): SendParametersType => ({
        encodings: currentParameters.encodings.map((enc): EncodingParametersType => ({ ...enc })),
      }),
      setParameters: this.setParametersSpy,
      getStats: this.getStatsSpy,
    };
    this.transceivers = [
      {
        direction: 'recvonly',
        receiver: { track: { kind: 'audio' } },
        sender,
      },
    ];
  }

  public get iceGatheringState(): string {
    return 'complete';
  }

  public get connectionState(): string {
    return this.currentConnectionState;
  }

  public setPacketsSent(packetsSent: number, timestampMs = this.statsTimestampMs): void {
    this.packetsSent = packetsSent;
    this.statsTimestampMs = timestampMs;
  }

  public setRemoteDescription(): Promise<void> {
    return Promise.resolve();
  }

  public createAnswer(): Promise<{ sdp?: string }> {
    return Promise.resolve({ sdp: ANSWER_SDP });
  }

  public setLocalDescription(description: { type: 'answer'; sdp: string }): Promise<void> {
    this.localDescription = { sdp: description.sdp };
    return Promise.resolve();
  }

  public getTransceivers(): TransceiverType[] {
    return this.transceivers;
  }

  public addEventListener(type: string, listener: (event: { channel: FakeSenderDataChannel }) => void): void {
    let set = this.eventListeners.get(type);
    if (set === undefined) {
      set = new Set();
      this.eventListeners.set(type, set);
    }
    set.add(listener);
  }

  public removeEventListener(type: string, listener: (event: { channel: FakeSenderDataChannel }) => void): void {
    this.eventListeners.get(type)?.delete(listener);
  }

  public emitDataChannel(channel: FakeSenderDataChannel): void {
    const listeners = this.eventListeners.get('datachannel');
    if (listeners === undefined) {
      return;
    }
    for (const listener of [...listeners]) {
      listener({ channel });
    }
  }

  public setConnectionState(nextState: string, emitEvent = true): void {
    this.currentConnectionState = nextState;
    if (!emitEvent) {
      return;
    }
    const listeners = this.eventListeners.get('connectionstatechange');
    if (listeners === undefined) {
      return;
    }
    for (const listener of [...listeners]) {
      listener({ channel: this.placeholderChannel });
    }
  }

  public close(): void {
    this.closed = true;
  }
}

function reportJson(report: {
  timestampMs: number;
  packetsReceived: number;
  packetsLost: number;
  bytesReceived: number;
}): string {
  return JSON.stringify(report);
}

function lastAppliedBitrate(pc: FakeSenderPeerConnection): number | undefined {
  const lastCall = pc.setParametersSpy.mock.calls.at(-1);
  if (lastCall === undefined) {
    return undefined;
  }
  return lastCall[0].encodings[0]?.maxBitrate;
}

describe('SenderSession bitrate', (): void => {
  it('uses OPUS_BITRATE_BPS in the answer SDP and setParameters when encodings start empty', async (): Promise<void> => {
    const peers: FakeSenderPeerConnection[] = [];
    const session = new SenderSession({
      createPeerConnection: (): PeerConnectionType => {
        const pc = new FakeSenderPeerConnection({ initialEncodings: [] });
        peers.push(pc);
        return pc;
      },
      getIceServers: (): Promise<never[]> => Promise.resolve([]),
    });

    const result = await session.answer('viewer-1', OFFER_SDP, 'Living Room');
    const pc = peers[0];

    expect(result.sdp).toContain(`maxaveragebitrate=${String(OPUS_BITRATE_BPS)}`);
    expect(pc?.setParametersSpy).toHaveBeenCalledTimes(1);
    expect(pc?.setParametersSpy).toHaveBeenCalledWith({
      encodings: [{ maxBitrate: OPUS_BITRATE_BPS, priority: 'high' }],
    });

    session.close();
  });

  it('sets maxBitrate to OPUS_BITRATE_BPS on an existing encoding entry', async (): Promise<void> => {
    const peers: FakeSenderPeerConnection[] = [];
    const session = new SenderSession({
      createPeerConnection: (): PeerConnectionType => {
        const pc = new FakeSenderPeerConnection({ initialEncodings: [{ maxBitrate: 64_000 }] });
        peers.push(pc);
        return pc;
      },
      getIceServers: (): Promise<never[]> => Promise.resolve([]),
    });

    const result = await session.answer('viewer-1', OFFER_SDP, 'Kitchen');
    const pc = peers[0];

    expect(result.sdp).toContain(`maxaveragebitrate=${String(OPUS_BITRATE_BPS)}`);
    expect(pc?.setParametersSpy).toHaveBeenCalledWith({
      encodings: [{ maxBitrate: OPUS_BITRATE_BPS, priority: 'high' }],
    });

    session.close();
  });

  it('warns and keeps the tuned answer SDP if setParameters is refused', async (): Promise<void> => {
    const onWarning = vi.fn<(message: string, cause?: unknown) => void>();
    const session = new SenderSession({
      createPeerConnection: (): PeerConnectionType => new FakeSenderPeerConnection({ rejectSetParameters: true }),
      getIceServers: (): Promise<never[]> => Promise.resolve([]),
      onWarning,
    });

    const result = await session.answer('viewer-1', OFFER_SDP);

    expect(result.sdp).toContain(`maxaveragebitrate=${String(OPUS_BITRATE_BPS)}`);
    expect(onWarning).toHaveBeenCalledTimes(1);

    session.close();
  });
});

describe('SenderSession adaptive bitrate', (): void => {
  it('starts at START_BITRATE_BPS with a data channel and keeps SDP maxaveragebitrate', async (): Promise<void> => {
    const peers: FakeSenderPeerConnection[] = [];
    const session = new SenderSession({
      createPeerConnection: (): PeerConnectionType => {
        const pc = new FakeSenderPeerConnection({ initialEncodings: [{ maxBitrate: 96_000 }] });
        peers.push(pc);
        return pc;
      },
      getIceServers: (): Promise<never[]> => Promise.resolve([]),
    });

    const result = await session.answer('viewer-1', OFFER_WITH_DATACHANNEL_SDP, 'Living Room');
    const pc = peers[0];

    expect(result.sdp).toContain(`maxaveragebitrate=${String(OPUS_BITRATE_BPS)}`);
    expect(pc?.setParametersSpy).toHaveBeenCalledTimes(1);
    expect(pc?.setParametersSpy).toHaveBeenCalledWith({
      encodings: [{ maxBitrate: START_BITRATE_BPS, priority: 'high' }],
    });

    session.close();
  });

  it('ignores non-report channels and malformed reports with at most one warning', async (): Promise<void> => {
    const peers: FakeSenderPeerConnection[] = [];
    const onWarning = vi.fn<(message: string, cause?: unknown) => void>();
    const session = new SenderSession({
      createPeerConnection: (): PeerConnectionType => {
        const pc = new FakeSenderPeerConnection();
        peers.push(pc);
        return pc;
      },
      getIceServers: (): Promise<never[]> => Promise.resolve([]),
      onWarning,
    });

    await session.answer('viewer-1', OFFER_WITH_DATACHANNEL_SDP);
    const pc = peers[0];
    if (pc === undefined) {
      throw new Error('Expected FakeSenderPeerConnection');
    }

    const otherChannel = new FakeSenderDataChannel('chat');
    pc.emitDataChannel(otherChannel);
    otherChannel.emitMessage(
      reportJson({ timestampMs: 250, packetsReceived: 12, packetsLost: 0, bytesReceived: 7_680 }),
    );
    otherChannel.emitMessage('not json at all');
    await flushMicrotasks();

    expect(pc.getStatsSpy).not.toHaveBeenCalled();
    expect(onWarning).not.toHaveBeenCalled();

    const reportChannel = new FakeSenderDataChannel(PLAYBACK_REPORT_CHANNEL);
    pc.emitDataChannel(reportChannel);

    reportChannel.emitMessage(new Uint8Array([1, 2, 3]));
    reportChannel.emitMessage(123);
    reportChannel.emitMessage('{bad-json');
    reportChannel.emitMessage(
      JSON.stringify({ timestampMs: -1, packetsReceived: 0, packetsLost: 0, bytesReceived: 0 }),
    );
    reportChannel.emitMessage(
      JSON.stringify({ timestampMs: 100, packetsReceived: 5, packetsLost: 0, bytesReceived: 3200, extra: true }),
    );
    await flushMicrotasks();

    expect(pc.getStatsSpy).not.toHaveBeenCalled();
    expect(onWarning).toHaveBeenCalledTimes(1);

    // Valid reports on the channel still work after invalid messages.
    pc.setPacketsSent(0, 0);
    reportChannel.emitMessage(reportJson({ timestampMs: 0, packetsReceived: 0, packetsLost: 0, bytesReceived: 0 }));
    await flushMicrotasks();
    pc.setPacketsSent(25, 500);
    reportChannel.emitMessage(
      reportJson({ timestampMs: 500, packetsReceived: 25, packetsLost: 0, bytesReceived: 16_000 }),
    );
    await flushMicrotasks();

    expect(pc.getStatsSpy).toHaveBeenCalledTimes(2);
    expect(lastAppliedBitrate(pc)).toBeGreaterThan(START_BITRATE_BPS);

    session.close();
  });

  it('ignores messages longer than 256 characters with at most one warning per connection', async (): Promise<void> => {
    const peers: FakeSenderPeerConnection[] = [];
    const onWarning = vi.fn<(message: string, cause?: unknown) => void>();
    const session = new SenderSession({
      createPeerConnection: (): PeerConnectionType => {
        const pc = new FakeSenderPeerConnection();
        peers.push(pc);
        return pc;
      },
      getIceServers: (): Promise<never[]> => Promise.resolve([]),
      onWarning,
    });

    await session.answer('viewer-1', OFFER_WITH_DATACHANNEL_SDP);
    const pc1 = peers[0];
    if (pc1 === undefined) {
      throw new Error('Expected FakeSenderPeerConnection');
    }

    const channel1 = new FakeSenderDataChannel(PLAYBACK_REPORT_CHANNEL);
    pc1.emitDataChannel(channel1);

    // Pad a valid JSON payload just past 256 characters so only the length check rejects it.
    const tooLongReport = reportJson({
      timestampMs: 500,
      packetsReceived: 25,
      packetsLost: 0,
      bytesReceived: 16_000,
    }).padEnd(257, ' ');
    channel1.emitMessage(tooLongReport);
    channel1.emitMessage(tooLongReport);
    channel1.emitMessage('{bad-json');
    await flushMicrotasks();

    expect(pc1.getStatsSpy).not.toHaveBeenCalled();
    expect(onWarning).toHaveBeenCalledTimes(1);

    // A second connection accepts payloads up to exactly 256 characters without warning.
    await session.answer('viewer-2', OFFER_WITH_DATACHANNEL_SDP);
    const pc2 = peers[1];
    if (pc2 === undefined) {
      throw new Error('Expected second FakeSenderPeerConnection');
    }
    const channel2 = new FakeSenderDataChannel(PLAYBACK_REPORT_CHANNEL);
    pc2.emitDataChannel(channel2);

    pc2.setPacketsSent(0, 0);
    channel2.emitMessage(reportJson({ timestampMs: 0, packetsReceived: 0, packetsLost: 0, bytesReceived: 0 }));
    await flushMicrotasks();

    pc2.setPacketsSent(25, 500);
    const exactLimitReport = reportJson({
      timestampMs: 500,
      packetsReceived: 25,
      packetsLost: 0,
      bytesReceived: 16_000,
    }).padEnd(256, ' ');
    channel2.emitMessage(exactLimitReport);
    await flushMicrotasks();

    expect(pc2.getStatsSpy).toHaveBeenCalledTimes(2);
    expect(lastAppliedBitrate(pc2)).toBeGreaterThan(START_BITRATE_BPS);
    expect(onWarning).toHaveBeenCalledTimes(1);

    session.close();
  });

  it('ignores messages from a second channel with the same label', async (): Promise<void> => {
    const peers: FakeSenderPeerConnection[] = [];
    const onWarning = vi.fn<(message: string, cause?: unknown) => void>();
    const session = new SenderSession({
      createPeerConnection: (): PeerConnectionType => {
        const pc = new FakeSenderPeerConnection();
        peers.push(pc);
        return pc;
      },
      getIceServers: (): Promise<never[]> => Promise.resolve([]),
      onWarning,
    });

    await session.answer('viewer-1', OFFER_WITH_DATACHANNEL_SDP);
    const pc = peers[0];
    if (pc === undefined) {
      throw new Error('Expected FakeSenderPeerConnection');
    }

    const firstChannel = new FakeSenderDataChannel(PLAYBACK_REPORT_CHANNEL);
    pc.emitDataChannel(firstChannel);
    const secondChannel = new FakeSenderDataChannel(PLAYBACK_REPORT_CHANNEL);
    pc.emitDataChannel(secondChannel);

    secondChannel.emitMessage(
      reportJson({ timestampMs: 250, packetsReceived: 12, packetsLost: 0, bytesReceived: 7_680 }),
    );
    secondChannel.emitMessage('{bad-json');
    await flushMicrotasks();

    expect(pc.getStatsSpy).not.toHaveBeenCalled();
    expect(onWarning).not.toHaveBeenCalled();

    pc.setPacketsSent(0, 0);
    firstChannel.emitMessage(reportJson({ timestampMs: 0, packetsReceived: 0, packetsLost: 0, bytesReceived: 0 }));
    await flushMicrotasks();
    pc.setPacketsSent(25, 500);
    firstChannel.emitMessage(
      reportJson({ timestampMs: 500, packetsReceived: 25, packetsLost: 0, bytesReceived: 16_000 }),
    );
    await flushMicrotasks();

    expect(pc.getStatsSpy).toHaveBeenCalledTimes(2);
    expect(lastAppliedBitrate(pc)).toBeGreaterThan(START_BITRATE_BPS);
    expect(onWarning).not.toHaveBeenCalled();

    session.close();
  });

  it('reads outbound-rtp packetsSent and replaces older waiting reports in flight', async (): Promise<void> => {
    const peers: FakeSenderPeerConnection[] = [];
    const session = new SenderSession({
      createPeerConnection: (): PeerConnectionType => {
        const pc = new FakeSenderPeerConnection();
        peers.push(pc);
        return pc;
      },
      getIceServers: (): Promise<never[]> => Promise.resolve([]),
    });

    await session.answer('viewer-1', OFFER_WITH_DATACHANNEL_SDP);
    const pc = peers[0];
    if (pc === undefined) {
      throw new Error('Expected FakeSenderPeerConnection');
    }

    const channel = new FakeSenderDataChannel(PLAYBACK_REPORT_CHANNEL);
    pc.emitDataChannel(channel);

    // Pending getStats run: reports 2 (stall) and 3 (healthy, newer timestampMs) arrive while report 1 waits;
    // report 3 replaces report 2.
    const pendingStats = createDeferred<Map<string, Record<string, unknown>>>();
    pc.getStatsSpy.mockReturnValueOnce(pendingStats.promise);

    channel.emitMessage(reportJson({ timestampMs: 0, packetsReceived: 0, packetsLost: 0, bytesReceived: 0 }));
    await flushMicrotasks();
    expect(pc.getStatsSpy).toHaveBeenCalledTimes(1);

    pc.setPacketsSent(25, 500);
    channel.emitMessage(reportJson({ timestampMs: 400, packetsReceived: 0, packetsLost: 0, bytesReceived: 0 }));
    channel.emitMessage(reportJson({ timestampMs: 500, packetsReceived: 25, packetsLost: 0, bytesReceived: 16_000 }));
    await flushMicrotasks();
    expect(pc.getStatsSpy).toHaveBeenCalledTimes(1);

    pendingStats.resolve(
      new Map([['outbound-audio', { type: 'outbound-rtp', kind: 'audio', packetsSent: 0, timestamp: 0 }]]),
    );
    await flushMicrotasks();

    expect(pc.getStatsSpy).toHaveBeenCalledTimes(2);
    expect(lastAppliedBitrate(pc)).toBeGreaterThan(START_BITRATE_BPS);
    for (const call of pc.setParametersSpy.mock.calls) {
      expect(call[0].encodings[0]?.priority).toBe('high');
      expect(call[0].encodings[0]?.maxBitrate).not.toBe(MIN_BITRATE_BPS);
    }

    // Pending setParameters run also coalesces newer waiting reports by timestampMs.
    // eslint-disable-next-line @typescript-eslint/no-invalid-void-type -- the fake's pending setParameters resolves with no value
    const pendingSetParams = createDeferred<void>();
    pc.setParametersSpy.mockReturnValueOnce(pendingSetParams.promise);

    pc.setPacketsSent(38, 750);
    channel.emitMessage(reportJson({ timestampMs: 750, packetsReceived: 38, packetsLost: 0, bytesReceived: 24_320 }));
    await flushMicrotasks();
    const statsCountWhileSetting = pc.getStatsSpy.mock.calls.length;

    pc.setPacketsSent(53, 1_050);
    channel.emitMessage(reportJson({ timestampMs: 1_000, packetsReceived: 38, packetsLost: 0, bytesReceived: 24_320 }));
    channel.emitMessage(reportJson({ timestampMs: 1_050, packetsReceived: 53, packetsLost: 0, bytesReceived: 33_920 }));
    await flushMicrotasks();
    expect(pc.getStatsSpy).toHaveBeenCalledTimes(statsCountWhileSetting);

    pendingSetParams.resolve();
    await flushMicrotasks();

    expect(pc.getStatsSpy).toHaveBeenCalledTimes(statsCountWhileSetting + 1);
    expect(lastAppliedBitrate(pc)).not.toBe(MIN_BITRATE_BPS);
    expect(lastAppliedBitrate(pc)).toBeGreaterThan(START_BITRATE_BPS);

    session.close();
  });

  it('never replaces a newer waiting report with an older or equal one', async (): Promise<void> => {
    const peers: FakeSenderPeerConnection[] = [];
    const session = new SenderSession({
      createPeerConnection: (): PeerConnectionType => {
        const pc = new FakeSenderPeerConnection();
        peers.push(pc);
        return pc;
      },
      getIceServers: (): Promise<never[]> => Promise.resolve([]),
    });

    await session.answer('viewer-1', OFFER_WITH_DATACHANNEL_SDP);
    const pc = peers[0];
    if (pc === undefined) {
      throw new Error('Expected FakeSenderPeerConnection');
    }

    const channel = new FakeSenderDataChannel(PLAYBACK_REPORT_CHANNEL);
    pc.emitDataChannel(channel);

    const pendingStats = createDeferred<Map<string, Record<string, unknown>>>();
    pc.getStatsSpy.mockReturnValueOnce(pendingStats.promise);

    channel.emitMessage(reportJson({ timestampMs: 0, packetsReceived: 0, packetsLost: 0, bytesReceived: 0 }));
    await flushMicrotasks();

    // Newer report arrives first; later older and equal-timestamp stall reports must not replace it.
    pc.setPacketsSent(25, 500);
    channel.emitMessage(reportJson({ timestampMs: 500, packetsReceived: 25, packetsLost: 0, bytesReceived: 16_000 }));
    channel.emitMessage(reportJson({ timestampMs: 250, packetsReceived: 0, packetsLost: 0, bytesReceived: 0 }));
    channel.emitMessage(reportJson({ timestampMs: 500, packetsReceived: 0, packetsLost: 0, bytesReceived: 0 }));
    await flushMicrotasks();

    pendingStats.resolve(
      new Map([['outbound-audio', { type: 'outbound-rtp', kind: 'audio', packetsSent: 0, timestamp: 0 }]]),
    );
    await flushMicrotasks();

    expect(pc.getStatsSpy).toHaveBeenCalledTimes(2);
    expect(lastAppliedBitrate(pc)).toBeGreaterThan(START_BITRATE_BPS);
    for (const call of pc.setParametersSpy.mock.calls) {
      expect(call[0].encodings[0]?.maxBitrate).not.toBe(MIN_BITRATE_BPS);
    }

    session.close();
  });

  it('changes nothing and warns about nothing when stats have no outbound-rtp entry', async (): Promise<void> => {
    const peers: FakeSenderPeerConnection[] = [];
    const onWarning = vi.fn<(message: string, cause?: unknown) => void>();
    const session = new SenderSession({
      createPeerConnection: (): PeerConnectionType => {
        const pc = new FakeSenderPeerConnection();
        peers.push(pc);
        return pc;
      },
      getIceServers: (): Promise<never[]> => Promise.resolve([]),
      onWarning,
    });

    await session.answer('viewer-1', OFFER_WITH_DATACHANNEL_SDP);
    const pc = peers[0];
    if (pc === undefined) {
      throw new Error('Expected FakeSenderPeerConnection');
    }

    const channel = new FakeSenderDataChannel(PLAYBACK_REPORT_CHANNEL);
    pc.emitDataChannel(channel);

    pc.setPacketsSent(0, 0);
    channel.emitMessage(reportJson({ timestampMs: 0, packetsReceived: 0, packetsLost: 0, bytesReceived: 0 }));
    await flushMicrotasks();
    const setParamsAfterStart = pc.setParametersSpy.mock.calls.length;

    pc.getStatsSpy.mockResolvedValueOnce(
      new Map<string, Record<string, unknown>>([
        ['codec-audio', { type: 'codec', mimeType: 'audio/opus', packetsSent: 999_999, timestamp: 500 }],
        ['remote-inbound', { type: 'remote-inbound-rtp', kind: 'audio', packetsSent: 888_888, timestamp: 500 }],
      ]),
    );
    channel.emitMessage(reportJson({ timestampMs: 500, packetsReceived: 25, packetsLost: 0, bytesReceived: 16_000 }));
    await flushMicrotasks();

    expect(pc.setParametersSpy).toHaveBeenCalledTimes(setParamsAfterStart);
    expect(lastAppliedBitrate(pc)).toBe(START_BITRATE_BPS);
    expect(onWarning).not.toHaveBeenCalled();

    pc.setPacketsSent(38, 750);
    channel.emitMessage(reportJson({ timestampMs: 750, packetsReceived: 38, packetsLost: 0, bytesReceived: 24_320 }));
    await flushMicrotasks();

    expect(lastAppliedBitrate(pc)).toBeGreaterThan(START_BITRATE_BPS);
    expect(onWarning).not.toHaveBeenCalled();

    session.close();
  });

  it('skips updates under 1% except when reaching OPUS_BITRATE_BPS or MIN_BITRATE_BPS', async (): Promise<void> => {
    const peers: FakeSenderPeerConnection[] = [];
    const session = new SenderSession({
      createPeerConnection: (): PeerConnectionType => {
        const pc = new FakeSenderPeerConnection();
        peers.push(pc);
        return pc;
      },
      getIceServers: (): Promise<never[]> => Promise.resolve([]),
    });

    await session.answer('viewer-1', OFFER_WITH_DATACHANNEL_SDP);
    const pc = peers[0];
    if (pc === undefined) {
      throw new Error('Expected FakeSenderPeerConnection');
    }

    const channel = new FakeSenderDataChannel(PLAYBACK_REPORT_CHANNEL);
    pc.emitDataChannel(channel);

    let timeMs = 0;
    let packets = 0;
    let bytes = 0;
    const sendHealthy = async (stepMs: number): Promise<void> => {
      timeMs += stepMs;
      const addedPackets = Math.round(stepMs / 20);
      packets += addedPackets;
      const rate = lastAppliedBitrate(pc) ?? START_BITRATE_BPS;
      bytes += addedPackets * Math.round(rate / 400);
      pc.setPacketsSent(packets, timeMs);
      channel.emitMessage(
        reportJson({ timestampMs: timeMs, packetsReceived: packets, packetsLost: 0, bytesReceived: bytes }),
      );
      await flushMicrotasks();
    };

    // Baseline and first < 450 ms sample stay at START_BITRATE_BPS without redundant setParameters.
    pc.setPacketsSent(0, 0);
    channel.emitMessage(reportJson({ timestampMs: 0, packetsReceived: 0, packetsLost: 0, bytesReceived: 0 }));
    await flushMicrotasks();
    await sendHealthy(250);
    expect(pc.setParametersSpy).toHaveBeenCalledTimes(1);

    // 50 ms steps climb by < 1% per step, so setParameters is skipped until cumulative change >= 1%.
    await sendHealthy(250);
    const callsBeforeFineSteps = pc.setParametersSpy.mock.calls.length;
    for (let step = 0; step < 6; step += 1) {
      await sendHealthy(50);
    }
    expect(pc.setParametersSpy.mock.calls.length - callsBeforeFineSteps).toBeLessThan(6);

    // Climb until OPUS_BITRATE_BPS is reached exactly (using fine steps near the ceiling).
    while ((lastAppliedBitrate(pc) ?? 0) < 495_000 && timeMs < 12_000) {
      await sendHealthy(250);
    }
    while ((lastAppliedBitrate(pc) ?? 0) < OPUS_BITRATE_BPS && timeMs < 15_000) {
      await sendHealthy(50);
    }

    const applyHistory = pc.setParametersSpy.mock.calls.map((call): number => call[0].encodings[0]?.maxBitrate ?? 0);
    expect(applyHistory.at(-1)).toBe(OPUS_BITRATE_BPS);
    for (const [index, applied] of applyHistory.entries()) {
      if (index === 0 || applied === OPUS_BITRATE_BPS || applied === MIN_BITRATE_BPS) {
        continue;
      }
      const prev = applyHistory[index - 1] ?? 0;
      expect(Math.abs(applied - prev) / prev).toBeGreaterThanOrEqual(0.01);
    }

    // Drop to near MIN_BITRATE_BPS (~107 kbps arriving rate), then stop packets so MIN is reached exactly.
    for (let step = 1; step <= 4; step += 1) {
      timeMs += 250;
      packets += 10;
      bytes += 10 * 335;
      pc.setPacketsSent(packets + step * 3, timeMs);
      channel.emitMessage(
        reportJson({ timestampMs: timeMs, packetsReceived: packets, packetsLost: 0, bytesReceived: bytes }),
      );
      await flushMicrotasks();
    }
    timeMs += 250;
    pc.setPacketsSent(packets + 24, timeMs);
    channel.emitMessage(
      reportJson({ timestampMs: timeMs, packetsReceived: packets, packetsLost: 0, bytesReceived: bytes }),
    );
    await flushMicrotasks();

    expect(lastAppliedBitrate(pc)).toBe(MIN_BITRATE_BPS);
    for (const call of pc.setParametersSpy.mock.calls) {
      expect(call[0].encodings[0]?.priority).toBe('high');
    }

    session.close();
  });

  it('keeps the last rate, retries, and warns once per connection on failure', async (): Promise<void> => {
    // Part 1: getStats failure.
    const statsPeers: FakeSenderPeerConnection[] = [];
    const statsWarnings = vi.fn<(message: string, cause?: unknown) => void>();
    const statsSession = new SenderSession({
      createPeerConnection: (): PeerConnectionType => {
        const pc = new FakeSenderPeerConnection();
        statsPeers.push(pc);
        return pc;
      },
      getIceServers: (): Promise<never[]> => Promise.resolve([]),
      onWarning: statsWarnings,
    });

    await statsSession.answer('viewer-1', OFFER_WITH_DATACHANNEL_SDP);
    const statsPc = statsPeers[0];
    if (statsPc === undefined) {
      throw new Error('Expected FakeSenderPeerConnection');
    }
    const statsChannel = new FakeSenderDataChannel(PLAYBACK_REPORT_CHANNEL);
    statsPc.emitDataChannel(statsChannel);

    statsPc.setPacketsSent(0, 0);
    statsChannel.emitMessage(reportJson({ timestampMs: 0, packetsReceived: 0, packetsLost: 0, bytesReceived: 0 }));
    await flushMicrotasks();

    statsPc.getStatsSpy.mockRejectedValueOnce(new Error('stats unavailable'));
    statsChannel.emitMessage(
      reportJson({ timestampMs: 500, packetsReceived: 25, packetsLost: 0, bytesReceived: 16_000 }),
    );
    await flushMicrotasks();

    expect(statsWarnings).toHaveBeenCalledTimes(1);
    expect(lastAppliedBitrate(statsPc)).toBe(START_BITRATE_BPS);

    // Second stats failure on the same connection does not emit another warning.
    statsPc.getStatsSpy.mockRejectedValueOnce(new Error('stats still unavailable'));
    statsChannel.emitMessage(
      reportJson({ timestampMs: 750, packetsReceived: 38, packetsLost: 0, bytesReceived: 24_320 }),
    );
    await flushMicrotasks();

    expect(statsWarnings).toHaveBeenCalledTimes(1);
    expect(lastAppliedBitrate(statsPc)).toBe(START_BITRATE_BPS);

    statsPc.setPacketsSent(50, 1_000);
    statsChannel.emitMessage(
      reportJson({ timestampMs: 1_000, packetsReceived: 50, packetsLost: 0, bytesReceived: 32_000 }),
    );
    await flushMicrotasks();

    expect(statsWarnings).toHaveBeenCalledTimes(1);
    expect(lastAppliedBitrate(statsPc)).toBeGreaterThan(START_BITRATE_BPS);
    statsSession.close();

    // Part 2: setParameters failure during report handling.
    const paramPeers: FakeSenderPeerConnection[] = [];
    const paramWarnings = vi.fn<(message: string, cause?: unknown) => void>();
    const paramSession = new SenderSession({
      createPeerConnection: (): PeerConnectionType => {
        const pc = new FakeSenderPeerConnection();
        paramPeers.push(pc);
        return pc;
      },
      getIceServers: (): Promise<never[]> => Promise.resolve([]),
      onWarning: paramWarnings,
    });

    await paramSession.answer('viewer-1', OFFER_WITH_DATACHANNEL_SDP);
    const paramPc = paramPeers[0];
    if (paramPc === undefined) {
      throw new Error('Expected FakeSenderPeerConnection');
    }
    const paramChannel = new FakeSenderDataChannel(PLAYBACK_REPORT_CHANNEL);
    paramPc.emitDataChannel(paramChannel);

    paramPc.setPacketsSent(0, 0);
    paramChannel.emitMessage(reportJson({ timestampMs: 0, packetsReceived: 0, packetsLost: 0, bytesReceived: 0 }));
    await flushMicrotasks();

    paramPc.setParametersSpy.mockRejectedValueOnce(new Error('rate rejected'));
    paramPc.setPacketsSent(25, 500);
    paramChannel.emitMessage(
      reportJson({ timestampMs: 500, packetsReceived: 25, packetsLost: 0, bytesReceived: 16_000 }),
    );
    await flushMicrotasks();

    expect(paramWarnings).toHaveBeenCalledTimes(1);
    expect(paramPc.getTransceivers()[0]?.sender.getParameters().encodings[0]?.maxBitrate).toBe(START_BITRATE_BPS);

    paramPc.setParametersSpy.mockRejectedValueOnce(new Error('rate still rejected'));
    paramPc.setPacketsSent(38, 750);
    paramChannel.emitMessage(
      reportJson({ timestampMs: 750, packetsReceived: 38, packetsLost: 0, bytesReceived: 24_320 }),
    );
    await flushMicrotasks();

    expect(paramWarnings).toHaveBeenCalledTimes(1);
    expect(paramPc.getTransceivers()[0]?.sender.getParameters().encodings[0]?.maxBitrate).toBe(START_BITRATE_BPS);

    paramPc.setPacketsSent(50, 1_000);
    paramChannel.emitMessage(
      reportJson({ timestampMs: 1_000, packetsReceived: 50, packetsLost: 0, bytesReceived: 32_000 }),
    );
    await flushMicrotasks();

    expect(paramWarnings).toHaveBeenCalledTimes(1);
    expect(lastAppliedBitrate(paramPc)).toBeGreaterThan(START_BITRATE_BPS);
    paramSession.close();
  });

  it('writes the first target when the limit at the start was refused', async (): Promise<void> => {
    const pc = new FakeSenderPeerConnection();
    pc.setParametersSpy.mockRejectedValueOnce(new Error('not ready yet'));
    const session = new SenderSession({
      createPeerConnection: (): PeerConnectionType => pc,
      getIceServers: (): Promise<never[]> => Promise.resolve([]),
    });

    await session.answer('viewer-1', OFFER_WITH_DATACHANNEL_SDP);
    expect(pc.setParametersSpy).toHaveBeenCalledTimes(1);

    const channel = new FakeSenderDataChannel(PLAYBACK_REPORT_CHANNEL);
    pc.emitDataChannel(channel);
    channel.emitMessage(reportJson({ timestampMs: 0, packetsReceived: 0, packetsLost: 0, bytesReceived: 0 }));
    await flushMicrotasks();

    expect(pc.setParametersSpy).toHaveBeenCalledTimes(2);
    expect(lastAppliedBitrate(pc)).toBe(START_BITRATE_BPS);

    session.close();
  });

  it('isolates each listener controller so a slow listener does not throttle others', async (): Promise<void> => {
    const peers = new Map<string, FakeSenderPeerConnection>();
    let nextId = 0;
    const session = new SenderSession({
      createPeerConnection: (): PeerConnectionType => {
        nextId += 1;
        const pc = new FakeSenderPeerConnection();
        peers.set(`p${String(nextId)}`, pc);
        return pc;
      },
      getIceServers: (): Promise<never[]> => Promise.resolve([]),
    });

    await session.answer('slow-viewer', OFFER_WITH_DATACHANNEL_SDP);
    await session.answer('fast-viewer', OFFER_WITH_DATACHANNEL_SDP);
    const slowPc = peers.get('p1');
    const fastPc = peers.get('p2');
    if (slowPc === undefined || fastPc === undefined) {
      throw new Error('Expected both FakeSenderPeerConnections');
    }

    const slowChannel = new FakeSenderDataChannel(PLAYBACK_REPORT_CHANNEL);
    const fastChannel = new FakeSenderDataChannel(PLAYBACK_REPORT_CHANNEL);
    slowPc.emitDataChannel(slowChannel);
    fastPc.emitDataChannel(fastChannel);

    slowPc.setPacketsSent(0, 0);
    fastPc.setPacketsSent(0, 0);
    slowChannel.emitMessage(reportJson({ timestampMs: 0, packetsReceived: 0, packetsLost: 0, bytesReceived: 0 }));
    fastChannel.emitMessage(reportJson({ timestampMs: 0, packetsReceived: 0, packetsLost: 0, bytesReceived: 0 }));
    await flushMicrotasks();

    // Slow listener stalls down to MIN_BITRATE_BPS while fast listener keeps climbing.
    for (let step = 1; step <= 4; step += 1) {
      const timeMs = step * 250;
      const sent = step * 12;
      slowPc.setPacketsSent(sent, timeMs);
      // The first packets arrive, then the line of the slow listener stalls.
      slowChannel.emitMessage(
        reportJson({ timestampMs: timeMs, packetsReceived: 12, packetsLost: 0, bytesReceived: 12 * 640 }),
      );

      fastPc.setPacketsSent(sent, timeMs);
      fastChannel.emitMessage(
        reportJson({ timestampMs: timeMs, packetsReceived: sent, packetsLost: 0, bytesReceived: sent * 640 }),
      );
      await flushMicrotasks();
    }

    expect(lastAppliedBitrate(slowPc)).toBe(MIN_BITRATE_BPS);
    expect(lastAppliedBitrate(fastPc)).toBeGreaterThan(START_BITRATE_BPS);

    session.close();
  });

  it('stops reporting and ignores in-flight work after removeViewer, replace, and close', async (): Promise<void> => {
    const peers: FakeSenderPeerConnection[] = [];
    const onWarning = vi.fn<(message: string, cause?: unknown) => void>();
    const session = new SenderSession({
      createPeerConnection: (): PeerConnectionType => {
        const pc = new FakeSenderPeerConnection();
        peers.push(pc);
        return pc;
      },
      getIceServers: (): Promise<never[]> => Promise.resolve([]),
      onWarning,
    });

    // 1. removeViewer() while a getStats() call is in flight.
    await session.answer('viewer-1', OFFER_WITH_DATACHANNEL_SDP);
    const pc1 = peers[0];
    if (pc1 === undefined) {
      throw new Error('Expected first peer connection');
    }
    const ch1 = new FakeSenderDataChannel(PLAYBACK_REPORT_CHANNEL);
    pc1.emitDataChannel(ch1);

    const pendingStats1 = createDeferred<Map<string, Record<string, unknown>>>();
    pc1.getStatsSpy.mockReturnValueOnce(pendingStats1.promise);
    ch1.emitMessage(reportJson({ timestampMs: 0, packetsReceived: 0, packetsLost: 0, bytesReceived: 0 }));
    await flushMicrotasks();
    const setParamsAfterAnswer1 = pc1.setParametersSpy.mock.calls.length;

    session.removeViewer('viewer-1');
    ch1.emitMessage(reportJson({ timestampMs: 500, packetsReceived: 25, packetsLost: 0, bytesReceived: 16_000 }));
    ch1.emitMessage('{invalid');
    pendingStats1.reject(new Error('late stats failure'));
    await flushMicrotasks();

    expect(pc1.getStatsSpy).toHaveBeenCalledTimes(1);
    expect(pc1.setParametersSpy).toHaveBeenCalledTimes(setParamsAfterAnswer1);
    expect(onWarning).not.toHaveBeenCalled();

    // 2. Replacing offer while old peer has a pending getStats() call.
    await session.answer('viewer-2', OFFER_WITH_DATACHANNEL_SDP);
    const pc2Old = peers[1];
    if (pc2Old === undefined) {
      throw new Error('Expected second peer connection');
    }
    const ch2Old = new FakeSenderDataChannel(PLAYBACK_REPORT_CHANNEL);
    pc2Old.emitDataChannel(ch2Old);

    const pendingStats2 = createDeferred<Map<string, Record<string, unknown>>>();
    pc2Old.getStatsSpy.mockReturnValueOnce(pendingStats2.promise);
    ch2Old.emitMessage(reportJson({ timestampMs: 0, packetsReceived: 0, packetsLost: 0, bytesReceived: 0 }));
    await flushMicrotasks();
    const setParamsOld = pc2Old.setParametersSpy.mock.calls.length;

    await session.answer('viewer-2', OFFER_WITH_DATACHANNEL_SDP);
    const pc2New = peers[2];
    if (pc2New === undefined) {
      throw new Error('Expected replacement peer connection');
    }

    pendingStats2.resolve(
      new Map([['outbound-audio', { type: 'outbound-rtp', kind: 'audio', packetsSent: 50, timestamp: 1_000 }]]),
    );
    ch2Old.emitMessage(reportJson({ timestampMs: 500, packetsReceived: 25, packetsLost: 0, bytesReceived: 16_000 }));
    ch2Old.emitMessage('{invalid');
    await flushMicrotasks();

    expect(pc2Old.setParametersSpy).toHaveBeenCalledTimes(setParamsOld);
    expect(onWarning).not.toHaveBeenCalled();

    // 3. close() while replacement peer has a pending setParameters() call that rejects afterwards.
    const ch2New = new FakeSenderDataChannel(PLAYBACK_REPORT_CHANNEL);
    pc2New.emitDataChannel(ch2New);
    pc2New.setPacketsSent(0, 0);
    ch2New.emitMessage(reportJson({ timestampMs: 0, packetsReceived: 0, packetsLost: 0, bytesReceived: 0 }));
    await flushMicrotasks();

    // eslint-disable-next-line @typescript-eslint/no-invalid-void-type -- the fake's pending setParameters resolves with no value
    const pendingSetParams = createDeferred<void>();
    pc2New.setParametersSpy.mockReturnValueOnce(pendingSetParams.promise);
    pc2New.setPacketsSent(25, 500);
    ch2New.emitMessage(reportJson({ timestampMs: 500, packetsReceived: 25, packetsLost: 0, bytesReceived: 16_000 }));
    await flushMicrotasks();
    const statsBeforeClose = pc2New.getStatsSpy.mock.calls.length;
    const setParamsBeforeClose = pc2New.setParametersSpy.mock.calls.length;

    session.close();
    pendingSetParams.reject(new Error('late setParameters failure'));
    ch2New.emitMessage(reportJson({ timestampMs: 750, packetsReceived: 38, packetsLost: 0, bytesReceived: 24_320 }));
    ch2New.emitMessage('{invalid');
    await flushMicrotasks();

    expect(pc2New.getStatsSpy).toHaveBeenCalledTimes(statsBeforeClose);
    expect(pc2New.setParametersSpy).toHaveBeenCalledTimes(setParamsBeforeClose);
    expect(onWarning).not.toHaveBeenCalled();
  });

  it('uses the clock of the sender stats, so late reports do not look like a queue', async (): Promise<void> => {
    const peers: FakeSenderPeerConnection[] = [];
    const session = new SenderSession({
      createPeerConnection: (): PeerConnectionType => {
        const pc = new FakeSenderPeerConnection();
        peers.push(pc);
        return pc;
      },
      getIceServers: (): Promise<never[]> => Promise.resolve([]),
    });

    await session.answer('viewer-1', OFFER_WITH_DATACHANNEL_SDP);
    const pc = peers[0];
    if (pc === undefined) {
      throw new Error('Expected FakeSenderPeerConnection');
    }
    const channel = new FakeSenderDataChannel(PLAYBACK_REPORT_CHANNEL);
    pc.emitDataChannel(channel);

    // The two clocks have nothing in common, and every report takes a different time to get here.
    const senderClockOffsetMs = 5_000_000;
    const latenessMs = [0, 0, 240, 480, 480, 240];
    let previousRate = START_BITRATE_BPS;
    for (let step = 1; step <= 20; step += 1) {
      const timeMs = step * 250;
      const readAtMs = timeMs + (latenessMs[step % latenessMs.length] ?? 0);
      const received = Math.floor(timeMs / 20) - 1;
      pc.setPacketsSent(Math.floor(readAtMs / 20), senderClockOffsetMs + readAtMs);
      channel.emitMessage(
        reportJson({ timestampMs: timeMs, packetsReceived: received, packetsLost: 0, bytesReceived: received * 800 }),
      );
      await flushMicrotasks();
      const rate = lastAppliedBitrate(pc) ?? 0;
      expect(rate).toBeGreaterThanOrEqual(previousRate);
      previousRate = rate;
    }
    expect(previousRate).toBeGreaterThan(START_BITRATE_BPS);

    session.close();
  });

  it('removes its listener from the report channel when the viewer is removed', async (): Promise<void> => {
    const peers: FakeSenderPeerConnection[] = [];
    const session = new SenderSession({
      createPeerConnection: (): PeerConnectionType => {
        const pc = new FakeSenderPeerConnection();
        peers.push(pc);
        return pc;
      },
      getIceServers: (): Promise<never[]> => Promise.resolve([]),
    });

    await session.answer('viewer-1', OFFER_WITH_DATACHANNEL_SDP);
    const channel = new FakeSenderDataChannel(PLAYBACK_REPORT_CHANNEL);
    peers[0]?.emitDataChannel(channel);
    expect(channel.listenerCount).toBe(1);

    session.removeViewer('viewer-1');
    expect(channel.listenerCount).toBe(0);

    session.close();
  });
});
