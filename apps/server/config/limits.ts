/**
 * The default for the most live sessions one network may hold at once, used when
 * `MAX_SESSIONS_PER_NETWORK` is unset. The creation rate limit cannot bound this on its own: a session
 * lives for as long as its sender stays connected, so without a cap a single network could accumulate
 * sessions without end. This file holds the defaults only and never imports the env (unit tests import
 * it without a server); `start/env.ts` reads the variable and the provider injects the number as an
 * option, so this stays the one place the default is defined.
 */
export const DEFAULT_MAX_SESSIONS_PER_NETWORK = 50;

/**
 * The default for the most listeners of one session that may wait for the sender's answer at the same
 * time, used when `MAX_WAITING_LISTENERS_PER_SESSION` is unset. Read by `start/env.ts` and injected by
 * the provider as an option, like {@link DEFAULT_MAX_SESSIONS_PER_NETWORK}.
 */
export const DEFAULT_MAX_WAITING_LISTENERS_PER_SESSION = 10;

/**
 * The most failed session-code lookups one network may make per minute, counted together across
 * `GET /api/sessions/:code` and `POST /api/sessions/:code/whep`. Past this, every further request to
 * those endpoints from the network is rejected with 429 RATE_LIMITED until the window rolls over, even
 * with a correct code — so probing for live codes is bounded. This is the one place the number is
 * defined — import it from `#config/limits`; never add an option, env var, or second copy.
 */
export const MAX_FAILED_LOOKUPS = 20;
