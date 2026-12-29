import { type HttpContext } from '@adonisjs/core/http';
import { ErrorCodeEnum, nameSchema, sdpSchema, SseEventEnum } from '@airsong/protocol';

import { lookupSessionForReceiver } from '#controllers/receiver_code_lookup';
import { serverError } from '#errors/catalog';
import { PendingOfferError, PendingOfferLimitError } from '#sessions/pending_offers';
import { SignalingHub } from '#sessions/signaling_hub';

/** Catalog ids for this controller's client errors. The id is logged, never sent. */
const WHEP_INVALID_SDP_ID = 'C0011-S00000-R00000-M0000';
const WHEP_SESSION_NOT_FOUND_ID = 'C0012-S00000-R00000-M0000';
const WHEP_SESSION_FULL_ID = 'C0013-S00000-R00000-M0000';
const WHEP_SENDER_TIMEOUT_ID = 'C0014-S00000-R00000-M0000';
const WHEP_INTERNAL_ERROR_ID = 'C0015-S00000-R00000-M0000';
const WHEP_RATE_LIMITED_ID = 'C0016-S00000-R00000-M0000';

/** A viewer id is a UUID; anything else in the DELETE path notifies no one. */
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Used when the receiver sent no usable name. */
const DEFAULT_VIEWER_NAME = 'Listener';

/**
 * Maps a pending-offer rejection to the receiver's error. Only the three outcomes a sender may report
 * about this request pass through, and SENDER_TIMEOUT is its own case. Everything else — any other code
 * the sender could invent, including UNAUTHORIZED and RATE_LIMITED — becomes a 500, so a sender can
 * never drive the receiver's response to 401 or 429.
 */
function whepErrorId(code: ErrorCodeEnum): string {
  switch (code) {
    case ErrorCodeEnum.SESSION_FULL:
      return WHEP_SESSION_FULL_ID;
    case ErrorCodeEnum.INVALID_SDP:
      return WHEP_INVALID_SDP_ID;
    case ErrorCodeEnum.SESSION_NOT_FOUND:
      return WHEP_SESSION_NOT_FOUND_ID;
    case ErrorCodeEnum.SENDER_TIMEOUT:
      return WHEP_SENDER_TIMEOUT_ID;
    default:
      return WHEP_INTERNAL_ERROR_ID;
  }
}

/**
 * Creates a pending offer, turning the session's waiting-listener limit into a 429 RATE_LIMITED. The store
 * stores nothing and arms no timer when it throws, so there is nothing to clean up — hence this runs before
 * the response's 'close' listener is attached. Any other error propagates unchanged.
 */
function createOfferOrReject(hub: SignalingHub, sessionId: string): { viewerId: string; promise: Promise<string> } {
  try {
    return hub.offers.create(sessionId);
  } catch (error: unknown) {
    if (error instanceof PendingOfferLimitError) {
      throw serverError(WHEP_RATE_LIMITED_ID);
    }
    throw error;
  }
}

/** The viewer name from the `name` query parameter, trimmed, or 'Listener' when it is missing or invalid. */
function resolveViewerName(ctx: HttpContext): string {
  const candidate: unknown = ctx.request.qs().name;
  const parsed = nameSchema.safeParse(candidate);
  return parsed.success ? parsed.data : DEFAULT_VIEWER_NAME;
}

/**
 * The receiver's WHEP surface: submit an offer and wait for the sender's answer, and tell the sender a
 * viewer has left. The hub is resolved per request from the container, like the sender endpoints, so a
 * test can swap it. No token is needed; the code is the key.
 */
export default class WhepController {
  /**
   * `POST /api/sessions/:code/whep` — relay the SDP offer to the session's sender as an OFFER event
   * and answer with the sender's SDP (201) when it arrives.
   *
   * The offer resolves exactly once, so there is a single await with a single error path: a timeout, a
   * sender error, a removed session, and a session with no open stream all reject the same promise. A
   * receiver that disconnects while waiting is detected on the response's 'close', which drops the offer
   * and tells the sender the viewer left — at most once, and only while the response is still unfinished.
   */
  public async offer(ctx: HttpContext): Promise<void> {
    const hub = await ctx.containerResolver.make(SignalingHub);
    const session = await lookupSessionForReceiver(ctx, hub);

    // The body parser already turned a >64 KB body into a 413 and malformed JSON into a 400. The code was
    // valid, so an invalid SDP here is a 400 that never counts as a failed lookup, and queues no offer.
    const sdp = ctx.request.raw() ?? '';
    if (!sdpSchema.safeParse(sdp).success) {
      throw serverError(WHEP_INVALID_SDP_ID);
    }

    const viewerName = resolveViewerName(ctx);
    const nodeResponse = ctx.response.response;
    // Read `destroyed` through a helper so each call sees the live value. A direct `nodeResponse.destroyed`
    // check narrows the property to false for the rest of this flow, which would make the re-checks after
    // the await below look always-false to the type checker even though the receiver can leave at any time.
    const receiverGone = (): boolean => nodeResponse.destroyed;

    // The receiver may have disconnected during the awaits above — or while this controller was still
    // being imported — before there was any listener to notice. Bail now rather than relay an offer no one
    // is waiting for. From here to nodeResponse.on('close', …) there is no await, so a disconnect in that
    // window is delivered to the listener below instead; 'close' only ever fires on a later tick.
    if (receiverGone()) {
      return;
    }

    const { viewerId, promise } = createOfferOrReject(hub, session.sessionId);

    const onResponseClose = (): void => {
      // 'close' fires on every response. reject() settles the offer and returns true only while it is
      // still pending, so a single call both drops a now-orphaned offer and tells us the receiver left
      // before it was answered — the one case where the sender must hear VIEWER_LEFT.
      if (hub.offers.reject(session.sessionId, viewerId, ErrorCodeEnum.SESSION_NOT_FOUND)) {
        hub.send(session.sessionId, { event: SseEventEnum.VIEWER_LEFT, data: { viewerId } });
      }
    };
    nodeResponse.on('close', onResponseClose);

    // Relay the offer. When there is no open stream, settle the offer we just created and let the one
    // await below render the 404 — one error path, and the promise is never left to reject unheard.
    const delivered = hub.send(session.sessionId, {
      event: SseEventEnum.OFFER,
      data: { viewerId, sdp, viewerName },
    });
    if (!delivered) {
      hub.offers.reject(session.sessionId, viewerId, ErrorCodeEnum.SESSION_NOT_FOUND);
    }

    try {
      const answerSdp = await promise;
      // The receiver may have gone while the sender was answering; don't write into a dead socket.
      if (receiverGone()) {
        return;
      }
      ctx.response.header('Content-Type', 'application/sdp');
      ctx.response.header('Cache-Control', 'no-store');
      ctx.response.header('Location', `/api/sessions/${session.code}/whep/${viewerId}`);
      ctx.response.status(201).send(answerSdp);
    } catch (error: unknown) {
      const code = error instanceof PendingOfferError ? error.code : ErrorCodeEnum.INTERNAL_ERROR;
      // A timeout settles the offer itself, so the close handler never fires for it: tell the sender here
      // that the viewer it was offered is gone. Doing this before the destroyed check means a receiver
      // that times out and disconnects at once still yields exactly one VIEWER_LEFT — and never two, since
      // a disconnect that landed first would have settled the offer as SESSION_NOT_FOUND, not
      // SENDER_TIMEOUT, so this branch would not run.
      if (code === ErrorCodeEnum.SENDER_TIMEOUT) {
        hub.send(session.sessionId, { event: SseEventEnum.VIEWER_LEFT, data: { viewerId } });
      }
      // The receiver already disconnected; the close handler settled the offer and sent VIEWER_LEFT.
      if (receiverGone()) {
        return;
      }
      throw serverError(whepErrorId(code));
    }
  }

  /**
   * `DELETE /api/sessions/:code/whep/:viewerId` — always 204 with an empty body, so it is safe to
   * repeat and reveals nothing about which codes exist. A live code with a UUID viewer id sends the
   * sender VIEWER_LEFT; an unknown code or a non-UUID viewer id notifies no one. Not rate limited.
   */
  public async leave(ctx: HttpContext): Promise<void> {
    const hub = await ctx.containerResolver.make(SignalingHub);
    const viewerId = ctx.params.viewerId as string;
    const session = hub.sessions.byCode(ctx.params.code as string);
    if (session !== null && UUID_PATTERN.test(viewerId)) {
      hub.send(session.sessionId, { event: SseEventEnum.VIEWER_LEFT, data: { viewerId } });
    }
    ctx.response.status(204);
  }
}
