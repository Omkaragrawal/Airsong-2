import { vi, type Mock } from 'vitest';

export const DEFAULT_ICE_CANDIDATE = 'a=candidate:1 1 udp 2122260223 192.168.1.20 54321 typ host';

export const REALISTIC_OFFER_SDP = [
  'v=0',
  'o=- 123456789 2 IN IP4 127.0.0.1',
  's=-',
  't=0 0',
  'a=group:BUNDLE 0',
  'm=audio 9 UDP/TLS/RTP/SAVPF 111 63',
  'c=IN IP4 0.0.0.0',
  'a=rtcp-mux',
  'a=recvonly',
  'a=mid:0',
  'a=rtpmap:111 opus/48000/2',
  'a=fmtp:111 minptime=10;useinbandfec=1',
  'a=rtpmap:63 red/48000/2',
  '',
].join('\r\n');

export const REALISTIC_ANSWER_SDP = [
  'v=0',
  'o=- 987654321 2 IN IP4 127.0.0.1',
  's=-',
  't=0 0',
  'a=group:BUNDLE 0',
  'm=audio 9 UDP/TLS/RTP/SAVPF 111',
  'c=IN IP4 0.0.0.0',
  'a=rtcp-mux',
  'a=sendonly',
  'a=mid:0',
  'a=rtpmap:111 opus/48000/2',
  'a=fmtp:111 minptime=10;stereo=1;sprop-stereo=1;maxaveragebitrate=256000;useinbandfec=1;usedtx=0',
  '',
].join('\r\n');

export type FakeInboundAudioStatsType = {
  bytesReceived: number;
  packetsReceived: number;
  packetsLost: number;
  jitter: number;
  jitterBufferDelay: number;
  jitterBufferEmittedCount: number;
  timestamp: number;
};

export type FakePeerConnectionOptionsType = {
  offerSdp?: string;
  manualGathering?: boolean;
  shouldRefuseLocalDescription?: (description: RTCSessionDescriptionInit, callCount: number) => boolean;
  initialStats?: Partial<FakeInboundAudioStatsType>;
  omitInboundAudioStats?: boolean;
  createDataChannelMode?: 'normal' | 'missing' | 'throw';
  createDataChannelError?: Error;
};

export type FakePeerConnectionRegistryType = {
  instances: FakePeerConnection[];
  setNextOptions: (options: FakePeerConnectionOptionsType) => void;
};

export class FakeDataChannel {
  public readonly label: string;

  public readonly options: RTCDataChannelInit | undefined;

  public readonly ordered: boolean;

  public readonly maxRetransmits: number | null;

  public readonly sent: string[] = [];

  public readonly send: Mock<(data: string) => void>;

  public readonly close: Mock<() => void>;

  public readyState: RTCDataChannelState = 'connecting';

  public bufferedAmount = 0;

  private readonly events = new EventTarget();

  public constructor(label: string, options?: RTCDataChannelInit) {
    this.label = label;
    this.options = options ? { ...options } : undefined;
    this.ordered = options?.ordered ?? true;
    this.maxRetransmits = options?.maxRetransmits ?? null;
    this.send = vi.fn<(data: string) => void>((data: string): void => {
      if (this.readyState !== 'open') {
        throw new DOMException("RTCDataChannel.readyState is not 'open'", 'InvalidStateError');
      }
      this.sent.push(data);
    });
    this.close = vi.fn<() => void>((): void => {
      if (this.readyState === 'closed') {
        return;
      }
      this.readyState = 'closed';
      this.events.dispatchEvent(new Event('close'));
    });
  }

  public addEventListener(
    type: string,
    listener: EventListenerOrEventListenerObject | null,
    options?: boolean | AddEventListenerOptions,
  ): void {
    this.events.addEventListener(type, listener, options);
  }

  public removeEventListener(
    type: string,
    listener: EventListenerOrEventListenerObject | null,
    options?: boolean | EventListenerOptions,
  ): void {
    this.events.removeEventListener(type, listener, options);
  }

  public dispatchEvent(event: Event): boolean {
    return this.events.dispatchEvent(event);
  }

  public open(): void {
    if (this.readyState !== 'connecting') {
      return;
    }
    this.readyState = 'open';
    this.events.dispatchEvent(new Event('open'));
  }
}

function createStubMediaStream(tracks: MediaStreamTrack[] = []): MediaStream {
  const trackList = [...tracks];
  return {
    getTracks: (): MediaStreamTrack[] => [...trackList],
    getAudioTracks: (): MediaStreamTrack[] => trackList.filter((track): boolean => track.kind === 'audio'),
    getVideoTracks: (): MediaStreamTrack[] => trackList.filter((track): boolean => track.kind === 'video'),
  } as unknown as MediaStream;
}

export class FakePeerConnection {
  public readonly addTransceiver: Mock<(kind: string, init?: RTCRtpTransceiverInit) => void>;

  public readonly createOffer: Mock<() => Promise<RTCSessionDescriptionInit>>;

  public readonly createDataChannel?: Mock<(label: string, options?: RTCDataChannelInit) => RTCDataChannel>;

  public readonly close: Mock<() => void>;

  public readonly getStats: Mock<() => Promise<RTCStatsReport>>;

  public readonly dataChannels: FakeDataChannel[] = [];

  public readonly localDescriptionCalls: RTCSessionDescriptionInit[] = [];

  public readonly remoteDescriptionCalls: RTCSessionDescriptionInit[] = [];

  public localDescription: RTCSessionDescription | null = null;

  public remoteDescription: RTCSessionDescription | null = null;

  public iceGatheringState: RTCIceGatheringState = 'new';

  private readonly events = new EventTarget();

  private readonly options: FakePeerConnectionOptionsType;

  private currentConnectionState: RTCPeerConnectionState = 'new';

  private stats: FakeInboundAudioStatsType;

  private omitInboundAudioStats: boolean;

  private localDescriptionAttempt = 0;

  public constructor(
    public readonly config: RTCConfiguration,
    options: FakePeerConnectionOptionsType = {},
  ) {
    this.options = options;
    this.omitInboundAudioStats = options.omitInboundAudioStats ?? false;
    this.stats = {
      bytesReceived: options.initialStats?.bytesReceived ?? 1000,
      packetsReceived: options.initialStats?.packetsReceived ?? 0,
      packetsLost: options.initialStats?.packetsLost ?? 0,
      jitter: options.initialStats?.jitter ?? 0.005,
      jitterBufferDelay: options.initialStats?.jitterBufferDelay ?? 0.2,
      jitterBufferEmittedCount: options.initialStats?.jitterBufferEmittedCount ?? 10,
      timestamp: options.initialStats?.timestamp ?? 1000,
    };
    this.addTransceiver = vi.fn<(kind: string, init?: RTCRtpTransceiverInit) => void>();
    this.createOffer = vi.fn<() => Promise<RTCSessionDescriptionInit>>((): Promise<RTCSessionDescriptionInit> => {
      return Promise.resolve({
        type: 'offer',
        sdp: this.options.offerSdp ?? REALISTIC_OFFER_SDP,
      });
    });
    if (options.createDataChannelMode !== 'missing') {
      this.createDataChannel = vi.fn<(label: string, channelOptions?: RTCDataChannelInit) => RTCDataChannel>(
        (label: string, channelOptions?: RTCDataChannelInit): RTCDataChannel => {
          if (options.createDataChannelMode === 'throw') {
            throw options.createDataChannelError ?? new DOMException('Data channels unsupported', 'NotSupportedError');
          }
          const channel = new FakeDataChannel(label, channelOptions);
          this.dataChannels.push(channel);
          return channel as unknown as RTCDataChannel;
        },
      );
    }
    this.close = vi.fn<() => void>((): void => {
      this.currentConnectionState = 'closed';
    });
    this.getStats = vi.fn<() => Promise<RTCStatsReport>>((): Promise<RTCStatsReport> => {
      if (this.omitInboundAudioStats) {
        return Promise.resolve(new Map<string, Record<string, unknown>>() as unknown as RTCStatsReport);
      }
      const report = new Map<string, Record<string, unknown>>([
        [
          'inbound-audio',
          {
            id: 'inbound-audio',
            type: 'inbound-rtp',
            kind: 'audio',
            bytesReceived: this.stats.bytesReceived,
            packetsReceived: this.stats.packetsReceived,
            packetsLost: this.stats.packetsLost,
            jitter: this.stats.jitter,
            jitterBufferDelay: this.stats.jitterBufferDelay,
            jitterBufferEmittedCount: this.stats.jitterBufferEmittedCount,
            timestamp: this.stats.timestamp,
          },
        ],
      ]);
      return Promise.resolve(report as unknown as RTCStatsReport);
    });
  }

  public get connectionState(): RTCPeerConnectionState {
    return this.currentConnectionState;
  }

  public addEventListener(
    type: string,
    listener: EventListenerOrEventListenerObject | null,
    options?: boolean | AddEventListenerOptions,
  ): void {
    this.events.addEventListener(type, listener, options);
  }

  public removeEventListener(
    type: string,
    listener: EventListenerOrEventListenerObject | null,
    options?: boolean | EventListenerOptions,
  ): void {
    this.events.removeEventListener(type, listener, options);
  }

  public dispatchEvent(event: Event): boolean {
    return this.events.dispatchEvent(event);
  }

  public setLocalDescription(description: RTCSessionDescriptionInit): Promise<void> {
    this.localDescriptionAttempt += 1;
    this.localDescriptionCalls.push({ ...description });
    const shouldRefuse =
      this.options.shouldRefuseLocalDescription?.(description, this.localDescriptionAttempt) ?? false;
    if (shouldRefuse) {
      return Promise.reject(new DOMException('Unsupported SDP format parameters', 'OperationError'));
    }
    this.localDescription = {
      type: description.type,
      sdp: description.sdp ?? '',
    } as RTCSessionDescription;
    this.iceGatheringState = 'gathering';
    if (this.options.manualGathering !== true) {
      queueMicrotask((): void => {
        if (this.isGathering()) {
          this.completeGathering();
        }
      });
    }
    return Promise.resolve();
  }

  private isGathering(): boolean {
    return this.currentConnectionState !== 'closed' && this.iceGatheringState === 'gathering';
  }

  public setRemoteDescription(description: RTCSessionDescriptionInit): Promise<void> {
    this.remoteDescriptionCalls.push({ ...description });
    this.remoteDescription = {
      type: description.type,
      sdp: description.sdp ?? '',
    } as RTCSessionDescription;
    return Promise.resolve();
  }

  public completeGathering(candidates: string[] = [DEFAULT_ICE_CANDIDATE]): void {
    if (this.localDescription !== null && candidates.length > 0) {
      const baseSdp = this.localDescription.sdp.replace(/\r?\n$/, '');
      const lineBreak = baseSdp.includes('\r\n') ? '\r\n' : '\n';
      const nextSdp = `${baseSdp}${lineBreak}${candidates.join(lineBreak)}${lineBreak}`;
      this.localDescription = {
        type: this.localDescription.type,
        sdp: nextSdp,
      } as RTCSessionDescription;
    }
    this.iceGatheringState = 'complete';
    this.events.dispatchEvent(new Event('icegatheringstatechange'));
  }

  public setConnectionState(next: RTCPeerConnectionState, emitEvent = true): void {
    this.currentConnectionState = next;
    if (emitEvent) {
      this.events.dispatchEvent(new Event('connectionstatechange'));
    }
  }

  public emitTrack(stream?: MediaStream): void {
    const fakeTrack = { kind: 'audio', stop: vi.fn<() => void>() } as unknown as MediaStreamTrack;
    const resolvedStream = stream ?? createStubMediaStream([fakeTrack]);
    const event = new Event('track');
    Object.defineProperties(event, {
      track: { value: fakeTrack, enumerable: true },
      streams: { value: [resolvedStream], enumerable: true },
    });
    this.events.dispatchEvent(event);
  }

  public setStats(next: Partial<FakeInboundAudioStatsType>): void {
    this.stats = { ...this.stats, ...next };
  }

  public setOmitInboundAudioStats(omit: boolean): void {
    this.omitInboundAudioStats = omit;
  }
}

export function installFakePeerConnections(
  defaultOptions: FakePeerConnectionOptionsType = {},
): FakePeerConnectionRegistryType {
  const instances: FakePeerConnection[] = [];
  let pendingNextOptions: FakePeerConnectionOptionsType | null = null;

  class TrackedPeerConnection extends FakePeerConnection {
    public constructor(config: RTCConfiguration) {
      const nextOptions = pendingNextOptions ?? defaultOptions;
      pendingNextOptions = null;
      super(config, nextOptions);
      instances.push(this);
    }
  }

  vi.stubGlobal('RTCPeerConnection', TrackedPeerConnection);
  if (typeof globalThis.MediaStream === 'undefined') {
    class StubMediaStream {
      private readonly tracks: MediaStreamTrack[];

      public constructor(tracks: MediaStreamTrack[] = []) {
        this.tracks = [...tracks];
      }

      public getTracks(): MediaStreamTrack[] {
        return [...this.tracks];
      }

      public getAudioTracks(): MediaStreamTrack[] {
        return this.tracks.filter((track): boolean => track.kind === 'audio');
      }

      public getVideoTracks(): MediaStreamTrack[] {
        return this.tracks.filter((track): boolean => track.kind === 'video');
      }
    }
    vi.stubGlobal('MediaStream', StubMediaStream);
  }

  return {
    instances,
    setNextOptions: (options: FakePeerConnectionOptionsType): void => {
      pendingNextOptions = options;
    },
  };
}
