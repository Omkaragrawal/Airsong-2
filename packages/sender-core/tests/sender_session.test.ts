import { describe, expect, it, vi, type Mock } from 'vitest';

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

type FakeSenderPeerOptionsType = {
  initialEncodings?: EncodingParametersType[];
  rejectSetParameters?: boolean;
};

class FakeSenderPeerConnection implements PeerConnectionType {
  public readonly setParametersSpy: Mock<(parameters: SendParametersType) => Promise<void>>;

  public localDescription: { readonly sdp: string } | null = null;

  private readonly transceivers: TransceiverType[];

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
        currentParameters = parameters;
        return Promise.resolve();
      },
    );

    const sender: RtpSenderType = {
      replaceTrack: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
      getParameters: (): SendParametersType => currentParameters,
      setParameters: this.setParametersSpy,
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
    return 'connected';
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

  public addEventListener(): void {
    return undefined;
  }

  public removeEventListener(): void {
    return undefined;
  }

  public close(): void {
    return undefined;
  }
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
