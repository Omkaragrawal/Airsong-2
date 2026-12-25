import { createHmac, randomUUID } from 'node:crypto';
import { isIPv6 } from 'node:net';

import { type IceServersResponseType, type IceServerType } from '@airsong/protocol';

/**
 * The STUN/TURN settings a sender or receiver hands to its RTCPeerConnection, read from env.
 * Pure and framework-free: `parseIceConfig` validates once at boot (so a mistake stops the server
 * before it listens) and `buildIceServers` shapes the response body for each request.
 */
export type IceEnvType = {
  STUN_URLS?: string;
  TURN_URLS?: string;
  TURN_USERNAME?: string;
  TURN_CREDENTIAL?: string;
  TURN_SECRET?: string;
  TURN_TTL?: string;
};

/** How the TURN entry (if any) is authenticated. Opaque to callers. */
type TurnPlanType =
  | { readonly mode: 'none' }
  | { readonly mode: 'fixed'; readonly urls: readonly string[]; readonly username: string; readonly credential: string }
  | { readonly mode: 'secret'; readonly urls: readonly string[]; readonly secret: string };

/** The validated, immutable result of `parseIceConfig`. Treated as opaque by callers. */
export type IceConfigType = {
  readonly stunUrls: readonly string[];
  readonly turn: TurnPlanType;
  readonly ttlSeconds: number;
};

const DEFAULT_STUN_URL = 'stun:stun.l.google.com:19302';
const DEFAULT_TURN_TTL_SECONDS = 86_400;
const MIN_PORT = 1;
const MAX_PORT = 65_535;

// One pattern per kind. The host is a bracketed IPv6 address (the `ipv6` group, which excludes `%` so a
// zone id like fe80::1%eth0 is rejected here rather than accepted by isIPv6, then verified with isIPv6
// below), or a host name / IPv4 address; an optional `:PORT` (the `port` group, range-checked below).
// TURN may be followed by a single lower-case `?transport=udp|tcp`. Anchored, so stray characters —
// slashes, spaces, userinfo, a path, an extra query — fail to match. Schemes are lower case.
const STUN_URL_PATTERN = /^stuns?:(?:\[(?<ipv6>[^\]%]+)\]|[A-Za-z0-9.-]+)(?::(?<port>\d+))?$/;
const TURN_URL_PATTERN =
  /^turns?:(?:\[(?<ipv6>[^\]%]+)\]|[A-Za-z0-9.-]+)(?::(?<port>\d+))?(?:\?transport=(?:udp|tcp))?$/;

const STUN_EXPECTED_FORM =
  'stun:HOST, stun:HOST:PORT, stuns:HOST or stuns:HOST:PORT ' +
  '(HOST is a host name, an IPv4 address, or a bracketed IPv6 address; PORT is 1-65535; schemes are lower case)';
const TURN_EXPECTED_FORM =
  'turn:HOST, turn:HOST:PORT, turns:HOST or turns:HOST:PORT, each optionally followed by ' +
  '?transport=udp or ?transport=tcp ' +
  '(HOST is a host name, an IPv4 address, or a bracketed IPv6 address; PORT is 1-65535; schemes and transport are lower case)';

/** One env var's URL rules: the variable name, its pattern, and the expected form named in errors. */
type IceUrlKindType = {
  readonly varName: string;
  readonly pattern: RegExp;
  readonly expectedForm: string;
};

const STUN_KIND: IceUrlKindType = { varName: 'STUN_URLS', pattern: STUN_URL_PATTERN, expectedForm: STUN_EXPECTED_FORM };
const TURN_KIND: IceUrlKindType = { varName: 'TURN_URLS', pattern: TURN_URL_PATTERN, expectedForm: TURN_EXPECTED_FORM };

/** A missing, empty, or whitespace-only value counts as not set; a set value is returned exactly as given. */
function readValue(raw: string | undefined): string | undefined {
  if (raw === undefined || raw.trim() === '') {
    return undefined;
  }
  return raw;
}

/** Split a comma list, trimming each entry and dropping empties; an all-empty list yields `[]` (not set). */
function parseList(raw: string | undefined): string[] {
  if (raw === undefined) {
    return [];
  }
  return raw
    .split(',')
    .map((entry): string => entry.trim())
    .filter((entry): boolean => entry !== '');
}

/** True when `url` matches the kind's pattern, its IPv6 host is valid, and its port is in range. */
function isValidIceUrl(url: string, pattern: RegExp): boolean {
  const match = pattern.exec(url);
  if (match === null) {
    return false;
  }
  const ipv6 = match.groups?.ipv6;
  if (ipv6 !== undefined && !isIPv6(ipv6)) {
    return false;
  }
  const port = match.groups?.port;
  if (port !== undefined) {
    const value = Number.parseInt(port, 10);
    if (value < MIN_PORT || value > MAX_PORT) {
      return false;
    }
  }
  return true;
}

/** Throws an Error that names the variable but never echoes its value (a URL may hold a password). */
function validateUrlList(urls: readonly string[], kind: IceUrlKindType): void {
  urls.forEach((url, index): void => {
    if (!isValidIceUrl(url, kind.pattern)) {
      throw new Error(`${kind.varName} entry ${index + 1} is not a valid URL. Expected ${kind.expectedForm}.`);
    }
  });
}

/** TURN_TTL: a trimmed whole number of seconds above zero; always validated since `ttl` is always returned. */
function parseTtlSeconds(raw: string | undefined): number {
  const trimmed = raw?.trim() ?? '';
  if (trimmed === '') {
    return DEFAULT_TURN_TTL_SECONDS;
  }
  const value = Number.parseInt(trimmed, 10);
  // Digits only, and a safe positive integer: this rejects an overflow such as a 309-digit string (which
  // parses to Infinity and would serialize to null) or 2^53 and above (where integer precision is lost).
  if (!/^[0-9]+$/.test(trimmed) || !Number.isSafeInteger(value) || value <= 0) {
    throw new Error('TURN_TTL must be a whole number of seconds above 0.');
  }
  return value;
}

/**
 * Decide how the TURN entry (if any) is authenticated, testing each coupling rule exactly once and
 * throwing at the first problem. Credentials are read here so the set-vs-unset decision lives in one place.
 */
function resolveTurnPlan(turnUrls: readonly string[], env: IceEnvType): TurnPlanType {
  const username = readValue(env.TURN_USERNAME);
  const credential = readValue(env.TURN_CREDENTIAL);
  const secret = readValue(env.TURN_SECRET);
  const hasTurnUrls = turnUrls.length > 0;

  if (secret !== undefined && (username !== undefined || credential !== undefined)) {
    throw new Error(
      'TURN_SECRET cannot be combined with TURN_USERNAME or TURN_CREDENTIAL: use a shared secret or fixed credentials, not both.',
    );
  }
  if ((username !== undefined) !== (credential !== undefined)) {
    throw new Error('TURN_USERNAME and TURN_CREDENTIAL must be set together.');
  }

  if (secret !== undefined) {
    if (!hasTurnUrls) {
      throw new Error('TURN_SECRET needs TURN_URLS.');
    }
    return { mode: 'secret', urls: turnUrls, secret };
  }
  if (username !== undefined && credential !== undefined) {
    if (!hasTurnUrls) {
      throw new Error('TURN_USERNAME and TURN_CREDENTIAL need TURN_URLS.');
    }
    return { mode: 'fixed', urls: turnUrls, username, credential };
  }
  if (hasTurnUrls) {
    throw new Error('TURN_URLS needs either TURN_SECRET or TURN_USERNAME with TURN_CREDENTIAL.');
  }
  return { mode: 'none' };
}

/**
 * Validate the ICE env and return an opaque config, or throw a startup Error for any invalid or
 * inconsistent setting — a malformed STUN/TURN URL, credentials that don't match the TURN URLs, or a bad
 * TTL. Every thrown Error names the offending variable(s) and carries no `cause`, so nothing prints a secret.
 */
export function parseIceConfig(env: IceEnvType): IceConfigType {
  const stunList = parseList(env.STUN_URLS);
  const stunUrls = stunList.length > 0 ? stunList : [DEFAULT_STUN_URL];
  validateUrlList(stunUrls, STUN_KIND);

  const turnUrls = parseList(env.TURN_URLS);
  // An empty list is a no-op here; resolveTurnPlan decides whether missing TURN_URLS is an error.
  validateUrlList(turnUrls, TURN_KIND);

  // TURN_TTL is checked regardless of TURN, because `ttl` is always part of the response.
  const ttlSeconds = parseTtlSeconds(env.TURN_TTL);

  return { stunUrls, turn: resolveTurnPlan(turnUrls, env), ttlSeconds };
}

/**
 * The `GET /api/ice-servers` response body for one request. Reads no clock: `nowMs` is supplied so the
 * caller controls time and tests stay deterministic. With a shared secret, a fresh per-request credential
 * is minted.
 */
export function buildIceServers(config: IceConfigType, nowMs: number): IceServersResponseType {
  const iceServers: IceServerType[] = [{ urls: [...config.stunUrls] }];

  if (config.turn.mode === 'fixed') {
    iceServers.push({
      urls: [...config.turn.urls],
      username: config.turn.username,
      credential: config.turn.credential,
    });
  } else if (config.turn.mode === 'secret') {
    const expiry = Math.floor(nowMs / 1000) + config.ttlSeconds;
    const username = `${expiry}:${randomUUID()}`;
    // coturn's use-auth-secret (TURN REST API) defines the credential as base64(HMAC-SHA1(secret, username)).
    const credential = createHmac('sha1', config.turn.secret).update(username).digest('base64');
    iceServers.push({ urls: [...config.turn.urls], username, credential });
  }

  return { iceServers, ttl: config.ttlSeconds };
}
