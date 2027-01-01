import { z } from 'zod';

/** Label of the receiver→sender data channel that carries playback reports. */
export const PLAYBACK_REPORT_CHANNEL = 'playback-report';

/** How often the receiver sends a playback report while the channel is open, in milliseconds. */
export const PLAYBACK_REPORT_INTERVAL_MS = 250;

/**
 * One playback report: how much audio the receiver has taken in so far, read from its inbound-audio
 * stats. The sender feeds these to a per-listener bitrate controller. Strict, so an unknown key is
 * rejected. `packetsLost` may be negative because RTP permits it (duplicate or late arrivals).
 * z.number() already rejects NaN and infinities in zod v4, so timestampMs is a finite number >= 0.
 */
export const playbackReportSchema = z.strictObject({
  timestampMs: z.number().min(0),
  packetsReceived: z.number().int().min(0),
  packetsLost: z.number().int(),
  bytesReceived: z.number().int().min(0),
});

export type PlaybackReportType = z.infer<typeof playbackReportSchema>;
