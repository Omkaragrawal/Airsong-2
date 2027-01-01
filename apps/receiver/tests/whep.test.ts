import {
  PLAYBACK_REPORT_CHANNEL,
  PLAYBACK_REPORT_INTERVAL_MS,
  playbackReportSchema,
  SessionModeEnum,
} from '@airsong/protocol';
import { OpusParamsConst } from '@airsong/sender-core';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { connectWhep } from '../src/whep.js';

import { createDeferred, flushMicrotasks } from './helpers/async_helpers.js';
import { installReceiverFetch, sdpResponse, type ReceiverFetchHandleType } from './helpers/fake_browser_apis.js';
import {
  DEFAULT_ICE_CANDIDATE,
  installFakePeerConnections,
  REALISTIC_ANSWER_SDP,
  REALISTIC_OFFER_SDP,
} from './helpers/fake_peer_connection.js';

function countTokenMatches(sdp: string, token: string): number {
  const escaped = token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return sdp.match(new RegExp(`(?:^|[;\\s])${escaped}(?=[;\\r\\n]|$)`, 'g'))?.length ?? 0;
}

describe('connectWhep', (): void => {
  let fetchHandle: ReceiverFetchHandleType | null = null;

  afterEach((): void => {
    fetchHandle?.restore();
    fetchHandle = null;
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('tunes the offer before setLocalDescription and POSTs gathered candidates with stereo=1 once', async (): Promise<void> => {
    const registry = installFakePeerConnections({ manualGathering: true });
    fetchHandle = installReceiverFetch((req): Promise<Response> => {
      if (req.method === 'POST' && req.url === '/api/sessions/ABCDEF/whep?name=Living+Room') {
        return Promise.resolve(sdpResponse(REALISTIC_ANSWER_SDP, '/api/sessions/ABCDEF/whep/v1'));
      }
      return Promise.resolve(new Response(null, { status: 404 }));
    });

    const connectPromise = connectWhep({
      mode: SessionModeEnum.WEB,
      code: 'ABCDEF',
      name: 'Living Room',
      iceServers: [],
      onTrack: (): void => undefined,
      onConnectionStateChange: (): void => undefined,
    });
    await flushMicrotasks();

    const pc = registry.instances[0];
    if (pc === undefined) {
      throw new Error('Expected RTCPeerConnection to be constructed');
    }

    expect(pc.localDescriptionCalls).toHaveLength(1);
    const localSdp = pc.localDescriptionCalls[0]?.sdp ?? '';
    expect(countTokenMatches(localSdp, `stereo=${String(OpusParamsConst.RECEIVER.stereo)}`)).toBe(1);
    expect(fetchHandle.requests).toHaveLength(0);

    pc.completeGathering([DEFAULT_ICE_CANDIDATE]);
    const handle = await connectPromise;

    expect(fetchHandle.requests).toHaveLength(1);
    const postRequest = fetchHandle.requests[0];
    if (postRequest === undefined) {
      throw new Error('Expected WHEP POST request');
    }
    expect(postRequest.method).toBe('POST');
    expect(postRequest.url).toBe('/api/sessions/ABCDEF/whep?name=Living+Room');
    expect(countTokenMatches(postRequest.body ?? '', 'stereo=1')).toBe(1);
    expect(postRequest.body).toContain(DEFAULT_ICE_CANDIDATE);
    expect(pc.remoteDescription?.sdp).toBe(REALISTIC_ANSWER_SDP);
    expect(handle.location).toBe('/api/sessions/ABCDEF/whep/v1');
  });

  it('keeps stereo=1 once when the browser offer already carries stereo=0', async (): Promise<void> => {
    const offerWithStereoZero = REALISTIC_OFFER_SDP.replace(
      'a=fmtp:111 minptime=10;useinbandfec=1',
      'a=fmtp:111 minptime=10;stereo=0;useinbandfec=1',
    );
    const registry = installFakePeerConnections({ offerSdp: offerWithStereoZero });
    fetchHandle = installReceiverFetch((): Promise<Response> => {
      return Promise.resolve(sdpResponse(REALISTIC_ANSWER_SDP, '/api/whep/v1'));
    });

    await connectWhep({
      mode: SessionModeEnum.LOCAL,
      code: '123456',
      name: '',
      iceServers: [],
      onTrack: (): void => undefined,
      onConnectionStateChange: (): void => undefined,
    });

    const pc = registry.instances[0];
    const postRequest = fetchHandle.requests[0];
    expect(countTokenMatches(pc?.localDescriptionCalls[0]?.sdp ?? '', 'stereo=1')).toBe(1);
    expect(countTokenMatches(postRequest?.body ?? '', 'stereo=0')).toBe(0);
    expect(countTokenMatches(postRequest?.body ?? '', 'stereo=1')).toBe(1);
    expect(postRequest?.url).toBe('/api/whep?k=123456');
  });

  it('falls back to the untouched offer if setLocalDescription refuses the tuned one and still POSTs stereo=1 once', async (): Promise<void> => {
    const registry = installFakePeerConnections({
      manualGathering: true,
      shouldRefuseLocalDescription: (description): boolean => (description.sdp ?? '').includes('stereo=1'),
    });
    fetchHandle = installReceiverFetch((req): Promise<Response> => {
      if (req.method === 'POST' && req.url === '/api/sessions/ABCDEF/whep') {
        return Promise.resolve(sdpResponse(REALISTIC_ANSWER_SDP, '/api/sessions/ABCDEF/whep/v1'));
      }
      return Promise.resolve(new Response(null, { status: 404 }));
    });

    const connectPromise = connectWhep({
      mode: SessionModeEnum.WEB,
      code: 'ABCDEF',
      name: '',
      iceServers: [],
      onTrack: (): void => undefined,
      onConnectionStateChange: (): void => undefined,
    });
    await flushMicrotasks();

    const pc = registry.instances[0];
    if (pc === undefined) {
      throw new Error('Expected RTCPeerConnection to be constructed');
    }

    expect(pc.localDescriptionCalls).toHaveLength(2);
    expect(countTokenMatches(pc.localDescriptionCalls[0]?.sdp ?? '', 'stereo=1')).toBe(1);
    expect(countTokenMatches(pc.localDescriptionCalls[1]?.sdp ?? '', 'stereo=1')).toBe(0);
    expect(pc.localDescriptionCalls[1]?.sdp).toBe(REALISTIC_OFFER_SDP);
    expect(pc.close).not.toHaveBeenCalled();

    pc.completeGathering([DEFAULT_ICE_CANDIDATE]);
    const handle = await connectPromise;

    expect(fetchHandle.requests).toHaveLength(1);
    const postedSdp = fetchHandle.requests[0]?.body ?? '';
    expect(countTokenMatches(postedSdp, 'stereo=1')).toBe(1);
    expect(postedSdp).toContain(DEFAULT_ICE_CANDIDATE);
    expect(pc.remoteDescription?.sdp).toBe(REALISTIC_ANSWER_SDP);
    expect(handle.location).toBe('/api/sessions/ABCDEF/whep/v1');
  });

  it('fails and closes the connection when setLocalDescription refuses both tuned and untouched offers', async (): Promise<void> => {
    const registry = installFakePeerConnections({
      shouldRefuseLocalDescription: (): boolean => true,
    });
    fetchHandle = installReceiverFetch((): Promise<Response> => {
      return Promise.resolve(sdpResponse(REALISTIC_ANSWER_SDP, '/api/sessions/ABCDEF/whep/v1'));
    });

    let caught: unknown;
    try {
      await connectWhep({
        mode: SessionModeEnum.WEB,
        code: 'ABCDEF',
        name: '',
        iceServers: [],
        onTrack: (): void => undefined,
        onConnectionStateChange: (): void => undefined,
      });
    } catch (error) {
      caught = error;
    }

    const pc = registry.instances[0];
    expect(caught).toBeInstanceOf(Error);
    expect(pc?.localDescriptionCalls).toHaveLength(2);
    expect(pc?.close).toHaveBeenCalledTimes(1);
    expect(fetchHandle.requests).toHaveLength(0);
  });

  it('closes the peer connection at once when aborted while gathering ICE candidates', async (): Promise<void> => {
    const registry = installFakePeerConnections({ manualGathering: true });
    const abortController = new AbortController();
    fetchHandle = installReceiverFetch((): Promise<Response> => {
      return Promise.resolve(sdpResponse(REALISTIC_ANSWER_SDP, '/api/sessions/ABCDEF/whep/v1'));
    });

    let caught: unknown;
    const connectPromise = connectWhep(
      {
        mode: SessionModeEnum.WEB,
        code: 'ABCDEF',
        name: '',
        iceServers: [],
        onTrack: (): void => undefined,
        onConnectionStateChange: (): void => undefined,
      },
      abortController.signal,
    ).catch((error: unknown): null => {
      caught = error;
      return null;
    });
    await flushMicrotasks();

    const pc = registry.instances[0];
    if (pc === undefined) {
      throw new Error('Expected RTCPeerConnection to be constructed');
    }
    expect(pc.iceGatheringState).toBe('gathering');
    expect(pc.close).not.toHaveBeenCalled();

    abortController.abort();
    expect(pc.close).toHaveBeenCalledTimes(1);

    pc.completeGathering([DEFAULT_ICE_CANDIDATE]);
    const result = await connectPromise;

    expect(result).toBeNull();
    expect(caught).toBeInstanceOf(Error);
    expect(fetchHandle.requests).toHaveLength(0);
  });

  it('closes the peer connection at once when aborted while waiting for the WHEP answer', async (): Promise<void> => {
    const registry = installFakePeerConnections();
    const abortController = new AbortController();
    const pendingWhep = createDeferred<Response>();
    fetchHandle = installReceiverFetch((req): Promise<Response> => {
      if (req.method === 'POST') {
        return pendingWhep.promise;
      }
      return Promise.resolve(new Response(null, { status: 204 }));
    });

    let caught: unknown;
    const connectPromise = connectWhep(
      {
        mode: SessionModeEnum.WEB,
        code: 'ABCDEF',
        name: '',
        iceServers: [],
        onTrack: (): void => undefined,
        onConnectionStateChange: (): void => undefined,
      },
      abortController.signal,
    ).catch((error: unknown): null => {
      caught = error;
      return null;
    });
    await flushMicrotasks();

    const pc = registry.instances[0];
    if (pc === undefined) {
      throw new Error('Expected RTCPeerConnection to be constructed');
    }
    expect(fetchHandle.requests.filter((req): boolean => req.method === 'POST')).toHaveLength(1);
    expect(pc.close).not.toHaveBeenCalled();

    abortController.abort();
    expect(pc.close).toHaveBeenCalledTimes(1);

    pendingWhep.resolve(sdpResponse(REALISTIC_ANSWER_SDP, '/api/sessions/ABCDEF/whep/v1'));
    const result = await connectPromise;

    expect(result).toBeNull();
    expect(caught).toBeInstanceOf(Error);
  });

  it('closes the peer once and sends one DELETE when 201 with Location arrives after abort', async (): Promise<void> => {
    const registry = installFakePeerConnections();
    const abortController = new AbortController();
    const pendingWhep = createDeferred<Response>();
    fetchHandle = installReceiverFetch((req): Promise<Response> => {
      if (req.method === 'POST') {
        return pendingWhep.promise;
      }
      return Promise.resolve(new Response(null, { status: 204 }));
    });

    let caught: unknown;
    const connectPromise = connectWhep(
      {
        mode: SessionModeEnum.WEB,
        code: 'ABCDEF',
        name: '',
        iceServers: [],
        onTrack: (): void => undefined,
        onConnectionStateChange: (): void => undefined,
      },
      abortController.signal,
    ).catch((error: unknown): null => {
      caught = error;
      return null;
    });
    await flushMicrotasks();

    const pc = registry.instances[0];
    if (pc === undefined) {
      throw new Error('Expected RTCPeerConnection to be constructed');
    }
    expect(fetchHandle.requests.filter((req): boolean => req.method === 'POST')).toHaveLength(1);
    expect(pc.close).not.toHaveBeenCalled();

    abortController.abort();
    expect(pc.close).toHaveBeenCalledTimes(1);

    pendingWhep.resolve(sdpResponse(REALISTIC_ANSWER_SDP, '/api/sessions/ABCDEF/whep/v1'));
    const result = await connectPromise;
    await flushMicrotasks();

    expect(result).toBeNull();
    expect(caught).toBeInstanceOf(Error);
    expect(pc.close).toHaveBeenCalledTimes(1);
    const deleteRequests = fetchHandle.requests.filter((req): boolean => req.method === 'DELETE');
    expect(deleteRequests).toHaveLength(1);
    expect(deleteRequests[0]?.url).toBe('/api/sessions/ABCDEF/whep/v1');
  });
});

describe('connectWhep data channel reporting', (): void => {
  let fetchHandle: ReceiverFetchHandleType | null = null;

  afterEach((): void => {
    fetchHandle?.restore();
    fetchHandle = null;
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('creates playback-report channel before createOffer() with ordered false and maxRetransmits 0', async (): Promise<void> => {
    const registry = installFakePeerConnections();
    fetchHandle = installReceiverFetch((): Promise<Response> => {
      return Promise.resolve(sdpResponse(REALISTIC_ANSWER_SDP, '/api/sessions/ABCDEF/whep/v1'));
    });

    const handle = await connectWhep({
      mode: SessionModeEnum.WEB,
      code: 'ABCDEF',
      name: '',
      iceServers: [],
      onTrack: (): void => undefined,
      onConnectionStateChange: (): void => undefined,
    });

    const pc = registry.instances[0];
    if (pc === undefined) {
      throw new Error('Expected RTCPeerConnection');
    }

    expect(pc.createDataChannel).toHaveBeenCalledTimes(1);
    expect(pc.createDataChannel).toHaveBeenCalledWith(PLAYBACK_REPORT_CHANNEL, {
      ordered: false,
      maxRetransmits: 0,
    });
    const createDcOrder = pc.createDataChannel?.mock.invocationCallOrder[0] ?? Number.POSITIVE_INFINITY;
    const createOfferOrder = pc.createOffer.mock.invocationCallOrder[0] ?? 0;
    expect(createDcOrder).toBeLessThan(createOfferOrder);

    const dc = pc.dataChannels[0];
    expect(dc?.label).toBe(PLAYBACK_REPORT_CHANNEL);
    expect(dc?.ordered).toBe(false);
    expect(dc?.maxRetransmits).toBe(0);

    handle.close();
  });

  it('sends reports from readInboundAudio() at PLAYBACK_REPORT_INTERVAL_MS and skips empty stats', async (): Promise<void> => {
    vi.useFakeTimers();
    const registry = installFakePeerConnections({
      initialStats: { timestamp: 1000, packetsReceived: 50, packetsLost: -2, bytesReceived: 6400 },
    });
    fetchHandle = installReceiverFetch((): Promise<Response> => {
      return Promise.resolve(sdpResponse(REALISTIC_ANSWER_SDP, '/api/sessions/ABCDEF/whep/v1'));
    });

    const handle = await connectWhep({
      mode: SessionModeEnum.WEB,
      code: 'ABCDEF',
      name: '',
      iceServers: [],
      onTrack: (): void => undefined,
      onConnectionStateChange: (): void => undefined,
    });
    await flushMicrotasks();

    const pc = registry.instances[0];
    const dc = pc?.dataChannels[0];
    if (pc === undefined || dc === undefined) {
      throw new Error('Expected peer connection and data channel');
    }

    // Channel starts connecting: direct send() throws like a real RTCDataChannel and no reports are sent yet.
    expect(dc.readyState).toBe('connecting');
    expect((): void => {
      dc.send('probe');
    }).toThrow();
    await vi.advanceTimersByTimeAsync(PLAYBACK_REPORT_INTERVAL_MS * 2);
    await flushMicrotasks();
    expect(dc.sent).toHaveLength(0);

    // Without an inbound audio report nothing is sent even when open.
    pc.setOmitInboundAudioStats(true);
    dc.open();
    await flushMicrotasks();
    await vi.advanceTimersByTimeAsync(PLAYBACK_REPORT_INTERVAL_MS * 2);
    await flushMicrotasks();
    expect(dc.sent).toHaveLength(0);

    // Once inbound audio stats exist, each interval tick sends a schema-valid report.
    pc.setOmitInboundAudioStats(false);
    await vi.advanceTimersByTimeAsync(PLAYBACK_REPORT_INTERVAL_MS);
    await flushMicrotasks();
    expect(dc.sent).toHaveLength(1);

    const firstParsed = playbackReportSchema.safeParse(JSON.parse(dc.sent[0] ?? ''));
    expect(firstParsed.success).toBe(true);
    if (firstParsed.success) {
      expect(firstParsed.data).toEqual({
        timestampMs: 1000,
        packetsReceived: 50,
        packetsLost: -2,
        bytesReceived: 6400,
      });
    }

    pc.setStats({ timestamp: 1250, packetsReceived: 62, packetsLost: 1, bytesReceived: 7936 });
    await vi.advanceTimersByTimeAsync(PLAYBACK_REPORT_INTERVAL_MS);
    await flushMicrotasks();
    expect(dc.sent).toHaveLength(2);

    const secondParsed = playbackReportSchema.safeParse(JSON.parse(dc.sent[1] ?? ''));
    expect(secondParsed.success).toBe(true);
    if (secondParsed.success) {
      expect(secondParsed.data).toEqual({
        timestampMs: 1250,
        packetsReceived: 62,
        packetsLost: 1,
        bytesReceived: 7936,
      });
    }

    handle.close();
  });

  it('keeps one stats read in flight and retries on the next tick after read or send failures', async (): Promise<void> => {
    vi.useFakeTimers();
    const registry = installFakePeerConnections({
      initialStats: { timestamp: 500, packetsReceived: 25, packetsLost: 0, bytesReceived: 3200 },
    });
    fetchHandle = installReceiverFetch((): Promise<Response> => {
      return Promise.resolve(sdpResponse(REALISTIC_ANSWER_SDP, '/api/sessions/ABCDEF/whep/v1'));
    });

    const handle = await connectWhep({
      mode: SessionModeEnum.WEB,
      code: 'ABCDEF',
      name: '',
      iceServers: [],
      onTrack: (): void => undefined,
      onConnectionStateChange: (): void => undefined,
    });
    await flushMicrotasks();

    const pc = registry.instances[0];
    const dc = pc?.dataChannels[0];
    if (pc === undefined || dc === undefined) {
      throw new Error('Expected peer connection and data channel');
    }

    const slowStats = createDeferred<RTCStatsReport>();
    pc.getStats.mockReturnValueOnce(slowStats.promise);

    dc.open();
    await flushMicrotasks();
    await vi.advanceTimersByTimeAsync(PLAYBACK_REPORT_INTERVAL_MS);
    await flushMicrotasks();

    const callsDuringSlowRead = pc.getStats.mock.calls.length;
    expect(callsDuringSlowRead).toBe(1);

    // Additional ticks while getStats() is still pending are skipped.
    await vi.advanceTimersByTimeAsync(PLAYBACK_REPORT_INTERVAL_MS * 3);
    await flushMicrotasks();
    expect(pc.getStats).toHaveBeenCalledTimes(callsDuringSlowRead);

    slowStats.resolve(
      new Map<string, Record<string, unknown>>([
        [
          'inbound-audio',
          {
            type: 'inbound-rtp',
            kind: 'audio',
            timestamp: 750,
            packetsReceived: 37,
            packetsLost: 0,
            bytesReceived: 4736,
          },
        ],
      ]),
    );
    await flushMicrotasks();
    expect(dc.sent.length).toBeGreaterThanOrEqual(1);
    const sentBeforeFailures = dc.sent.length;

    // A failing getStats() is ignored and the next tick succeeds.
    pc.getStats.mockRejectedValueOnce(new Error('temporary stats error'));
    await vi.advanceTimersByTimeAsync(PLAYBACK_REPORT_INTERVAL_MS);
    await flushMicrotasks();
    expect(dc.sent).toHaveLength(sentBeforeFailures);

    await vi.advanceTimersByTimeAsync(PLAYBACK_REPORT_INTERVAL_MS);
    await flushMicrotasks();
    expect(dc.sent).toHaveLength(sentBeforeFailures + 1);

    // A failing send() is ignored and the next tick succeeds.
    dc.send.mockImplementationOnce((): void => {
      throw new Error('temporary send error');
    });
    await vi.advanceTimersByTimeAsync(PLAYBACK_REPORT_INTERVAL_MS);
    await flushMicrotasks();
    expect(dc.sent).toHaveLength(sentBeforeFailures + 1);

    await vi.advanceTimersByTimeAsync(PLAYBACK_REPORT_INTERVAL_MS);
    await flushMicrotasks();
    expect(dc.sent).toHaveLength(sentBeforeFailures + 2);

    handle.close();
  });

  it('stops the report timer on channel close, handle close, abort, and failure', async (): Promise<void> => {
    vi.useFakeTimers();
    const registry = installFakePeerConnections({
      initialStats: { timestamp: 1000, packetsReceived: 50, packetsLost: 0, bytesReceived: 6400 },
    });
    fetchHandle = installReceiverFetch((): Promise<Response> => {
      return Promise.resolve(sdpResponse(REALISTIC_ANSWER_SDP, '/api/sessions/ABCDEF/whep/v1'));
    });

    // 1. Closing the data channel stops future reads and discards an in-flight read.
    const handle1 = await connectWhep({
      mode: SessionModeEnum.WEB,
      code: 'ABCDEF',
      name: '',
      iceServers: [],
      onTrack: (): void => undefined,
      onConnectionStateChange: (): void => undefined,
    });
    await flushMicrotasks();

    const pc1 = registry.instances[0];
    const dc1 = pc1?.dataChannels[0];
    if (pc1 === undefined || dc1 === undefined) {
      throw new Error('Expected first peer connection and data channel');
    }
    dc1.open();
    await flushMicrotasks();
    await vi.advanceTimersByTimeAsync(PLAYBACK_REPORT_INTERVAL_MS);
    await flushMicrotasks();
    expect(dc1.sent.length).toBeGreaterThanOrEqual(1);

    const pendingStats1 = createDeferred<RTCStatsReport>();
    pc1.getStats.mockReturnValueOnce(pendingStats1.promise);
    await vi.advanceTimersByTimeAsync(PLAYBACK_REPORT_INTERVAL_MS);
    await flushMicrotasks();
    const sentBeforeChannelClose = dc1.sent.length;

    dc1.close();
    const statsCountOnChannelClose = pc1.getStats.mock.calls.length;
    pendingStats1.resolve(
      new Map<string, Record<string, unknown>>([
        [
          'inbound-audio',
          {
            type: 'inbound-rtp',
            kind: 'audio',
            timestamp: 1500,
            packetsReceived: 75,
            packetsLost: 0,
            bytesReceived: 9600,
          },
        ],
      ]),
    );
    await vi.advanceTimersByTimeAsync(PLAYBACK_REPORT_INTERVAL_MS * 10);
    await flushMicrotasks();
    expect(pc1.getStats).toHaveBeenCalledTimes(statsCountOnChannelClose);
    expect(dc1.sent).toHaveLength(sentBeforeChannelClose);
    handle1.close();

    // 2. handle.close() stops future reads and discards an in-flight read.
    const handle2 = await connectWhep({
      mode: SessionModeEnum.WEB,
      code: 'ABCDEF',
      name: '',
      iceServers: [],
      onTrack: (): void => undefined,
      onConnectionStateChange: (): void => undefined,
    });
    await flushMicrotasks();

    const pc2 = registry.instances[1];
    const dc2 = pc2?.dataChannels[0];
    if (pc2 === undefined || dc2 === undefined) {
      throw new Error('Expected second peer connection and data channel');
    }
    dc2.open();
    await flushMicrotasks();
    await vi.advanceTimersByTimeAsync(PLAYBACK_REPORT_INTERVAL_MS);
    await flushMicrotasks();

    const pendingStats2 = createDeferred<RTCStatsReport>();
    pc2.getStats.mockReturnValueOnce(pendingStats2.promise);
    await vi.advanceTimersByTimeAsync(PLAYBACK_REPORT_INTERVAL_MS);
    await flushMicrotasks();
    const sentBeforeHandleClose = dc2.sent.length;

    handle2.close();
    const statsCountOnHandleClose = pc2.getStats.mock.calls.length;
    pendingStats2.resolve(
      new Map<string, Record<string, unknown>>([
        [
          'inbound-audio',
          {
            type: 'inbound-rtp',
            kind: 'audio',
            timestamp: 1500,
            packetsReceived: 75,
            packetsLost: 0,
            bytesReceived: 9600,
          },
        ],
      ]),
    );
    await vi.advanceTimersByTimeAsync(PLAYBACK_REPORT_INTERVAL_MS * 10);
    await flushMicrotasks();
    expect(pc2.getStats).toHaveBeenCalledTimes(statsCountOnHandleClose);
    expect(dc2.sent).toHaveLength(sentBeforeHandleClose);

    // 3. Aborted attempt stops the timer even if the channel opened mid-attempt.
    fetchHandle.restore();
    const pendingWhepAbort = createDeferred<Response>();
    fetchHandle = installReceiverFetch((): Promise<Response> => pendingWhepAbort.promise);
    const abortController = new AbortController();
    const abortedPromise = connectWhep(
      {
        mode: SessionModeEnum.WEB,
        code: 'ABCDEF',
        name: '',
        iceServers: [],
        onTrack: (): void => undefined,
        onConnectionStateChange: (): void => undefined,
      },
      abortController.signal,
    ).catch((): null => null);
    await flushMicrotasks();

    const pc3 = registry.instances[2];
    const dc3 = pc3?.dataChannels[0];
    if (pc3 === undefined || dc3 === undefined) {
      throw new Error('Expected third peer connection and data channel');
    }
    dc3.open();
    await flushMicrotasks();
    abortController.abort();

    const statsCountOnAbort = pc3.getStats.mock.calls.length;
    await vi.advanceTimersByTimeAsync(PLAYBACK_REPORT_INTERVAL_MS * 10);
    await flushMicrotasks();
    expect(pc3.getStats).toHaveBeenCalledTimes(statsCountOnAbort);

    // A real fetch ends the request itself once its signal is aborted; the fake one has to be told.
    pendingWhepAbort.reject(new DOMException('The operation was aborted.', 'AbortError'));
    await abortedPromise;

    // 4. Failed attempt stops the timer even if the channel opened before failure.
    fetchHandle.restore();
    const pendingWhepFail = createDeferred<Response>();
    fetchHandle = installReceiverFetch((): Promise<Response> => pendingWhepFail.promise);
    const failedPromise = connectWhep({
      mode: SessionModeEnum.WEB,
      code: 'ABCDEF',
      name: '',
      iceServers: [],
      onTrack: (): void => undefined,
      onConnectionStateChange: (): void => undefined,
    }).catch((): null => null);
    await flushMicrotasks();

    const pc4 = registry.instances[3];
    const dc4 = pc4?.dataChannels[0];
    if (pc4 === undefined || dc4 === undefined) {
      throw new Error('Expected fourth peer connection and data channel');
    }
    dc4.open();
    await flushMicrotasks();
    pendingWhepFail.resolve(new Response(null, { status: 500 }));
    await failedPromise;
    await flushMicrotasks();

    const statsCountOnFail = pc4.getStats.mock.calls.length;
    await vi.advanceTimersByTimeAsync(PLAYBACK_REPORT_INTERVAL_MS * 10);
    await flushMicrotasks();
    expect(pc4.getStats).toHaveBeenCalledTimes(statsCountOnFail);
  });

  it('sends the first report one PLAYBACK_REPORT_INTERVAL_MS after opening, not earlier', async (): Promise<void> => {
    vi.useFakeTimers();
    const registry = installFakePeerConnections({
      initialStats: { timestamp: 1000, packetsReceived: 50, packetsLost: 0, bytesReceived: 6400 },
    });
    fetchHandle = installReceiverFetch((): Promise<Response> => {
      return Promise.resolve(sdpResponse(REALISTIC_ANSWER_SDP, '/api/sessions/ABCDEF/whep/v1'));
    });

    const handle = await connectWhep({
      mode: SessionModeEnum.WEB,
      code: 'ABCDEF',
      name: '',
      iceServers: [],
      onTrack: (): void => undefined,
      onConnectionStateChange: (): void => undefined,
    });
    await flushMicrotasks();

    const pc = registry.instances[0];
    const dc = pc?.dataChannels[0];
    if (pc === undefined || dc === undefined) {
      throw new Error('Expected peer connection and data channel');
    }

    // Channel opens 100 ms after creation; the reporting interval begins on open, not on creation.
    const openDelayMs = 100;
    await vi.advanceTimersByTimeAsync(openDelayMs);
    await flushMicrotasks();
    expect(pc.getStats).not.toHaveBeenCalled();
    expect(dc.sent).toHaveLength(0);

    dc.open();
    await flushMicrotasks();

    await vi.advanceTimersByTimeAsync(PLAYBACK_REPORT_INTERVAL_MS - 1);
    await flushMicrotasks();
    expect(pc.getStats).not.toHaveBeenCalled();
    expect(dc.sent).toHaveLength(0);

    await vi.advanceTimersByTimeAsync(1);
    await flushMicrotasks();
    expect(pc.getStats).toHaveBeenCalledTimes(1);
    expect(dc.sent).toHaveLength(1);

    const parsed = playbackReportSchema.safeParse(JSON.parse(dc.sent[0] ?? ''));
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data).toEqual({
        timestampMs: 1000,
        packetsReceived: 50,
        packetsLost: 0,
        bytesReceived: 6400,
      });
    }

    handle.close();
  });

  it('skips reading and sending while bufferedAmount is above 0 and resumes once 0', async (): Promise<void> => {
    vi.useFakeTimers();
    const registry = installFakePeerConnections({
      initialStats: { timestamp: 1000, packetsReceived: 50, packetsLost: 0, bytesReceived: 6400 },
    });
    fetchHandle = installReceiverFetch((): Promise<Response> => {
      return Promise.resolve(sdpResponse(REALISTIC_ANSWER_SDP, '/api/sessions/ABCDEF/whep/v1'));
    });

    const handle = await connectWhep({
      mode: SessionModeEnum.WEB,
      code: 'ABCDEF',
      name: '',
      iceServers: [],
      onTrack: (): void => undefined,
      onConnectionStateChange: (): void => undefined,
    });
    await flushMicrotasks();

    const pc = registry.instances[0];
    const dc = pc?.dataChannels[0];
    if (pc === undefined || dc === undefined) {
      throw new Error('Expected peer connection and data channel');
    }

    expect(dc.bufferedAmount).toBe(0);
    dc.open();
    await flushMicrotasks();

    await vi.advanceTimersByTimeAsync(PLAYBACK_REPORT_INTERVAL_MS);
    await flushMicrotasks();
    expect(pc.getStats).toHaveBeenCalledTimes(1);
    expect(dc.sent).toHaveLength(1);

    // Non-zero bufferedAmount suppresses both stats reads and sends so old reports do not pile up.
    dc.bufferedAmount = 512;
    await vi.advanceTimersByTimeAsync(PLAYBACK_REPORT_INTERVAL_MS * 2);
    await flushMicrotasks();
    expect(pc.getStats).toHaveBeenCalledTimes(1);
    expect(dc.sent).toHaveLength(1);

    dc.bufferedAmount = 1;
    await vi.advanceTimersByTimeAsync(PLAYBACK_REPORT_INTERVAL_MS);
    await flushMicrotasks();
    expect(pc.getStats).toHaveBeenCalledTimes(1);
    expect(dc.sent).toHaveLength(1);

    dc.bufferedAmount = 0;
    pc.setStats({ timestamp: 2000, packetsReceived: 100, packetsLost: 0, bytesReceived: 12800 });
    await vi.advanceTimersByTimeAsync(PLAYBACK_REPORT_INTERVAL_MS);
    await flushMicrotasks();
    expect(pc.getStats).toHaveBeenCalledTimes(2);
    expect(dc.sent).toHaveLength(2);

    const parsed = playbackReportSchema.safeParse(JSON.parse(dc.sent[1] ?? ''));
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data).toEqual({
        timestampMs: 2000,
        packetsReceived: 100,
        packetsLost: 0,
        bytesReceived: 12800,
      });
    }

    handle.close();
  });

  it('connects and plays normally when createDataChannel is missing or throws', async (): Promise<void> => {
    for (const mode of ['missing', 'throw'] as const) {
      const registry = installFakePeerConnections({ createDataChannelMode: mode });
      fetchHandle = installReceiverFetch((): Promise<Response> => {
        return Promise.resolve(sdpResponse(REALISTIC_ANSWER_SDP, '/api/sessions/ABCDEF/whep/v1'));
      });
      const onTrack = vi.fn<(stream: MediaStream) => void>();

      const handle = await connectWhep({
        mode: SessionModeEnum.WEB,
        code: 'ABCDEF',
        name: '',
        iceServers: [],
        onTrack,
        onConnectionStateChange: (): void => undefined,
      });

      const pc = registry.instances[0];
      if (pc === undefined) {
        throw new Error('Expected RTCPeerConnection');
      }
      expect(pc.remoteDescription?.sdp).toBe(REALISTIC_ANSWER_SDP);
      pc.emitTrack();
      expect(onTrack).toHaveBeenCalledTimes(1);
      handle.close();

      fetchHandle.restore();
      fetchHandle = null;
    }
  });

  it('leaves no timer behind after close()', async (): Promise<void> => {
    vi.useFakeTimers();
    const registry = installFakePeerConnections({
      initialStats: { timestamp: 1000, packetsReceived: 50, packetsLost: 0, bytesReceived: 6400 },
    });
    fetchHandle = installReceiverFetch((): Promise<Response> => {
      return Promise.resolve(sdpResponse(REALISTIC_ANSWER_SDP, '/api/sessions/ABCDEF/whep/v1'));
    });

    const handle = await connectWhep({
      mode: SessionModeEnum.WEB,
      code: 'ABCDEF',
      name: '',
      iceServers: [],
      onTrack: (): void => undefined,
      onConnectionStateChange: (): void => undefined,
    });
    await flushMicrotasks();
    const timersBefore = vi.getTimerCount();
    registry.instances[0]?.dataChannels[0]?.open();
    expect(vi.getTimerCount()).toBe(timersBefore + 1);

    handle.close();
    await flushMicrotasks();
    expect(vi.getTimerCount()).toBe(timersBefore);
  });
});
