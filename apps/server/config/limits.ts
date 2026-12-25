/**
 * The most live sessions one network may hold at once. The creation rate limit cannot bound this on its
 * own: a session lives for as long as its sender stays connected, so without a cap a single network could
 * accumulate sessions without end. This is the one place the number is defined — import it from
 * `#config/limits`; never add an option, env var, or second copy.
 */
export const MAX_SESSIONS_PER_NETWORK = 50;

/**
 * The most failed session-code lookups one network may make per minute, counted together across
 * `GET /api/sessions/:code` and `POST /api/sessions/:code/whep`. Past this, every further request to
 * those endpoints from the network is rejected with 429 RATE_LIMITED until the window rolls over, even
 * with a correct code — so probing for live codes is bounded. This is the one place the number is
 * defined — import it from `#config/limits`; never add an option, env var, or second copy.
 */
export const MAX_FAILED_LOOKUPS = 20;
