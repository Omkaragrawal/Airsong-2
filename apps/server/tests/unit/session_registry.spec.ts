import { test } from '@japa/runner';
import {
  isCode,
  normalizeCode,
  PlatformEnum,
  type CreateSessionResponseType,
  type NearbySessionType,
} from '@airsong/protocol';

import { DEFAULT_MAX_SESSIONS_PER_NETWORK } from '#config/limits';
import {
  SessionLimitError,
  SessionRegistry,
  type CreateSessionInputType,
  type SessionRegistryOptionsType,
  type SessionViewType,
} from '#sessions/session_registry';

const DEFAULT_GRACE_MS = 30_000;
const BASE_NOW_MS = 1_700_000_000_000;

const DEFAULT_INPUT: CreateSessionInputType = {
  name: 'Living Room',
  platform: PlatformEnum.MACOS,
  discoverable: true,
  ip: '203.0.113.10',
};

function requireSession(view: SessionViewType | null, label: string): SessionViewType {
  if (view === null) {
    throw new Error(`Expected session view for ${label}, received null`);
  }
  return view;
}

function requireConnectionId(connectionId: number | null, label: string): number {
  if (connectionId === null) {
    throw new Error(`Expected connection id for ${label}, received null`);
  }
  return connectionId;
}

function requireFirstNearby(entries: readonly NearbySessionType[], label: string): NearbySessionType {
  const [first] = entries;
  if (first === undefined) {
    throw new Error(`Expected nearby entry for ${label}`);
  }
  return first;
}

function createCodeSequence(codes: readonly string[]): () => string {
  let index = 0;
  return (): string => {
    const code = codes[index];
    index += 1;
    if (code === undefined) {
      throw new Error('Test code sequence exhausted');
    }
    return code;
  };
}

test.group('SessionRegistry', (): void => {
  test('creates sessions with valid normalized codes, unique identifiers, and grace expiry', ({ assert }): void => {
    const options: SessionRegistryOptionsType = {
      now: (): number => BASE_NOW_MS,
      graceMs: DEFAULT_GRACE_MS,
      maxSessionsPerNetwork: DEFAULT_MAX_SESSIONS_PER_NETWORK,
    };
    const registry = new SessionRegistry(options);

    const created: CreateSessionResponseType[] = [
      registry.create(DEFAULT_INPUT),
      registry.create({ ...DEFAULT_INPUT, name: 'Kitchen' }),
      registry.create({ ...DEFAULT_INPUT, name: 'Bedroom' }),
    ];

    for (const session of created) {
      assert.isTrue(isCode(session.code));
      assert.equal(session.code, normalizeCode(session.code));
      assert.isAbove(session.sessionId.length, 0);
      assert.isAbove(session.senderToken.length, 0);
      assert.notEqual(session.sessionId, session.senderToken);
      assert.equal(session.expiresAt, BASE_NOW_MS + DEFAULT_GRACE_MS);

      const view = requireSession(registry.byId(session.sessionId), session.sessionId);
      assert.equal(view.expiresAt, BASE_NOW_MS + DEFAULT_GRACE_MS);
    }

    assert.equal(new Set(created.map((session): string => session.sessionId)).size, 3);
    assert.equal(new Set(created.map((session): string => session.code)).size, 3);
    assert.equal(new Set(created.map((session): string => session.senderToken)).size, 3);
  });

  test('retries generateCode on collision with a live session and reuses codes once gone', ({ assert }): void => {
    let nowMs = BASE_NOW_MS;
    let codeCalls = 0;
    const sequence = createCodeSequence(['AAAA22', 'AAAA22', 'BBBB33', 'AAAA22', 'BBBB33']);
    const registry = new SessionRegistry({
      now: (): number => nowMs,
      graceMs: DEFAULT_GRACE_MS,
      maxSessionsPerNetwork: DEFAULT_MAX_SESSIONS_PER_NETWORK,
      generateCode: (): string => {
        codeCalls += 1;
        return sequence();
      },
    });

    const first = registry.create(DEFAULT_INPUT);
    assert.equal(first.code, 'AAAA22');
    assert.equal(codeCalls, 1);

    const second = registry.create({ ...DEFAULT_INPUT, name: 'Study' });
    assert.equal(second.code, 'BBBB33');
    assert.equal(codeCalls, 3);
    assert.equal(requireSession(registry.byCode('AAAA22'), 'first').sessionId, first.sessionId);

    // Removing the first session frees its code for immediate reuse.
    assert.isTrue(registry.remove(first.sessionId));
    const third = registry.create({ ...DEFAULT_INPUT, name: 'Patio' });
    assert.equal(third.code, 'AAAA22');
    assert.notEqual(third.sessionId, first.sessionId);
    assert.equal(codeCalls, 4);

    // Expiry frees the code even before sweep runs.
    nowMs += DEFAULT_GRACE_MS;
    const fourth = registry.create({ ...DEFAULT_INPUT, name: 'Garage' });
    assert.equal(fourth.code, 'BBBB33');
    assert.notEqual(fourth.sessionId, second.sessionId);
    assert.equal(codeCalls, 5);
  });

  test('looks up sessions by normalized or typed code and returns null when unknown', ({ assert }): void => {
    const registry = new SessionRegistry({
      now: (): number => BASE_NOW_MS,
      graceMs: DEFAULT_GRACE_MS,
      maxSessionsPerNetwork: DEFAULT_MAX_SESSIONS_PER_NETWORK,
      generateCode: createCodeSequence(['ABC234']),
    });
    const created = registry.create(DEFAULT_INPUT);

    for (const typedCode of ['ABC234', 'abc234', 'abc-234', 'a b c - 2 3 4']) {
      const view = requireSession(registry.byCode(typedCode), typedCode);
      assert.equal(view.sessionId, created.sessionId);
      assert.equal(view.code, 'ABC234');
    }

    assert.isNull(registry.byCode('ZZZ999'));
    assert.isNull(registry.byCode(''));
  });

  test('hides sender tokens and IPs in views and isolates returned objects from mutations', ({ assert }): void => {
    const registry = new SessionRegistry({
      now: (): number => BASE_NOW_MS,
      graceMs: DEFAULT_GRACE_MS,
      maxSessionsPerNetwork: DEFAULT_MAX_SESSIONS_PER_NETWORK,
      generateCode: createCodeSequence(['CDE345']),
    });
    const created = registry.create(DEFAULT_INPUT);

    const byIdView = requireSession(registry.byId(created.sessionId), 'byId');
    assert.sameMembers(Object.keys(byIdView), ['sessionId', 'code', 'name', 'platform', 'discoverable', 'expiresAt']);
    assert.isFalse('senderToken' in byIdView);
    assert.isFalse('ip' in byIdView);

    const byCodeView = requireSession(registry.byCode(created.code), 'byCode');
    assert.sameMembers(Object.keys(byCodeView), ['sessionId', 'code', 'name', 'platform', 'discoverable', 'expiresAt']);

    byIdView.name = 'Mutated';
    byIdView.discoverable = false;
    byIdView.expiresAt = 0;

    const freshView = requireSession(registry.byId(created.sessionId), 'fresh');
    assert.equal(freshView.name, DEFAULT_INPUT.name);
    assert.isTrue(freshView.discoverable);
    assert.equal(freshView.expiresAt, BASE_NOW_MS + DEFAULT_GRACE_MS);

    const nearbyEntries: NearbySessionType[] = registry.nearby(DEFAULT_INPUT.ip);
    assert.lengthOf(nearbyEntries, 1);
    const firstNearby = requireFirstNearby(nearbyEntries, 'mutation check');
    firstNearby.name = 'Mutated Nearby';
    firstNearby.code = 'ZZZZ99';
    assert.deepEqual(registry.nearby(DEFAULT_INPUT.ip), [
      { code: 'CDE345', name: DEFAULT_INPUT.name, platform: DEFAULT_INPUT.platform },
    ]);
  });

  test('returns only discoverable unexpired sessions matching the network key in nearby', ({ assert }): void => {
    let nowMs = BASE_NOW_MS;
    const registry = new SessionRegistry({
      now: (): number => nowMs,
      graceMs: DEFAULT_GRACE_MS,
      maxSessionsPerNetwork: DEFAULT_MAX_SESSIONS_PER_NETWORK,
      generateCode: createCodeSequence(['AAA222', 'BBB333', 'CCC444', 'DDD555', 'EEE666', 'FFF777']),
    });

    registry.create({
      name: 'IPv4 Sender',
      platform: PlatformEnum.WINDOWS,
      discoverable: true,
      ip: '203.0.113.7',
    });
    registry.create({
      name: 'Hidden Sender',
      platform: PlatformEnum.LINUX,
      discoverable: false,
      ip: '203.0.113.7',
    });
    registry.create({
      name: 'Other IPv4',
      platform: PlatformEnum.MACOS,
      discoverable: true,
      ip: '203.0.113.8',
    });
    registry.create({
      name: 'Mapped IPv6',
      platform: PlatformEnum.ANDROID,
      discoverable: true,
      ip: '::ffff:198.51.100.4',
    });
    registry.create({
      name: 'IPv6 Prefix A',
      platform: PlatformEnum.IOS,
      discoverable: true,
      ip: '2001:db8:1:2::10',
    });
    registry.create({
      name: 'IPv6 Prefix B',
      platform: PlatformEnum.WEB,
      discoverable: true,
      ip: '2001:db8:1:3::10',
    });

    const ipv4Matches = registry.nearby('203.0.113.7');
    assert.deepEqual(ipv4Matches, [{ code: 'AAA222', name: 'IPv4 Sender', platform: PlatformEnum.WINDOWS }]);
    const ipv4Entry = requireFirstNearby(ipv4Matches, 'ipv4 entry keys');
    assert.sameMembers(Object.keys(ipv4Entry), ['code', 'name', 'platform']);

    // IPv4 and IPv4-mapped IPv6 match in both directions.
    assert.deepEqual(registry.nearby('::ffff:203.0.113.7'), [
      { code: 'AAA222', name: 'IPv4 Sender', platform: PlatformEnum.WINDOWS },
    ]);
    assert.deepEqual(registry.nearby('198.51.100.4'), [
      { code: 'DDD555', name: 'Mapped IPv6', platform: PlatformEnum.ANDROID },
    ]);

    // Same IPv6 /64 matches while a different /64 does not.
    assert.deepEqual(registry.nearby('2001:db8:1:2:abcd::99'), [
      { code: 'EEE666', name: 'IPv6 Prefix A', platform: PlatformEnum.IOS },
    ]);
    assert.deepEqual(registry.nearby('2001:db8:1:3:9999::1'), [
      { code: 'FFF777', name: 'IPv6 Prefix B', platform: PlatformEnum.WEB },
    ]);

    // Non-IP inputs return an empty list without throwing.
    assert.deepEqual(registry.nearby('not-an-ip'), []);
    assert.deepEqual(registry.nearby(''), []);

    // Expired sessions drop out of nearby.
    nowMs += DEFAULT_GRACE_MS;
    assert.deepEqual(registry.nearby('203.0.113.7'), []);
  });

  test('validates sender tokens strictly without throwing on mismatched lengths or missing sessions', ({
    assert,
  }): void => {
    let nowMs = BASE_NOW_MS;
    const registry = new SessionRegistry({
      now: (): number => nowMs,
      graceMs: DEFAULT_GRACE_MS,
      maxSessionsPerNetwork: DEFAULT_MAX_SESSIONS_PER_NETWORK,
    });

    const first = registry.create(DEFAULT_INPUT);
    const second = registry.create({ ...DEFAULT_INPUT, name: 'Second' });

    assert.isTrue(registry.isSenderToken(first.sessionId, first.senderToken));
    assert.isFalse(registry.isSenderToken(first.sessionId, second.senderToken));
    assert.isFalse(registry.isSenderToken(first.sessionId, ''));
    assert.isFalse(registry.isSenderToken(first.sessionId, `${first.senderToken}x`));
    assert.isFalse(registry.isSenderToken(first.sessionId, first.senderToken.slice(0, -1)));
    assert.isFalse(registry.isSenderToken('unknown-session', first.senderToken));

    nowMs += DEFAULT_GRACE_MS;
    assert.isFalse(registry.isSenderToken(first.sessionId, first.senderToken));
  });

  test('keeps attached sessions alive indefinitely and starts grace period on detach', ({ assert }): void => {
    let nowMs = BASE_NOW_MS;
    const registry = new SessionRegistry({
      now: (): number => nowMs,
      graceMs: DEFAULT_GRACE_MS,
      maxSessionsPerNetwork: DEFAULT_MAX_SESSIONS_PER_NETWORK,
    });

    const created = registry.create(DEFAULT_INPUT);
    const conn1 = requireConnectionId(registry.attachSender(created.sessionId), 'conn1');
    assert.isNull(requireSession(registry.byId(created.sessionId), 'attached').expiresAt);

    // Attached sessions do not expire even far beyond graceMs.
    nowMs += DEFAULT_GRACE_MS * 20;
    assert.isNull(requireSession(registry.byId(created.sessionId), 'long attached').expiresAt);

    registry.detachSender(created.sessionId, conn1);
    const graceExpiry = nowMs + DEFAULT_GRACE_MS;
    assert.equal(requireSession(registry.byId(created.sessionId), 'detached').expiresAt, graceExpiry);

    // Re-attaching before expiry preserves code and token and clears the expiry.
    nowMs = graceExpiry - 1;
    const conn2 = requireConnectionId(registry.attachSender(created.sessionId), 'conn2');
    assert.notEqual(conn2, conn1);

    const reattached = requireSession(registry.byId(created.sessionId), 'reattached');
    assert.isNull(reattached.expiresAt);
    assert.equal(reattached.code, created.code);
    assert.isTrue(registry.isSenderToken(created.sessionId, created.senderToken));

    nowMs = graceExpiry + DEFAULT_GRACE_MS;
    assert.isNotNull(registry.byId(created.sessionId));
  });

  test('ignores stale or repeated detaches and unknown sessions', ({ assert }): void => {
    let nowMs = BASE_NOW_MS;
    const registry = new SessionRegistry({
      now: (): number => nowMs,
      graceMs: DEFAULT_GRACE_MS,
      maxSessionsPerNetwork: DEFAULT_MAX_SESSIONS_PER_NETWORK,
    });

    const created = registry.create(DEFAULT_INPUT);
    const conn1 = requireConnectionId(registry.attachSender(created.sessionId), 'conn1');
    const conn2 = requireConnectionId(registry.attachSender(created.sessionId), 'conn2');
    assert.notEqual(conn2, conn1);

    // Stale disconnect for conn1 must not detach the newer conn2.
    registry.detachSender(created.sessionId, conn1);
    assert.isNull(requireSession(registry.byId(created.sessionId), 'still attached').expiresAt);

    // Disconnecting the current connection starts the grace timer.
    nowMs += 2_000;
    registry.detachSender(created.sessionId, conn2);
    const expectedExpiry = nowMs + DEFAULT_GRACE_MS;
    assert.equal(requireSession(registry.byId(created.sessionId), 'first detach').expiresAt, expectedExpiry);

    // A duplicate detach does not push out the grace deadline.
    nowMs += 5_000;
    registry.detachSender(created.sessionId, conn2);
    assert.equal(requireSession(registry.byId(created.sessionId), 'second detach').expiresAt, expectedExpiry);

    // Unknown sessions are ignored without throwing.
    registry.detachSender('unknown-session', 1);
  });

  test('expires sessions at exact boundary across every method without sweep', ({ assert }): void => {
    let nowMs = BASE_NOW_MS;
    const registry = new SessionRegistry({
      now: (): number => nowMs,
      graceMs: DEFAULT_GRACE_MS,
      maxSessionsPerNetwork: DEFAULT_MAX_SESSIONS_PER_NETWORK,
    });

    const created = registry.create(DEFAULT_INPUT);

    nowMs = created.expiresAt - 1;
    assert.isNotNull(registry.byId(created.sessionId));
    assert.isNotNull(registry.byCode(created.code));
    assert.lengthOf(registry.nearby(DEFAULT_INPUT.ip), 1);
    assert.isTrue(registry.isSenderToken(created.sessionId, created.senderToken));
    assert.isTrue(registry.setDiscoverable(created.sessionId, true));

    nowMs = created.expiresAt;
    assert.isNull(registry.byId(created.sessionId));
    assert.isNull(registry.byCode(created.code));
    assert.isEmpty(registry.nearby(DEFAULT_INPUT.ip));
    assert.isFalse(registry.isSenderToken(created.sessionId, created.senderToken));
    assert.isNull(registry.attachSender(created.sessionId));
    assert.isFalse(registry.setDiscoverable(created.sessionId, false));
    assert.isFalse(registry.remove(created.sessionId));
  });

  test('sweeps only expired unattached sessions and leaves attached sessions untouched', ({ assert }): void => {
    let nowMs = BASE_NOW_MS;
    const registry = new SessionRegistry({
      now: (): number => nowMs,
      graceMs: DEFAULT_GRACE_MS,
      maxSessionsPerNetwork: DEFAULT_MAX_SESSIONS_PER_NETWORK,
    });

    const first = registry.create({ ...DEFAULT_INPUT, name: 'First' });
    const attached = registry.create({ ...DEFAULT_INPUT, name: 'Attached' });
    requireConnectionId(registry.attachSender(attached.sessionId), 'attached');

    nowMs += 5_000;
    const later = registry.create({ ...DEFAULT_INPUT, name: 'Later' });

    nowMs = BASE_NOW_MS + DEFAULT_GRACE_MS;
    assert.deepEqual(registry.sweep(), [first.sessionId]);
    assert.deepEqual(registry.sweep(), []);
    assert.isNotNull(registry.byId(attached.sessionId));
    assert.isNotNull(registry.byId(later.sessionId));

    nowMs += 1_000_000;
    assert.deepEqual(registry.sweep(), [later.sessionId]);
    assert.deepEqual(registry.sweep(), []);
    assert.isNull(requireSession(registry.byId(attached.sessionId), 'attached after sweep').expiresAt);
  });

  test('toggles discoverability immediately in both directions', ({ assert }): void => {
    const registry = new SessionRegistry({
      now: (): number => BASE_NOW_MS,
      graceMs: DEFAULT_GRACE_MS,
      maxSessionsPerNetwork: DEFAULT_MAX_SESSIONS_PER_NETWORK,
    });

    const created = registry.create(DEFAULT_INPUT);
    assert.lengthOf(registry.nearby(DEFAULT_INPUT.ip), 1);

    assert.isTrue(registry.setDiscoverable(created.sessionId, false));
    assert.isFalse(requireSession(registry.byId(created.sessionId), 'hidden').discoverable);
    assert.isEmpty(registry.nearby(DEFAULT_INPUT.ip));

    assert.isTrue(registry.setDiscoverable(created.sessionId, true));
    assert.isTrue(requireSession(registry.byId(created.sessionId), 'visible').discoverable);
    assert.lengthOf(registry.nearby(DEFAULT_INPUT.ip), 1);

    assert.isFalse(registry.setDiscoverable('unknown-session', true));
  });

  test('removes sessions immediately for every method even while a sender is attached', ({ assert }): void => {
    const registry = new SessionRegistry({
      now: (): number => BASE_NOW_MS,
      graceMs: DEFAULT_GRACE_MS,
      maxSessionsPerNetwork: DEFAULT_MAX_SESSIONS_PER_NETWORK,
    });

    const created = registry.create(DEFAULT_INPUT);
    requireConnectionId(registry.attachSender(created.sessionId), 'attached');

    assert.isTrue(registry.remove(created.sessionId));
    assert.isNull(registry.byId(created.sessionId));
    assert.isNull(registry.byCode(created.code));
    assert.isEmpty(registry.nearby(DEFAULT_INPUT.ip));
    assert.isFalse(registry.isSenderToken(created.sessionId, created.senderToken));
    assert.isFalse(registry.setDiscoverable(created.sessionId, false));
    assert.isNull(registry.attachSender(created.sessionId));
    assert.isFalse(registry.remove(created.sessionId));
    assert.isEmpty(registry.sweep());

    assert.isFalse(registry.remove('unknown-session'));
  });

  test('preserves a reused code when sweeping the expired session that held it', ({ assert }): void => {
    let nowMs = BASE_NOW_MS;
    const registry = new SessionRegistry({
      now: (): number => nowMs,
      graceMs: DEFAULT_GRACE_MS,
      maxSessionsPerNetwork: DEFAULT_MAX_SESSIONS_PER_NETWORK,
      generateCode: createCodeSequence(['AAAA22', 'AAAA22']),
    });

    const sessionA = registry.create({ ...DEFAULT_INPUT, name: 'Session A' });
    nowMs = sessionA.expiresAt;

    const sessionB = registry.create({ ...DEFAULT_INPUT, name: 'Session B' });
    assert.equal(sessionB.code, 'AAAA22');
    assert.notEqual(sessionB.sessionId, sessionA.sessionId);

    // Sweeping the expired session must not delete the code entry reassigned to session B.
    assert.deepEqual(registry.sweep(), [sessionA.sessionId]);
    assert.equal(requireSession(registry.byCode('AAAA22'), 'reused code').sessionId, sessionB.sessionId);
    assert.deepEqual(registry.nearby(DEFAULT_INPUT.ip), [
      { code: 'AAAA22', name: 'Session B', platform: DEFAULT_INPUT.platform },
    ]);
  });

  test('keeps expired sessions visible to sweep after reads and failed mutations', ({ assert }): void => {
    let nowMs = BASE_NOW_MS;
    const registry = new SessionRegistry({
      now: (): number => nowMs,
      graceMs: DEFAULT_GRACE_MS,
      maxSessionsPerNetwork: DEFAULT_MAX_SESSIONS_PER_NETWORK,
    });

    const created = registry.create(DEFAULT_INPUT);
    nowMs = created.expiresAt;

    assert.isNull(registry.byId(created.sessionId));
    assert.isNull(registry.byCode(created.code));
    assert.isEmpty(registry.nearby(DEFAULT_INPUT.ip));
    assert.isFalse(registry.isSenderToken(created.sessionId, created.senderToken));
    assert.isNull(registry.attachSender(created.sessionId));
    assert.isFalse(registry.setDiscoverable(created.sessionId, false));
    assert.isFalse(registry.remove(created.sessionId));

    // Lookups and failed mutations on an expired session must leave it for sweep() so waiting offers fail.
    assert.deepEqual(registry.sweep(), [created.sessionId]);
    assert.deepEqual(registry.sweep(), []);
  });

  test('accepts a non-IP address on create and excludes it from nearby lookups', ({ assert }): void => {
    const nonIp = 'not-an-ip';
    const registry = new SessionRegistry({
      now: (): number => BASE_NOW_MS,
      graceMs: DEFAULT_GRACE_MS,
      maxSessionsPerNetwork: DEFAULT_MAX_SESSIONS_PER_NETWORK,
    });

    const created = registry.create({ ...DEFAULT_INPUT, ip: nonIp });
    assert.equal(requireSession(registry.byId(created.sessionId), 'non-ip byId').code, created.code);
    assert.equal(requireSession(registry.byCode(created.code), 'non-ip byCode').sessionId, created.sessionId);
    assert.isTrue(registry.isSenderToken(created.sessionId, created.senderToken));

    // A non-IP address has no valid network key, so even an identical string must not match in nearby.
    assert.isEmpty(registry.nearby(nonIp));
    assert.isEmpty(registry.nearby(DEFAULT_INPUT.ip));

    requireConnectionId(registry.attachSender(created.sessionId), 'non-ip attach');
    assert.isNull(requireSession(registry.byId(created.sessionId), 'non-ip attached').expiresAt);
    assert.isEmpty(registry.nearby(nonIp));
  });

  test('isolates returned byCode views from caller mutations', ({ assert }): void => {
    const registry = new SessionRegistry({
      now: (): number => BASE_NOW_MS,
      graceMs: DEFAULT_GRACE_MS,
      maxSessionsPerNetwork: DEFAULT_MAX_SESSIONS_PER_NETWORK,
    });
    const created = registry.create(DEFAULT_INPUT);

    const view = requireSession(registry.byCode(created.code), 'byCode initial');
    view.name = 'Mutated';
    view.discoverable = false;
    view.expiresAt = 0;

    const secondByCode = requireSession(registry.byCode(created.code), 'byCode second');
    assert.equal(secondByCode.name, DEFAULT_INPUT.name);
    assert.isTrue(secondByCode.discoverable);
    assert.equal(secondByCode.expiresAt, BASE_NOW_MS + DEFAULT_GRACE_MS);

    const byIdView = requireSession(registry.byId(created.sessionId), 'byId after byCode mutation');
    assert.equal(byIdView.name, DEFAULT_INPUT.name);
    assert.isTrue(byIdView.discoverable);
    assert.equal(byIdView.expiresAt, BASE_NOW_MS + DEFAULT_GRACE_MS);
  });

  test('leaves an active session attached when detachSender receives an unknown sessionId', ({ assert }): void => {
    let nowMs = BASE_NOW_MS;
    const registry = new SessionRegistry({
      now: (): number => nowMs,
      graceMs: DEFAULT_GRACE_MS,
      maxSessionsPerNetwork: DEFAULT_MAX_SESSIONS_PER_NETWORK,
    });

    const created = registry.create(DEFAULT_INPUT);
    const connectionId = requireConnectionId(registry.attachSender(created.sessionId), 'active connection');
    assert.isNull(requireSession(registry.byId(created.sessionId), 'attached').expiresAt);

    registry.detachSender('unknown-session', connectionId);
    assert.isNull(requireSession(registry.byId(created.sessionId), 'after unknown detach').expiresAt);

    nowMs += DEFAULT_GRACE_MS;
    assert.isNull(requireSession(registry.byId(created.sessionId), 'past graceMs').expiresAt);
  });

  test('treats an expired session as gone when each method is the first call after expiry', ({ assert }): void => {
    const setupExpired = (): { registry: SessionRegistry; created: CreateSessionResponseType } => {
      let nowMs = BASE_NOW_MS;
      const registry = new SessionRegistry({
        now: (): number => nowMs,
        graceMs: DEFAULT_GRACE_MS,
        maxSessionsPerNetwork: DEFAULT_MAX_SESSIONS_PER_NETWORK,
      });
      const created = registry.create(DEFAULT_INPUT);
      nowMs = created.expiresAt;
      return { registry, created };
    };

    const byCodeCase = setupExpired();
    assert.isNull(byCodeCase.registry.byCode(byCodeCase.created.code));

    const nearbyCase = setupExpired();
    assert.isEmpty(nearbyCase.registry.nearby(DEFAULT_INPUT.ip));

    const tokenCase = setupExpired();
    assert.isFalse(tokenCase.registry.isSenderToken(tokenCase.created.sessionId, tokenCase.created.senderToken));

    const attachCase = setupExpired();
    assert.isNull(attachCase.registry.attachSender(attachCase.created.sessionId));

    const discoverableCase = setupExpired();
    assert.isFalse(discoverableCase.registry.setDiscoverable(discoverableCase.created.sessionId, false));

    const removeCase = setupExpired();
    assert.isFalse(removeCase.registry.remove(removeCase.created.sessionId));
  });

  test('removes a session at expiresAt minus one', ({ assert }): void => {
    let nowMs = BASE_NOW_MS;
    const registry = new SessionRegistry({
      now: (): number => nowMs,
      graceMs: DEFAULT_GRACE_MS,
      maxSessionsPerNetwork: DEFAULT_MAX_SESSIONS_PER_NETWORK,
    });

    const created = registry.create(DEFAULT_INPUT);
    nowMs = created.expiresAt - 1;

    assert.isTrue(registry.remove(created.sessionId));
    assert.isNull(registry.byId(created.sessionId));
  });

  test('enforces maxSessionsPerNetwork per IPv4 network without storing rejected sessions', ({ assert }): void => {
    const maxSessionsPerNetwork = 3;
    const registry = new SessionRegistry({
      now: (): number => BASE_NOW_MS,
      graceMs: DEFAULT_GRACE_MS,
      maxSessionsPerNetwork,
    });
    const fullIp = '203.0.113.10';
    const created: CreateSessionResponseType[] = [];

    for (let index = 0; index < maxSessionsPerNetwork; index += 1) {
      created.push(registry.create({ ...DEFAULT_INPUT, name: `Sender ${index}`, discoverable: true, ip: fullIp }));
    }
    assert.lengthOf(created, maxSessionsPerNetwork);

    assert.throws((): void => {
      registry.create({ ...DEFAULT_INPUT, name: 'Overflow', discoverable: true, ip: fullIp });
    }, SessionLimitError);

    const expectedNearby: NearbySessionType[] = created.map((session, index): NearbySessionType => ({
      code: session.code,
      name: `Sender ${index}`,
      platform: DEFAULT_INPUT.platform,
    }));
    assert.deepEqual(registry.nearby(fullIp), expectedNearby);
    for (const session of created) {
      const view = requireSession(registry.byId(session.sessionId), session.sessionId);
      assert.equal(view.code, session.code);
      assert.isTrue(registry.isSenderToken(session.sessionId, session.senderToken));
    }

    const otherIp = '203.0.113.11';
    const other = registry.create({ ...DEFAULT_INPUT, name: 'Other Network', discoverable: true, ip: otherIp });
    assert.isNotNull(registry.byId(other.sessionId));
  });

  test('shares the per-network limit within one IPv6 /64 and isolates other /64 prefixes', ({ assert }): void => {
    const maxSessionsPerNetwork = 3;
    const registry = new SessionRegistry({
      now: (): number => BASE_NOW_MS,
      graceMs: DEFAULT_GRACE_MS,
      maxSessionsPerNetwork,
    });
    const subnetA1 = '2001:db8:cafe:1001::1';
    const subnetA2 = '2001:db8:cafe:1001::2';
    const subnetB = '2001:db8:cafe:1002::1';

    for (let index = 0; index < maxSessionsPerNetwork; index += 1) {
      const ip = index === 0 ? subnetA1 : subnetA2;
      registry.create({ ...DEFAULT_INPUT, name: `Subnet A ${index}`, ip });
    }

    assert.throws((): void => {
      registry.create({ ...DEFAULT_INPUT, name: 'Overflow A2', ip: subnetA2 });
    }, SessionLimitError);
    assert.throws((): void => {
      registry.create({ ...DEFAULT_INPUT, name: 'Overflow A1', ip: subnetA1 });
    }, SessionLimitError);

    const otherSubnet = registry.create({ ...DEFAULT_INPUT, name: 'Subnet B', ip: subnetB });
    assert.isNotNull(registry.byId(otherSubnet.sessionId));
  });

  test('frees a network slot on remove or exact expiry without sweep while keeping attached sessions counted', ({
    assert,
  }): void => {
    let nowMs = BASE_NOW_MS;
    const maxSessionsPerNetwork = 3;
    const registry = new SessionRegistry({
      now: (): number => nowMs,
      graceMs: DEFAULT_GRACE_MS,
      maxSessionsPerNetwork,
    });

    const networkOneIp = '203.0.113.20';
    const networkOneSessions: CreateSessionResponseType[] = [];
    for (let index = 0; index < maxSessionsPerNetwork; index += 1) {
      networkOneSessions.push(registry.create({ ...DEFAULT_INPUT, name: `Net1 ${index}`, ip: networkOneIp }));
    }
    assert.throws((): void => {
      registry.create({ ...DEFAULT_INPUT, name: 'Net1 Overflow', ip: networkOneIp });
    }, SessionLimitError);

    const [firstNetworkOne] = networkOneSessions;
    if (firstNetworkOne === undefined) {
      throw new Error('Expected at least one session in the first network');
    }
    assert.isTrue(registry.remove(firstNetworkOne.sessionId));

    const afterRemove = registry.create({ ...DEFAULT_INPUT, name: 'Net1 Replacement', ip: networkOneIp });
    assert.isNotNull(registry.byId(afterRemove.sessionId));
    assert.throws((): void => {
      registry.create({ ...DEFAULT_INPUT, name: 'Net1 Full Again', ip: networkOneIp });
    }, SessionLimitError);

    const networkTwoIp = '203.0.113.21';
    const expiringSession = registry.create({ ...DEFAULT_INPUT, name: 'Net2 Expiring', ip: networkTwoIp });
    for (let index = 1; index < maxSessionsPerNetwork; index += 1) {
      const attached = registry.create({ ...DEFAULT_INPUT, name: `Net2 Attached ${index}`, ip: networkTwoIp });
      requireConnectionId(registry.attachSender(attached.sessionId), `Net2 Attached ${index}`);
    }

    nowMs = expiringSession.expiresAt - 1;
    assert.throws((): void => {
      registry.create({ ...DEFAULT_INPUT, name: 'Net2 Before Expiry', ip: networkTwoIp });
    }, SessionLimitError);

    // An expired session frees its slot at expiresAt even before sweep() removes it.
    nowMs = expiringSession.expiresAt;
    const replacement = registry.create({ ...DEFAULT_INPUT, name: 'Net2 Replacement', ip: networkTwoIp });
    assert.isNotNull(registry.byId(replacement.sessionId));
    assert.throws((): void => {
      registry.create({ ...DEFAULT_INPUT, name: 'Net2 Full After Expiry', ip: networkTwoIp });
    }, SessionLimitError);

    // An attached sender has no expiry, so all slots stay counted past another grace period.
    requireConnectionId(registry.attachSender(replacement.sessionId), 'Net2 Replacement');
    nowMs += DEFAULT_GRACE_MS + DEFAULT_GRACE_MS;
    assert.throws((): void => {
      registry.create({ ...DEFAULT_INPUT, name: 'Net2 Attached Still Counts', ip: networkTwoIp });
    }, SessionLimitError);
  });
});
