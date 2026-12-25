import { type HttpContext } from '@adonisjs/core/http';
import limiter from '@adonisjs/limiter/services/main';
import { answerSchema, createSessionSchema, networkKey, updateSessionSchema } from '@airsong/protocol';

import { serverError } from '#errors/catalog';
import { SessionLimitError } from '#sessions/session_registry';
import { SignalingHub } from '#sessions/signaling_hub';

/** Catalog ids for this controller's client errors. The id is logged, never sent. */
const STORE_BAD_REQUEST_ID = 'C0001-S00000-R00000-M0000';
const UPDATE_BAD_REQUEST_ID = 'C0002-S00000-R00000-M0000';
const ANSWER_INVALID_SDP_ID = 'C0003-S00000-R00000-M0000';
const ANSWER_BAD_REQUEST_ID = 'C0004-S00000-R00000-M0000';
const ANSWER_NOT_FOUND_ID = 'C0005-S00000-R00000-M0000';
const EVENTS_SESSION_NOT_FOUND_ID = 'C0006-S00000-R00000-M0000';
const UPDATE_SESSION_NOT_FOUND_ID = 'C0007-S00000-R00000-M0000';
const DESTROY_SESSION_NOT_FOUND_ID = 'C0008-S00000-R00000-M0000';
const STORE_SESSION_LIMIT_ID = 'C0009-S00000-R00000-M0000';

/** A client may create at most this many sessions within the window below. */
const CREATE_LIMIT_REQUESTS = 10;
const CREATE_LIMIT_DURATION = '1 minute';

/** True for a plain JSON object (not an array, not null), so its keys can be inspected. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * The sender's HTTP surface: create a session, toggle its discoverability, delete it, stream its events,
 * and answer a viewer's offer. The hub is resolved per request from the container, so a test can swap it.
 * Every failure is raised as a cataloged {@link serverError}; no handler logs or returns a token or SDP.
 */
export default class SessionsController {
  public async store(ctx: HttpContext): Promise<void> {
    // Count the attempt before anything else, so an over-limit client never reaches session creation.
    await this.throttleCreate(ctx);

    const hub = await ctx.containerResolver.make(SignalingHub);
    const parsed = createSessionSchema.safeParse(ctx.request.body());
    if (!parsed.success) {
      throw serverError(STORE_BAD_REQUEST_ID);
    }

    let created;
    try {
      created = hub.sessions.create({
        name: parsed.data.name,
        platform: parsed.data.platform,
        discoverable: parsed.data.discoverable,
        ip: ctx.request.ip(),
      });
    } catch (error) {
      // The network is at its live-session cap; everything else propagates unchanged.
      if (error instanceof SessionLimitError) {
        throw serverError(STORE_SESSION_LIMIT_ID);
      }
      throw error;
    }

    ctx.response.header('Cache-Control', 'no-store');
    ctx.response.status(201).send(created);
  }

  public async update(ctx: HttpContext): Promise<void> {
    const hub = await ctx.containerResolver.make(SignalingHub);
    const sessionId = ctx.params.id as string;

    const parsed = updateSessionSchema.safeParse(ctx.request.body());
    if (!parsed.success) {
      throw serverError(UPDATE_BAD_REQUEST_ID);
    }

    // The auth middleware proved the session was live, but it can expire in the gap before this runs.
    if (!hub.sessions.setDiscoverable(sessionId, parsed.data.discoverable)) {
      throw serverError(UPDATE_SESSION_NOT_FOUND_ID);
    }
    ctx.response.status(204);
  }

  public async destroy(ctx: HttpContext): Promise<void> {
    const hub = await ctx.containerResolver.make(SignalingHub);
    // The auth middleware proved the session was live, but it can expire in the gap before this runs.
    if (!hub.removeSession(ctx.params.id as string)) {
      throw serverError(DESTROY_SESSION_NOT_FOUND_ID);
    }
    ctx.response.status(204);
  }

  public async events(ctx: HttpContext): Promise<void> {
    const hub = await ctx.containerResolver.make(SignalingHub);
    const stream = hub.openStream(ctx.params.id as string);
    if (stream === null) {
      // The session was valid at the middleware but has since gone; report it as not found.
      throw serverError(EVENTS_SESSION_NOT_FOUND_ID);
    }

    ctx.response.header('Content-Type', 'text/event-stream');
    ctx.response.header('Cache-Control', 'no-cache');
    // Tell reverse proxies (nginx) not to buffer, so each frame reaches the client at once.
    ctx.response.header('X-Accel-Buffering', 'no');
    ctx.response.stream(stream);
  }

  public async answer(ctx: HttpContext): Promise<void> {
    const hub = await ctx.containerResolver.make(SignalingHub);
    const sessionId = ctx.params.id as string;
    const viewerId = ctx.params.viewerId as string;

    const body: unknown = ctx.request.body();
    const parsed = answerSchema.safeParse(body);
    if (!parsed.success) {
      // A body that is exactly a single string `sdp` but that sdpSchema refused is an invalid SDP;
      // any other malformed body is a plain bad request. Either way the offer stays pending.
      if (isRecord(body) && Object.keys(body).length === 1 && typeof body.sdp === 'string') {
        throw serverError(ANSWER_INVALID_SDP_ID);
      }
      throw serverError(ANSWER_BAD_REQUEST_ID);
    }

    const settled =
      'sdp' in parsed.data
        ? hub.offers.resolve(sessionId, viewerId, parsed.data.sdp)
        : hub.offers.reject(sessionId, viewerId, parsed.data.error);
    if (!settled) {
      // No offer is waiting for this viewer in this session (unknown viewer, or one in another session).
      throw serverError(ANSWER_NOT_FOUND_ID);
    }

    ctx.response.status(204);
  }

  /** Consumes one creation token for the client, keyed by network (an IPv6 /64 counts as one client). */
  private async throttleCreate(ctx: HttpContext): Promise<void> {
    const ip = ctx.request.ip();
    let key: string;
    try {
      key = networkKey(ip);
    } catch {
      // Only a non-IP address throws; fall back to the raw value so the limit still applies.
      key = ip;
    }
    await limiter
      .use('memory', { requests: CREATE_LIMIT_REQUESTS, duration: CREATE_LIMIT_DURATION })
      .consume(`create-session:${key}`);
  }
}
