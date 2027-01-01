import app from '@adonisjs/core/services/app';
import { errors as limiterErrors } from '@adonisjs/limiter';
import { ErrorCodeEnum, type ErrorPayloadType } from '@airsong/protocol';
import { ExceptionHandler, type HttpContext } from '@adonisjs/core/http';

import { ServerError } from '#errors/server_error';

/**
 * Framework HTTP statuses this server surfaces as-is, each with a client-facing code and a fixed,
 * request-free message. Any other framework 4xx collapses to 400 BAD_REQUEST (see {@link HttpExceptionHandler.handle}).
 */
const FRAMEWORK_STATUS: Record<number, { code: ErrorCodeEnum; message: string }> = {
  404: { code: ErrorCodeEnum.NOT_FOUND, message: 'Not found' },
  413: { code: ErrorCodeEnum.PAYLOAD_TOO_LARGE, message: 'Payload too large' },
};

/** Reads a numeric HTTP status off an AdonisJS exception, or undefined for a plain error. */
function statusOf(error: unknown): number | undefined {
  if (typeof error === 'object' && error !== null && 'status' in error && typeof error.status === 'number') {
    return error.status;
  }
  return undefined;
}

/**
 * A short, request-free label for logs: the exception's own code (for example `E_ROUTE_NOT_FOUND`) or
 * its constructor name. Never the message, which can quote the request body or the URL.
 */
function errorLabel(error: unknown): string {
  if (typeof error === 'object' && error !== null) {
    if ('code' in error && typeof error.code === 'string') {
      return error.code;
    }
    if (error instanceof Error) {
      return error.name;
    }
  }
  return 'Error';
}

export default class HttpExceptionHandler extends ExceptionHandler {
  protected override debug = !app.inProduction;

  /**
   * Renders every error to the client as `{ code, message }`. All logging happens in
   * {@link HttpExceptionHandler.report}; this method only writes the response.
   * - A rate-limit error carries `Retry-After` and a 429.
   * - A {@link ServerError} keeps its own code, status, and (catalog) message.
   * - A framework 4xx keeps its status only when it is 404 or 413; every other 4xx (for example the 422
   *   the body parser raises for valid JSON that is not an object) becomes 400 BAD_REQUEST. The
   *   framework's own message is never sent, since it can quote the request body or the URL.
   * - Anything else is unexpected and becomes a generic 500.
   */
  // Async to match the base ExceptionHandler.handle signature, though this override awaits nothing.
  // eslint-disable-next-line @typescript-eslint/require-await
  public override async handle(error: unknown, ctx: HttpContext): Promise<void> {
    if (error instanceof limiterErrors.E_TOO_MANY_REQUESTS) {
      // Retry-After must be a positive whole number of seconds; availableIn is already ceil'd, and the
      // floor of 1 keeps it positive if it ever reports 0. No X-RateLimit-* headers are sent.
      const retryAfter = Math.max(1, Math.ceil(error.response.availableIn));
      ctx.response.header('Retry-After', String(retryAfter));
      const body: ErrorPayloadType = { code: ErrorCodeEnum.RATE_LIMITED, message: 'Too many requests' };
      ctx.response.status(429).send(body);
      return;
    }

    if (error instanceof ServerError) {
      if (error.httpStatus === 401) {
        // HTTP requires a challenge on every 401; the sender endpoints authenticate with a bearer token.
        ctx.response.header('WWW-Authenticate', 'Bearer');
      }
      const body: ErrorPayloadType = { code: error.clientCode, message: error.message };
      ctx.response.status(error.httpStatus).send(body);
      return;
    }

    const status = statusOf(error);
    if (status !== undefined && status >= 400 && status < 500) {
      const mapped = FRAMEWORK_STATUS[status];
      const body: ErrorPayloadType = {
        code: mapped?.code ?? ErrorCodeEnum.BAD_REQUEST,
        message: mapped?.message ?? 'Bad request',
      };
      ctx.response.status(mapped === undefined ? 400 : status).send(body);
      return;
    }

    const body: ErrorPayloadType = { code: ErrorCodeEnum.INTERNAL_ERROR, message: 'Internal server error' };
    ctx.response.status(500).send(body);
  }

  /**
   * Logs every error. For a framework error only the status and a request-free label are logged, never
   * the error object, its message, or the URL — any of which can carry the request body, a token, an
   * SDP, or a session code. A {@link ServerError} logs its catalog id and generic message; an unexpected
   * error logs in full. The base implementation is deliberately not called, because it logs the
   * framework message (and does not ignore 404 or 413).
   */
  // Async to match the base ExceptionHandler.report signature, though this override awaits nothing.
  // eslint-disable-next-line @typescript-eslint/require-await
  public override async report(error: unknown, ctx: HttpContext): Promise<void> {
    if (error instanceof limiterErrors.E_TOO_MANY_REQUESTS) {
      const retryAfter = Math.max(1, Math.ceil(error.response.availableIn));
      // No client IP: the limit key is derived from it, and the raw address must not reach the logs.
      ctx.logger.warn({ retryAfter }, 'Rate limit exceeded');
      return;
    }

    if (error instanceof ServerError) {
      ctx.logger.error({ err: error, errId: error.id }, error.message);
      return;
    }

    const status = statusOf(error);
    if (status !== undefined && status >= 400 && status < 500) {
      ctx.logger.warn({ status, error: errorLabel(error) }, 'Framework request error');
      return;
    }

    ctx.logger.error({ err: error }, 'Unhandled server error');
  }
}
