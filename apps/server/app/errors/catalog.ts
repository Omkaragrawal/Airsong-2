import { ErrorCodeEnum } from '@airsong/protocol';

import { ServerError } from './server_error.js';

/** One catalog entry: the HTTP status, message, and client-facing code for a server error. */
export type ServerErrorEntryType = {
  httpStatus: number;
  message: string;
  clientCode: ErrorCodeEnum;
};

/**
 * Server errors keyed by their id: `C0001-S00001-R00001-M0001` — Controller (4 digits),
 * Service (5), Repository (5, the in-memory stores), Module (4). A zero-filled slot means the
 * error isn't raised by that layer. The id is logged, never sent; clients get `clientCode` and
 * `message`. It gains entries as controllers and services are built.
 */
export const ServerErrorConst: Record<string, ServerErrorEntryType> = {
  // Sender auth middleware (Module layer): session checked before token.
  'C0000-S00000-R00000-M0001': {
    httpStatus: 404,
    clientCode: ErrorCodeEnum.SESSION_NOT_FOUND,
    message: 'Session not found',
  },
  'C0000-S00000-R00000-M0002': {
    httpStatus: 401,
    clientCode: ErrorCodeEnum.UNAUTHORIZED,
    message: 'Unauthorized',
  },
  // Sessions controller.
  'C0001-S00000-R00000-M0000': {
    httpStatus: 400,
    clientCode: ErrorCodeEnum.BAD_REQUEST,
    message: 'Invalid request body',
  },
  'C0002-S00000-R00000-M0000': {
    httpStatus: 400,
    clientCode: ErrorCodeEnum.BAD_REQUEST,
    message: 'Invalid request body',
  },
  'C0003-S00000-R00000-M0000': {
    httpStatus: 400,
    clientCode: ErrorCodeEnum.INVALID_SDP,
    message: 'Invalid SDP',
  },
  'C0004-S00000-R00000-M0000': {
    httpStatus: 400,
    clientCode: ErrorCodeEnum.BAD_REQUEST,
    message: 'Invalid request body',
  },
  'C0005-S00000-R00000-M0000': {
    httpStatus: 404,
    clientCode: ErrorCodeEnum.NOT_FOUND,
    message: 'No pending offer for this viewer',
  },
  'C0006-S00000-R00000-M0000': {
    httpStatus: 404,
    clientCode: ErrorCodeEnum.SESSION_NOT_FOUND,
    message: 'Session not found',
  },
  // update: the session expired between the auth check and the change.
  'C0007-S00000-R00000-M0000': {
    httpStatus: 404,
    clientCode: ErrorCodeEnum.SESSION_NOT_FOUND,
    message: 'Session not found',
  },
  // destroy: the session expired between the auth check and the removal.
  'C0008-S00000-R00000-M0000': {
    httpStatus: 404,
    clientCode: ErrorCodeEnum.SESSION_NOT_FOUND,
    message: 'Session not found',
  },
  // store: the network already holds the maximum number of live sessions. No Retry-After — a session
  // frees up only when a sender disconnects and its grace elapses, so no wait time is known.
  'C0009-S00000-R00000-M0000': {
    httpStatus: 429,
    clientCode: ErrorCodeEnum.RATE_LIMITED,
    message: 'Too many live sessions on this network',
  },
  // Receiver code lookup (shared by the summary and WHEP endpoints): no live session for the code.
  'C0010-S00000-R00000-M0000': {
    httpStatus: 404,
    clientCode: ErrorCodeEnum.SESSION_NOT_FOUND,
    message: 'Session not found',
  },
  // WHEP: the offer body is not a valid SDP, or the sender reported INVALID_SDP about it.
  'C0011-S00000-R00000-M0000': {
    httpStatus: 400,
    clientCode: ErrorCodeEnum.INVALID_SDP,
    message: 'Invalid SDP',
  },
  // WHEP: no open sender stream, the session was removed while waiting, or the sender reported it gone.
  'C0012-S00000-R00000-M0000': {
    httpStatus: 404,
    clientCode: ErrorCodeEnum.SESSION_NOT_FOUND,
    message: 'Session not found',
  },
  // WHEP: the sender answered that it is full.
  'C0013-S00000-R00000-M0000': {
    httpStatus: 409,
    clientCode: ErrorCodeEnum.SESSION_FULL,
    message: 'Session is full',
  },
  // WHEP: the sender did not answer within the offer timeout.
  'C0014-S00000-R00000-M0000': {
    httpStatus: 504,
    clientCode: ErrorCodeEnum.SENDER_TIMEOUT,
    message: 'The sender did not answer in time',
  },
  // WHEP: the sender reported a code that says nothing about this receiver's request.
  'C0015-S00000-R00000-M0000': {
    httpStatus: 500,
    clientCode: ErrorCodeEnum.INTERNAL_ERROR,
    message: 'Internal server error',
  },
  // WHEP: the session already has the most listeners waiting for an answer that it may hold. No Retry-After
  // — a place frees only when a waiting offer settles, so no wait time is known (like the session limit, C0009).
  'C0016-S00000-R00000-M0000': {
    httpStatus: 429,
    clientCode: ErrorCodeEnum.RATE_LIMITED,
    message: 'Too many listeners waiting on this session',
  },
};

const SERVER_ERROR_ID = /^C\d{4}-S\d{5}-R\d{5}-M\d{4}$/;

/** Builds a `ServerError` from its catalog id. Throws if the id is malformed or not in the catalog. */
export function serverError(id: string): ServerError {
  if (!SERVER_ERROR_ID.test(id)) {
    throw new Error(`Malformed server error id: ${id}`);
  }
  const entry = ServerErrorConst[id];
  if (entry === undefined) {
    throw new Error(`Unknown server error id: ${id}`);
  }
  return new ServerError({ id, httpStatus: entry.httpStatus, clientCode: entry.clientCode, message: entry.message });
}
