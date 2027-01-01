import { describe, expect, expectTypeOf, it } from 'vitest';

import {
  PLAYBACK_REPORT_CHANNEL,
  PLAYBACK_REPORT_INTERVAL_MS,
  playbackReportSchema,
  type PlaybackReportType,
} from '../src/index.js';

describe('playback report constants', (): void => {
  it('exports the expected data channel label and reporting interval', (): void => {
    expect(PLAYBACK_REPORT_CHANNEL).toBe('playback-report');
    expect(PLAYBACK_REPORT_INTERVAL_MS).toBe(250);
  });
});

describe('playbackReportSchema', (): void => {
  it('infers PlaybackReportType with the four numeric fields', (): void => {
    expectTypeOf<PlaybackReportType>().toEqualTypeOf<{
      timestampMs: number;
      packetsReceived: number;
      packetsLost: number;
      bytesReceived: number;
    }>();
  });

  it('accepts zero, positive, fractional timestamp, and negative RTP packetsLost values', (): void => {
    const validReports: PlaybackReportType[] = [
      { timestampMs: 0, packetsReceived: 0, packetsLost: 0, bytesReceived: 0 },
      { timestampMs: 1234.56, packetsReceived: 500, packetsLost: 3, bytesReceived: 64_000 },
      { timestampMs: 250, packetsReceived: 120, packetsLost: -4, bytesReceived: 15_360 },
      {
        timestampMs: 9_876_543.21,
        packetsReceived: Number.MAX_SAFE_INTEGER,
        packetsLost: -100,
        bytesReceived: Number.MAX_SAFE_INTEGER,
      },
    ];

    for (const report of validReports) {
      const parsed = playbackReportSchema.safeParse(report);
      expect(parsed.success).toBe(true);
      if (parsed.success) {
        expect(parsed.data).toEqual(report);
      }
    }
  });

  it('rejects negative, non-finite, or non-numeric timestampMs values', (): void => {
    const invalidTimestamps: unknown[] = [
      -0.01,
      -1,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      '0',
    ];

    for (const timestampMs of invalidTimestamps) {
      const result = playbackReportSchema.safeParse({
        timestampMs,
        packetsReceived: 10,
        packetsLost: 0,
        bytesReceived: 1000,
      });
      expect(result.success).toBe(false);
    }
  });

  it('rejects non-integer, negative, or non-numeric packetsReceived and bytesReceived values', (): void => {
    const base = { timestampMs: 250, packetsReceived: 10, packetsLost: 0, bytesReceived: 1000 };
    const badCounters: unknown[] = [
      -1,
      1.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      '10',
      null,
    ];

    for (const value of badCounters) {
      expect(playbackReportSchema.safeParse({ ...base, packetsReceived: value }).success).toBe(false);
      expect(playbackReportSchema.safeParse({ ...base, bytesReceived: value }).success).toBe(false);
    }
  });

  it('rejects fractional, non-finite, or non-numeric packetsLost values', (): void => {
    const base = { timestampMs: 250, packetsReceived: 10, bytesReceived: 1000 };
    const badLosses: unknown[] = [
      0.5,
      -1.25,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      '0',
      null,
    ];

    for (const packetsLost of badLosses) {
      expect(playbackReportSchema.safeParse({ ...base, packetsLost }).success).toBe(false);
    }
  });

  it('rejects missing fields, extra properties, and non-object payloads', (): void => {
    const valid = { timestampMs: 250, packetsReceived: 10, packetsLost: 0, bytesReceived: 1000 };

    expect(playbackReportSchema.safeParse({ packetsReceived: 10, packetsLost: 0, bytesReceived: 1000 }).success).toBe(
      false,
    );
    expect(playbackReportSchema.safeParse({ timestampMs: 250, packetsLost: 0, bytesReceived: 1000 }).success).toBe(
      false,
    );
    expect(playbackReportSchema.safeParse({ timestampMs: 250, packetsReceived: 10, bytesReceived: 1000 }).success).toBe(
      false,
    );
    expect(playbackReportSchema.safeParse({ timestampMs: 250, packetsReceived: 10, packetsLost: 0 }).success).toBe(
      false,
    );

    // Strict schema must disallow unexpected properties.
    expect(playbackReportSchema.safeParse({ ...valid, extra: 1 }).success).toBe(false);

    const nonObjects: unknown[] = [null, undefined, true, 123, 'report', []];
    for (const payload of nonObjects) {
      expect(playbackReportSchema.safeParse(payload).success).toBe(false);
    }
  });
});
