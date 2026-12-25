/**
 * The most live sessions one network may hold at once. The creation rate limit cannot bound this on its
 * own: a session lives for as long as its sender stays connected, so without a cap a single network could
 * accumulate sessions without end. This is the one place the number is defined — import it from
 * `#config/limits`; never add an option, env var, or second copy.
 */
export const MAX_SESSIONS_PER_NETWORK = 50;
