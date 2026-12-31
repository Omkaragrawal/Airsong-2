import { SessionModeEnum } from '@airsong/protocol';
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
