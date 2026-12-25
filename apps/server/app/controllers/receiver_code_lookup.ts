import { type HttpContext } from '@adonisjs/core/http';
import limiter from '@adonisjs/limiter/services/main';

import { MAX_FAILED_LOOKUPS } from '#config/limits';
import { serverError } from '#errors/catalog';
import { clientNetworkKey } from '#sessions/client_network';
import { type SessionViewType } from '#sessions/session_registry';
import { type SignalingHub } from '#sessions/signaling_hub';

/** A receiver code lookup that found no live session. Counts toward the failed-lookup limit. */
const RECEIVER_SESSION_NOT_FOUND_ID = 'C0010-S00000-R00000-M0000';

/** The window over which failed lookups are counted, per {@link MAX_FAILED_LOOKUPS}. */
const FAILED_LOOKUP_DURATION = '1 minute';

/**
 * Resolves the `:code` path parameter to a live session, shared by `GET /api/sessions/:code` and
 * `POST /api/sessions/:code/whep` so the rate limit is counted once across both.
 *
 * A network gets {@link MAX_FAILED_LOOKUPS} unknown, malformed, or expired lookups per minute. Once the
 * budget is spent every further request to either endpoint — even one with a correct code — is throttled
 * with 429 before the lookup runs. Only a failed lookup is counted; a hit never counts and never resets
 * the window, so a valid request between failures leaves the count untouched. The throttle is raised as
 * the framework's `E_TOO_MANY_REQUESTS`, carrying the limiter state, so the exception handler sets a
 * `Retry-After` header and logs it without the client IP, exactly as the sender creation limit does.
 */
export async function lookupSessionForReceiver(ctx: HttpContext, hub: SignalingHub): Promise<SessionViewType> {
  const key = `receiver-lookup:${clientNetworkKey(ctx.request.ip())}`;
  const failedLookups = limiter.use('memory', {
    requests: MAX_FAILED_LOOKUPS,
    duration: FAILED_LOOKUP_DURATION,
  });

  // Count this request before looking anything up: consume() increments and, when the window is already
  // full, throws E_TOO_MANY_REQUESTS — one atomic step, so a burst arriving together can't all read a
  // stale remaining count and slip past the limit. Over budget it throws before the lookup, so even a
  // correct code is throttled once the window is spent.
  await failedLookups.consume(key);

  const session = hub.sessions.byCode(ctx.params.code as string);
  if (session === null) {
    // A miss stays counted, so only failed lookups accumulate toward the limit.
    throw serverError(RECEIVER_SESSION_NOT_FOUND_ID);
  }

  // The code was right, so hand the request back: a hit must never count and never reset the window.
  await failedLookups.decrement(key);
  return session;
}
