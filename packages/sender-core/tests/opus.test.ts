import { describe, expect, it } from 'vitest';

import { OPUS_BITRATE_BPS, OpusParamsConst, tuneOpusSdp } from '../src/opus.js';

const BASE_OPUS_SDP = [
  'v=0',
  'o=- 1 2 IN IP4 127.0.0.1',
  's=-',
  't=0 0',
  'm=audio 9 UDP/TLS/RTP/SAVPF 111 0',
  'a=rtpmap:111 opus/48000/2',
  'a=fmtp:111 minptime=10;useinbandfec=1',
  'a=rtpmap:0 PCMU/8000',
  'm=video 9 UDP/TLS/RTP/SAVPF 111',
  'a=rtpmap:111 VP8/90000',
  'a=fmtp:111 max-fr=30',
  '',
].join('\r\n');

describe('opus', (): void => {
  it('exports OPUS_BITRATE_BPS and uses it for OpusParamsConst.SENDER.maxaveragebitrate', (): void => {
    expect(OPUS_BITRATE_BPS).toBe(510_000);
    expect(OpusParamsConst.SENDER.maxaveragebitrate).toBe(OPUS_BITRATE_BPS);
  });

  it('tunes audio Opus fmtp with sender parameters including OPUS_BITRATE_BPS without touching video', (): void => {
    const tuned = tuneOpusSdp(BASE_OPUS_SDP, OpusParamsConst.SENDER);
    const lines = tuned.split('\r\n');
    const audioFmtp = lines.find((line, index): boolean => line.startsWith('a=fmtp:111 ') && index < 8);
    const videoFmtp = lines.find((line, index): boolean => line.startsWith('a=fmtp:111 ') && index > 8);

    const expectedBitrate = `maxaveragebitrate=${String(OPUS_BITRATE_BPS)}`;
    expect(audioFmtp).toBe(`a=fmtp:111 minptime=10;useinbandfec=1;stereo=1;sprop-stereo=1;${expectedBitrate};usedtx=0`);
    expect(videoFmtp).toBe('a=fmtp:111 max-fr=30');
  });

  it('replaces an existing maxaveragebitrate instead of writing two copies', (): void => {
    const priorSdp = BASE_OPUS_SDP.replace(
      'a=fmtp:111 minptime=10;useinbandfec=1',
      'a=fmtp:111 minptime=10;maxaveragebitrate=64000;useinbandfec=1',
    );

    const tuned = tuneOpusSdp(priorSdp, OpusParamsConst.SENDER);
    const matches = tuned.match(/maxaveragebitrate=\d+/g) ?? [];

    expect(matches).toEqual([`maxaveragebitrate=${String(OPUS_BITRATE_BPS)}`]);
  });
});
