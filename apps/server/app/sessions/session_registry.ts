import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';

import {
  generateCode as defaultGenerateCode,
  isCode,
  networkKey,
  normalizeCode,
  type CreateSessionResponseType,
  type NearbySessionType,
  type PlatformEnum,
} from '@airsong/protocol';

/** Options for a registry. The clock and grace period are injected so the store never reads real time itself. */
export type SessionRegistryOptionsType = {
  /**
   * The current time in milliseconds. It must never go backwards: otherwise a session that has already expired
   * could come back to life after its code was handed to another session.
   */
  now: () => number;
  graceMs: number;
  /** The most live sessions one network may hold; the provider reads it from the env, defaulting via config/limits. */
  maxSessionsPerNetwork: number;
  generateCode?: () => string;
};

/** The data needed to open a session. The IP is used only to derive a network key for nearby discovery. */
export type CreateSessionInputType = {
  name: string;
  platform: PlatformEnum;
  discoverable: boolean;
  ip: string;
};

/** A session as seen by callers: never the sender token or the raw IP. `expiresAt` is null while a sender is attached. */
export type SessionViewType = {
  sessionId: string;
  code: string;
  name: string;
  platform: PlatformEnum;
  discoverable: boolean;
  expiresAt: number | null;
};

/** The stored session. Private to the registry so the token digest, network key and connection id never leave it. */
type SessionRecordType = {
  sessionId: string;
  code: string;
  name: string;
  platform: PlatformEnum;
  discoverable: boolean;
  tokenDigest: Buffer;
  networkKey: string | null;
  expiresAt: number | null;
  connectionId: number | null;
};

/**
 * Thrown by {@link SessionRegistry.create} when the caller's network already holds the configured
 * per-network limit of live sessions. The message carries no IP or network key, since it may be logged
 * upstream; the controller turns it into a 429.
 */
export class SessionLimitError extends Error {
  public constructor() {
    super('Network session limit reached');
    this.name = 'SessionLimitError';
  }
}

/** Random bytes behind each sender token, before base64url encoding. */
const TOKEN_BYTES = 32;

/** Upper bound on code generation so a saturated or faulty generator fails loudly instead of looping forever. */
const MAX_CODE_ATTEMPTS = 100;

/**
 * In-memory store of live sessions. Expiry is computed from the injected clock and is exact: a session is gone the
 * instant `now()` reaches its `expiresAt`. Expired sessions stay stored until `sweep()` removes them, so the server
 * can use the swept ids to fail that session's waiting offers.
 */
export class SessionRegistry {
  private readonly now: () => number;

  private readonly graceMs: number;

  private readonly maxSessionsPerNetwork: number;

  private readonly generateCode: () => string;

  private readonly sessions = new Map<string, SessionRecordType>();

  private readonly codeIndex = new Map<string, string>();

  private nextConnectionId = 0;

  public constructor(options: SessionRegistryOptionsType) {
    this.now = options.now;
    this.graceMs = options.graceMs;
    this.maxSessionsPerNetwork = options.maxSessionsPerNetwork;
    this.generateCode = options.generateCode ?? defaultGenerateCode;
  }

  public create(input: CreateSessionInputType): CreateSessionResponseType {
    const key = this.networkKeyFor(input.ip);
    // Cap live sessions per network before allocating anything (no token, code or stored record on a
    // rejection). The creation rate limit alone can't bound this: a session lives as long as its sender
    // stays connected.
    if (this.liveSessionCountForNetwork(key) >= this.maxSessionsPerNetwork) {
      throw new SessionLimitError();
    }

    const sessionId = randomUUID();
    const senderToken = randomBytes(TOKEN_BYTES).toString('base64url');
    const code = this.allocateCode();
    // A session whose sender never connects expires after the grace period.
    const expiresAt = this.now() + this.graceMs;

    const record: SessionRecordType = {
      sessionId,
      code,
      name: input.name,
      platform: input.platform,
      discoverable: input.discoverable,
      tokenDigest: createHash('sha256').update(senderToken).digest(),
      networkKey: key,
      expiresAt,
      connectionId: null,
    };

    this.sessions.set(sessionId, record);
    this.codeIndex.set(code, sessionId);
    return { sessionId, code, senderToken, expiresAt };
  }

  public byId(sessionId: string): SessionViewType | null {
    const record = this.liveById(sessionId);
    return record === null ? null : this.toView(record);
  }

  public byCode(code: string): SessionViewType | null {
    const sessionId = this.codeIndex.get(normalizeCode(code));
    if (sessionId === undefined) {
      return null;
    }
    const record = this.liveById(sessionId);
    return record === null ? null : this.toView(record);
  }

  public nearby(ip: string): NearbySessionType[] {
    const key = this.networkKeyFor(ip);
    if (key === null) {
      // A non-IP address has no network key, so it matches nothing rather than throwing.
      return [];
    }
    const entries: NearbySessionType[] = [];
    for (const record of this.sessions.values()) {
      if (record.discoverable && record.networkKey === key && !this.isExpired(record)) {
        entries.push({ code: record.code, name: record.name, platform: record.platform });
      }
    }
    return entries;
  }

  public isSenderToken(sessionId: string, token: string): boolean {
    const record = this.liveById(sessionId);
    if (record === null) {
      return false;
    }
    // Compare fixed-length SHA-256 digests in constant time; a wrong-length token can never make this throw.
    const candidate = createHash('sha256').update(token).digest();
    return timingSafeEqual(candidate, record.tokenDigest);
  }

  public setDiscoverable(sessionId: string, discoverable: boolean): boolean {
    const record = this.liveById(sessionId);
    if (record === null) {
      return false;
    }
    record.discoverable = discoverable;
    return true;
  }

  public attachSender(sessionId: string): number | null {
    const record = this.liveById(sessionId);
    if (record === null) {
      return null;
    }
    this.nextConnectionId += 1;
    record.connectionId = this.nextConnectionId;
    // A null expiry keeps the session alive for as long as the sender stays connected.
    record.expiresAt = null;
    return record.connectionId;
  }

  public detachSender(sessionId: string, connectionId: number): void {
    const record = this.liveById(sessionId);
    if (record === null) {
      // An unknown or expired session has nothing to detach.
      return;
    }
    if (record.connectionId !== connectionId) {
      // A stale detach of an older connection, or a repeat detach after the current one, changes nothing.
      return;
    }
    record.connectionId = null;
    record.expiresAt = this.now() + this.graceMs;
  }

  public remove(sessionId: string): boolean {
    const record = this.liveById(sessionId);
    if (record === null) {
      return false;
    }
    this.evict(record);
    return true;
  }

  public sweep(): string[] {
    const removedIds: string[] = [];
    // Evicting the current entry during a Map iteration is safe, so this collects and removes in a single pass.
    for (const record of this.sessions.values()) {
      if (this.isExpired(record)) {
        this.evict(record);
        removedIds.push(record.sessionId);
      }
    }
    return removedIds;
  }

  private allocateCode(): string {
    for (let attempt = 0; attempt < MAX_CODE_ATTEMPTS; attempt += 1) {
      const candidate = normalizeCode(this.generateCode());
      if (isCode(candidate) && !this.codeInUse(candidate)) {
        return candidate;
      }
    }
    // The message carries no code or token, since it may be logged upstream.
    throw new Error(`Could not allocate a free session code after ${MAX_CODE_ATTEMPTS} attempts`);
  }

  private codeInUse(code: string): boolean {
    const sessionId = this.codeIndex.get(code);
    // A code held only by a gone session (removed or expired) is free again, even before sweep() runs.
    return sessionId !== undefined && this.liveById(sessionId) !== null;
  }

  private liveById(sessionId: string): SessionRecordType | null {
    const record = this.sessions.get(sessionId);
    if (record === undefined || this.isExpired(record)) {
      return null;
    }
    return record;
  }

  private isExpired(record: SessionRecordType): boolean {
    // A null expiry means a sender is attached, so the session never expires on its own.
    return record.expiresAt !== null && this.now() >= record.expiresAt;
  }

  private liveSessionCountForNetwork(key: string | null): number {
    // Counts live sessions sharing this network key, the way nearby() scans — but without the
    // `discoverable` filter, since the cap covers every live session. All records with a null key (a
    // non-IP address) share one bucket, so they count together as a single network.
    let count = 0;
    for (const record of this.sessions.values()) {
      if (record.networkKey === key && !this.isExpired(record)) {
        count += 1;
      }
    }
    return count;
  }

  private networkKeyFor(ip: string): string | null {
    try {
      return networkKey(ip);
    } catch {
      // Only a non-IP address throws here; nothing wider is caught.
      return null;
    }
  }

  private evict(record: SessionRecordType): void {
    this.sessions.delete(record.sessionId);
    // Drop the code entry only when it still points at this session, so a code reused by a newer session survives.
    if (this.codeIndex.get(record.code) === record.sessionId) {
      this.codeIndex.delete(record.code);
    }
  }

  private toView(record: SessionRecordType): SessionViewType {
    // A fresh object with only the public fields, so a caller mutating it cannot reach into the registry.
    return {
      sessionId: record.sessionId,
      code: record.code,
      name: record.name,
      platform: record.platform,
      discoverable: record.discoverable,
      expiresAt: record.expiresAt,
    };
  }
}
