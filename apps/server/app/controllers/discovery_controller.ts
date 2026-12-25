import { type HttpContext } from '@adonisjs/core/http';
import { type NearbySessionType, type SessionSummaryType } from '@airsong/protocol';

import { lookupSessionForReceiver } from '#controllers/receiver_code_lookup';
import { SignalingHub } from '#sessions/signaling_hub';

/**
 * The receiver's read-only discovery surface: list the sessions on the caller's network, and look up one
 * session's public summary by its code. The hub is resolved per request from the container, like the
 * sender endpoints, so a test can swap it. No token is needed; the code is the key.
 */
export default class DiscoveryController {
  /**
   * `GET /api/sessions/nearby` — the discoverable live sessions whose network matches the caller's
   * IP. Another network sees an empty array. Not rate limited.
   */
  public async nearby(ctx: HttpContext): Promise<void> {
    const hub = await ctx.containerResolver.make(SignalingHub);
    const sessions: NearbySessionType[] = hub.sessions.nearby(ctx.request.ip());
    ctx.response.header('Cache-Control', 'no-store');
    ctx.response.status(200).send(sessions);
  }

  /**
   * `GET /api/sessions/:code` — exactly `{ name, platform }` for a live session. An unknown,
   * malformed, or expired code is a 404 that counts toward the per-network failed-lookup limit.
   */
  public async summary(ctx: HttpContext): Promise<void> {
    const hub = await ctx.containerResolver.make(SignalingHub);
    const session = await lookupSessionForReceiver(ctx, hub);
    const summary: SessionSummaryType = { name: session.name, platform: session.platform };
    ctx.response.header('Cache-Control', 'no-store');
    ctx.response.status(200).send(summary);
  }
}
