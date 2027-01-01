import {
  ErrorCodeEnum,
  type IceServerType,
  PLAYBACK_REPORT_CHANNEL,
  type PlaybackReportType,
  playbackReportSchema,
} from '@airsong/protocol';

import { BitrateController, MIN_BITRATE_BPS, START_BITRATE_BPS } from './bitrate_controller.js';
import { waitForIceGathering } from './gather.js';
import { OPUS_BITRATE_BPS, OpusParamsConst, tuneOpusSdp } from './opus.js';
import { SenderError } from './sender_error.js';
import {
  type CreatePeerConnectionType,
  type DataChannelEventType,
  type DataChannelType,
  type MediaTrackType,
  type PeerConnectionType,
  type RtpSenderType,
  type SendParametersType,
  type StatsReportType,
} from './webrtc_types.js';

/** Default limit on receivers per session. Each one is a separate encode and upload on the sender. */
export const MAX_VIEWERS = 5;

export enum ViewerStateEnum {
  CONNECTING = 'CONNECTING',
  CONNECTED = 'CONNECTED',
  DISCONNECTED = 'DISCONNECTED',
}

export type ViewerType = {
  id: string;
  name: string;
  state: ViewerStateEnum;
};

export type ViewerChangeListenerType = (viewers: ViewerType[]) => void;

/** Receives problems the session recovered from, so the app can log or show them. */
export type WarningListenerType = (message: string, cause?: unknown) => void;

/** The result of {@link SenderSession.answer}: the answer SDP plus the attempt's generation. */
export type AnswerResultType = {
  sdp: string;
  /** Identifies this connection attempt; pass to {@link SenderSession.removeViewerIfCurrent}. */
  generation: number;
};

export type SenderSessionOptionsType = {
  createPeerConnection: CreatePeerConnectionType;
  getIceServers: () => Promise<IceServerType[]>;
  maxViewers?: number;
  onWarning?: WarningListenerType;
};

/**
 * Everything one listener's adaptive-bitrate loop needs. The receiver's reports arrive on a data
 * channel; each drives the controller and, when the target has moved enough, a `setParameters`
 * call. Kept per connection so one slow listener never changes another's rate.
 */
type AdaptiveStateType = {
  controller: BitrateController;
  audioSender: RtpSenderType;
  /** The report channel once the peer has opened it, so its listener can be removed on teardown. */
  channel: DataChannelType | null;
  onDataChannel: (event: DataChannelEventType) => void;
  onMessage: (event: { data: unknown }) => void;
  /** The last ceiling really written, or null if none was — then the first target always writes. */
  lastApplied: number | null;
  /** The newest report waiting for the in-flight run; a later one replaces it. */
  pending: PlaybackReportType | null;
  /** True while a stats-read/setParameters run is in progress, so only one runs at a time. */
  running: boolean;
  /** At-most-once guards for the two warnings this connection may raise. */
  badMessageWarned: boolean;
  applyWarned: boolean;
  /** Set when the connection is torn down; afterwards nothing is applied and no warning is raised. */
  ended: boolean;
};

type ViewerEntryType = {
  viewer: ViewerType;
  pc: PeerConnectionType;
  audioSender: RtpSenderType;
  /** The answer() attempt that registered this connection, so a stale cleanup can be told apart. */
  generation: number;
  onConnectionStateChange: () => void;
  /** This listener's adaptive loop, or null when the receiver sends no reports. */
  adaptive: AdaptiveStateType | null;
};

/** The per-connection parts of a viewer entry, bundled so addViewer stays within the parameter limit. */
type ViewerConnectionType = {
  pc: PeerConnectionType;
  audioSender: RtpSenderType;
  generation: number;
  adaptive: AdaptiveStateType | null;
};

/** True when the offer carries a data-channel media section, so this receiver will send reports. */
function offerHasDataChannel(offerSdp: string): boolean {
  return /^m=application[ \t]/m.test(offerSdp);
}

/** Writes a bitrate ceiling onto the sender's first encoding and keeps audio's high priority. */
function applyBitrate(parameters: SendParametersType, bitrate: number): void {
  const encoding = parameters.encodings[0];
  if (encoding === undefined) {
    parameters.encodings = [{ maxBitrate: bitrate, priority: 'high' }];
  } else {
    encoding.maxBitrate = bitrate;
    encoding.priority = 'high';
  }
}

/**
 * packetsSent and its reading time (sentAtMs) from the outbound-rtp entry of a stats report, or
 * undefined when there is none yet or either field isn't a number — then the report is skipped.
 */
function readSenderStats(report: StatsReportType): { packetsSent: number; sentAtMs: number } | undefined {
  let sender: { packetsSent: number; sentAtMs: number } | undefined;
  report.forEach((value: unknown): void => {
    if (typeof value !== 'object' || value === null) {
      return;
    }
    const record = value as Record<string, unknown>;
    const sent = record['packetsSent'];
    const at = record['timestamp'];
    if (record['type'] === 'outbound-rtp' && typeof sent === 'number' && typeof at === 'number') {
      sender = { packetsSent: sent, sentAtMs: at };
    }
  });
  return sender;
}

/** The longest a playback report message may be; anything longer is treated as a bad message. */
const MAX_REPORT_LENGTH = 256;

/** Parses a data-channel message into a report, or null if it isn't a string, is too long, isn't JSON, or isn't valid. */
function parseReport(data: unknown): PlaybackReportType | null {
  if (typeof data !== 'string' || data.length > MAX_REPORT_LENGTH) {
    return null;
  }
  let json: unknown;
  try {
    json = JSON.parse(data);
  } catch {
    return null;
  }
  const result = playbackReportSchema.safeParse(json);
  return result.success ? result.data : null;
}

/** Reads the ended flag through a call, so an earlier check can't narrow a later read to a fixed value. */
function isEnded(state: AdaptiveStateType): boolean {
  return state.ended;
}

/** Whether a new target is worth writing: write if none applied yet, or it hits an endpoint, or it moved at least 1 %. */
function shouldApply(target: number, lastApplied: number | null): boolean {
  if (lastApplied === null) {
    return true;
  }
  if (target === lastApplied) {
    return false;
  }
  if (target === OPUS_BITRATE_BPS || target === MIN_BITRATE_BPS) {
    return true;
  }
  return Math.abs(target - lastApplied) >= 0.01 * lastApplied;
}

/** Holds one peer connection per receiver and answers their offers with the current audio track. */
export class SenderSession {
  private readonly createPeerConnection: CreatePeerConnectionType;

  private readonly getIceServers: () => Promise<IceServerType[]>;

  private readonly maxViewers: number;

  private readonly onWarning: WarningListenerType;

  private readonly entries = new Map<string, ViewerEntryType>();

  private readonly listeners = new Set<ViewerChangeListenerType>();

  private track: MediaTrackType | null = null;

  /** Offers being answered right now. They count towards the limit so two at once can't both take the last place. */
  private pendingCount = 0;

  /** Monotonic counter handing each answer() attempt a unique, increasing generation. */
  private generationCounter = 0;

  /** The generation that currently owns each viewer id; a later attempt or removeViewer() moves it on. */
  private readonly currentGeneration = new Map<string, number>();

  /** Number of default names given out so far, for "Listener 1", "Listener 2" and so on. */
  private defaultNameCount = 0;

  private closed = false;

  public constructor(options: SenderSessionOptionsType) {
    this.createPeerConnection = options.createPeerConnection;
    this.getIceServers = options.getIceServers;
    this.maxViewers = options.maxViewers ?? MAX_VIEWERS;
    this.onWarning = options.onWarning ?? ((): void => undefined);
  }

  public get viewers(): ViewerType[] {
    return [...this.entries.values()].map((entry) => ({ ...entry.viewer }));
  }

  /** Calls the listener with the viewer list whenever it changes. Returns a function that stops the calls. */
  public onViewerChange(listener: ViewerChangeListenerType): () => void {
    this.listeners.add(listener);
    return (): void => {
      this.listeners.delete(listener);
    };
  }

  /** Sets the audio track that every receiver hears, now and for later joins. Pass `null` to send silence. */
  public async setTrack(track: MediaTrackType | null): Promise<void> {
    this.track = track;
    const entries = [...this.entries.values()];
    const results = await Promise.allSettled(entries.map((entry) => entry.audioSender.replaceTrack(track)));
    for (const [index, result] of results.entries()) {
      if (result.status === 'rejected') {
        this.onWarning(`Could not switch the audio track for viewer ${entries[index]?.viewer.id ?? ''}`, result.reason);
      }
    }
  }

  /**
   * Answers a receiver's SDP offer and returns the answer SDP (with ICE candidates) plus this
   * attempt's generation. Throws a `SenderError` when the session is full or closed, the offer
   * can't be used, or a newer offer for the same viewer superseded this one.
   */
  public async answer(viewerId: string, offerSdp: string, viewerName?: string): Promise<AnswerResultType> {
    this.assertOpen();
    // A receiver that restarts sends a new offer; its old connection is replaced.
    this.removeViewer(viewerId);
    if (this.entries.size + this.pendingCount >= this.maxViewers) {
      throw new SenderError(ErrorCodeEnum.SESSION_FULL, `The session already has ${this.maxViewers} viewers`);
    }

    // Claim the latest generation for this viewer. A later answer() claims a higher one, and
    // removeViewer() clears the claim, so an attempt that finishes afterwards can tell it is stale.
    this.generationCounter += 1;
    const generation = this.generationCounter;
    this.currentGeneration.set(viewerId, generation);

    this.pendingCount += 1;
    let pc: PeerConnectionType | undefined;
    try {
      pc = this.createPeerConnection({ iceServers: await this.getIceServers() });
      const { answerSdp, audioSender, track, hasDataChannel, lastApplied } = await this.negotiate(pc, offerSdp);
      // Checked again because `close()` may have run while the answer was being made.
      this.assertOpen();
      // Register only if this is still the latest attempt for the viewer; a newer offer or a
      // VIEWER_LEFT (removeViewer) in the meantime makes this one stale, so it must not clobber them.
      if (this.currentGeneration.get(viewerId) !== generation) {
        throw new SenderError(
          ErrorCodeEnum.SESSION_NOT_FOUND,
          'The offer was superseded by a newer one for the same viewer, or the viewer left',
        );
      }
      this.addViewer(
        { id: viewerId, name: this.resolveName(viewerName), state: ViewerStateEnum.CONNECTING },
        {
          pc,
          audioSender,
          generation,
          adaptive: hasDataChannel ? this.createAdaptiveState(audioSender, lastApplied) : null,
        },
      );
      await this.catchUpTrack(viewerId, audioSender, track);
      return { sdp: answerSdp, generation };
    } catch (error) {
      pc?.close();
      // A failed attempt must not leave its generation claim behind — but only clear it when it is
      // still ours, so a newer attempt that already replaced the claim keeps it.
      if (this.currentGeneration.get(viewerId) === generation) {
        this.currentGeneration.delete(viewerId);
      }
      throw error;
    } finally {
      this.pendingCount -= 1;
    }
  }

  /** Disconnects one receiver. Does nothing when the id is unknown. */
  public removeViewer(viewerId: string): void {
    // Clear the claim first, so an in-flight answer() for this viewer sees it is no longer current.
    this.currentGeneration.delete(viewerId);
    const entry = this.entries.get(viewerId);
    if (entry === undefined) {
      return;
    }
    this.entries.delete(viewerId);
    this.disconnect(entry);
    this.notify();
  }

  /**
   * Removes the viewer only if the connection currently registered for it is the one from
   * `generation`. Lets a failed answer post clean up its own connection without removing a newer
   * offer that replaced it while the post was in flight.
   */
  public removeViewerIfCurrent(viewerId: string, generation: number): void {
    const entry = this.entries.get(viewerId);
    if (entry?.generation === generation) {
      this.removeViewer(viewerId);
    }
  }

  /** Disconnects every receiver. The session can't be used afterwards. */
  public close(): void {
    this.closed = true;
    for (const viewerId of [...this.entries.keys()]) {
      this.removeViewer(viewerId);
    }
    this.currentGeneration.clear();
    this.listeners.clear();
  }

  private assertOpen(): void {
    if (this.closed) {
      throw new SenderError(ErrorCodeEnum.SESSION_NOT_FOUND, 'The session is closed');
    }
  }

  private async negotiate(
    pc: PeerConnectionType,
    offerSdp: string,
  ): Promise<{
    answerSdp: string;
    audioSender: RtpSenderType;
    track: MediaTrackType | null;
    hasDataChannel: boolean;
    lastApplied: number | null;
  }> {
    try {
      await pc.setRemoteDescription({ type: 'offer', sdp: offerSdp });
    } catch (cause) {
      throw new SenderError(ErrorCodeEnum.INVALID_SDP, 'The offer was rejected by the WebRTC engine', { cause });
    }
    const transceiver = pc.getTransceivers().find((candidate) => candidate.receiver.track.kind === 'audio');
    if (transceiver === undefined) {
      throw new SenderError(ErrorCodeEnum.INVALID_SDP, 'The offer has no audio section');
    }
    const track = this.track;
    await transceiver.sender.replaceTrack(track);
    transceiver.direction = 'sendonly';

    const answer = await pc.createAnswer();
    if (answer.sdp === undefined) {
      throw new Error('The WebRTC engine created an answer without SDP');
    }
    await pc.setLocalDescription({ type: 'answer', sdp: tuneOpusSdp(answer.sdp, OpusParamsConst.SENDER) });
    await waitForIceGathering(pc);
    // A receiver with a report channel can be steered, so start it low and let reports raise it;
    // one without stays at the ceiling, as before. The SDP ceiling is untouched either way.
    const hasDataChannel = offerHasDataChannel(offerSdp);
    const startBitrate = hasDataChannel ? START_BITRATE_BPS : OPUS_BITRATE_BPS;
    const applied = await this.limitBitrate(transceiver.sender, startBitrate);

    // Read back after gathering: only now does the description contain the ICE candidates.
    const answerSdp = pc.localDescription?.sdp;
    if (answerSdp === undefined) {
      throw new Error('The WebRTC engine has no local description after answering');
    }
    return {
      answerSdp,
      audioSender: transceiver.sender,
      track,
      hasDataChannel,
      lastApplied: applied ? startBitrate : null,
    };
  }

  /**
   * The limit only tunes quality, so a runtime that refuses it keeps its connection. Returns
   * whether it was applied, so a failed first attempt isn't mistaken for a known starting rate.
   */
  private async limitBitrate(sender: RtpSenderType, bitrate: number): Promise<boolean> {
    try {
      const parameters = sender.getParameters();
      applyBitrate(parameters, bitrate);
      await sender.setParameters(parameters);
      return true;
    } catch (cause) {
      this.onWarning('Could not set the audio bitrate limit', cause);
      return false;
    }
  }

  /** Builds a listener's adaptive loop and the channel/message handlers that feed it. */
  private createAdaptiveState(audioSender: RtpSenderType, lastApplied: number | null): AdaptiveStateType {
    const state: AdaptiveStateType = {
      controller: new BitrateController(),
      audioSender,
      channel: null,
      onDataChannel: (): void => undefined,
      onMessage: (): void => undefined,
      lastApplied,
      pending: null,
      running: false,
      badMessageWarned: false,
      applyWarned: false,
      ended: false,
    };
    state.onMessage = (event: { data: unknown }): void => {
      this.handleReportMessage(state, event.data);
    };
    state.onDataChannel = (event: DataChannelEventType): void => {
      // Only the report channel carries reports, and only the first one with that label: any other
      // channel the peer opens, and a second report channel, are ignored.
      if (isEnded(state) || event.channel.label !== PLAYBACK_REPORT_CHANNEL || state.channel !== null) {
        return;
      }
      state.channel = event.channel;
      event.channel.addEventListener('message', state.onMessage);
    };
    return state;
  }

  private handleReportMessage(state: AdaptiveStateType, data: unknown): void {
    if (isEnded(state)) {
      return;
    }
    const report = parseReport(data);
    if (report === null) {
      if (!state.badMessageWarned) {
        state.badMessageWarned = true;
        this.onWarning('A playback report from a listener could not be read');
      }
      return;
    }
    // Keep only the newest report; a waiting one is replaced only by a strictly newer timestamp, so
    // the rate follows the latest measurement rather than a backlog of stale ones.
    if (state.pending === null || report.timestampMs > state.pending.timestampMs) {
      state.pending = report;
    }
    if (!state.running) {
      state.running = true;
      void this.runReports(state);
    }
  }

  private async runReports(state: AdaptiveStateType): Promise<void> {
    while (state.pending !== null && !isEnded(state)) {
      const report = state.pending;
      state.pending = null;
      await this.applyReport(state, report);
    }
    state.running = false;
  }

  private async applyReport(state: AdaptiveStateType, report: PlaybackReportType): Promise<void> {
    try {
      const stats = await state.audioSender.getStats();
      if (isEnded(state)) {
        return;
      }
      const sender = readSenderStats(stats);
      if (sender === undefined) {
        return;
      }
      const target = state.controller.update({
        timestampMs: report.timestampMs,
        sentAtMs: sender.sentAtMs,
        packetsSent: sender.packetsSent,
        packetsReceived: report.packetsReceived,
        packetsLost: report.packetsLost,
        bytesReceived: report.bytesReceived,
      });
      if (!shouldApply(target, state.lastApplied)) {
        return;
      }
      const parameters = state.audioSender.getParameters();
      applyBitrate(parameters, target);
      await state.audioSender.setParameters(parameters);
      if (isEnded(state)) {
        return;
      }
      state.lastApplied = target;
    } catch (cause) {
      // Keep the current rate and let the next report try again; warn at most once per connection.
      if (isEnded(state) || state.applyWarned) {
        return;
      }
      state.applyWarned = true;
      this.onWarning('Could not adjust the audio bitrate for a listener', cause);
    }
  }

  /**
   * `setTrack` only reaches viewers that are already in the list. If the track changed while
   * this viewer's answer was being made, the viewer still has the old one, so switch it now.
   */
  private async catchUpTrack(
    viewerId: string,
    audioSender: RtpSenderType,
    usedTrack: MediaTrackType | null,
  ): Promise<void> {
    if (this.track === usedTrack) {
      return;
    }
    try {
      await audioSender.replaceTrack(this.track);
    } catch (cause) {
      this.onWarning(`Could not switch the audio track for viewer ${viewerId}`, cause);
    }
  }

  private disconnect(entry: ViewerEntryType): void {
    entry.pc.removeEventListener('connectionstatechange', entry.onConnectionStateChange);
    const { adaptive } = entry;
    if (adaptive !== null) {
      // End the adaptive loop before closing: a message or in-flight run afterwards does nothing.
      adaptive.ended = true;
      entry.pc.removeEventListener('datachannel', adaptive.onDataChannel);
      if (adaptive.channel !== null) {
        adaptive.channel.removeEventListener('message', adaptive.onMessage);
      }
    }
    entry.pc.close();
  }

  private addViewer(viewer: ViewerType, connection: ViewerConnectionType): void {
    const { pc, audioSender, generation, adaptive } = connection;
    // Two offers for the same id can be answered at once. The later one wins, and the earlier
    // connection is closed here so it isn't left open with nothing pointing at it.
    const replaced = this.entries.get(viewer.id);
    if (replaced !== undefined) {
      this.disconnect(replaced);
    }
    const onConnectionStateChange = (): void => {
      this.syncViewerState(viewer.id, pc);
    };
    this.entries.set(viewer.id, { viewer, pc, audioSender, generation, onConnectionStateChange, adaptive });
    pc.addEventListener('connectionstatechange', onConnectionStateChange);
    if (adaptive !== null) {
      pc.addEventListener('datachannel', adaptive.onDataChannel);
    }
    this.notify();
    // The state may have moved on while the answer was being made.
    this.syncViewerState(viewer.id, pc);
  }

  private resolveName(viewerName: string | undefined): string {
    const trimmed = viewerName?.trim() ?? '';
    if (trimmed.length > 0) {
      return trimmed;
    }
    this.defaultNameCount += 1;
    return `Listener ${this.defaultNameCount}`;
  }

  private syncViewerState(viewerId: string, pc: PeerConnectionType): void {
    const entry = this.entries.get(viewerId);
    if (entry?.pc !== pc) {
      return;
    }
    const connectionState = pc.connectionState;
    if (connectionState === 'failed' || connectionState === 'closed') {
      this.removeViewer(viewerId);
      return;
    }
    let state = ViewerStateEnum.CONNECTING;
    if (connectionState === 'connected') {
      state = ViewerStateEnum.CONNECTED;
    } else if (connectionState === 'disconnected') {
      state = ViewerStateEnum.DISCONNECTED;
    }
    if (entry.viewer.state !== state) {
      entry.viewer.state = state;
      this.notify();
    }
  }

  private notify(): void {
    const viewers = this.viewers;
    for (const listener of this.listeners) {
      try {
        listener(viewers);
      } catch (cause) {
        this.onWarning('A viewer-change listener threw an error', cause);
      }
    }
  }
}
