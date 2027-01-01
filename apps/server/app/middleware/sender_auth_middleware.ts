import { type HttpContext } from '@adonisjs/core/http';
import { type NextFn } from '@adonisjs/core/types/http';

import { serverError } from '#errors/catalog';
import { SignalingHub } from '#sessions/signaling_hub';

/** Catalog id for an unknown or expired session on a sender endpoint (404). */
const SESSION_NOT_FOUND_ID = 'C0000-S00000-R00000-M0001';

/** Catalog id for a missing, malformed, or wrong sender token (401). */
const UNAUTHORIZED_ID = 'C0000-S00000-R00000-M0002';

/**
 * Extracts the token from a case-insensitive `Bearer <token>` header, or null when it is absent or
 * malformed. One or more spaces may separate the scheme from the token, and the token itself carries no
 * whitespace, so a trailing word (`Bearer <token> extra`) is rejected rather than folded into the token.
 */
function bearerToken(header: string | undefined): string | null {
  if (header === undefined) {
    return null;
  }
  const match = /^bearer +(\S+)$/i.exec(header);
  return match?.[1] ?? null;
}

/**
 * Guards every sender endpoint but session creation. The session is checked before the token, so an
 * unknown or expired session is a 404 and a live session with a bad token is a 401. Neither error carries
 * the token or any session secret.
 */
export default class SenderAuthMiddleware {
  public async handle(ctx: HttpContext, next: NextFn): Promise<void> {
    const hub = await ctx.containerResolver.make(SignalingHub);
    const sessionId = ctx.params.id as string;

    if (hub.sessions.byId(sessionId) === null) {
      throw serverError(SESSION_NOT_FOUND_ID);
    }

    const token = bearerToken(ctx.request.header('authorization'));
    if (token === null || !hub.sessions.isSenderToken(sessionId, token)) {
      throw serverError(UNAUTHORIZED_ID);
    }

    await next();
  }
}
