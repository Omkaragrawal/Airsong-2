import { createHmac } from 'node:crypto';
import { test } from '@japa/runner';
import { iceServersResponseSchema, type IceServersResponseType, type IceServerType } from '@airsong/protocol';

import { buildIceServers, parseIceConfig, type IceConfigType, type IceEnvType } from '#ice/ice_servers';

const DEFAULT_STUN_URL = 'stun:stun.l.google.com:19302';
const DEFAULT_TURN_TTL = 86_400;
const FRACTIONAL_NOW_MS = 1_700_000_000_999;
const SECRET_MARKER = 'secret-marker-991a-never-leak';
const CREDENTIAL_MARKER = 'credential-marker-882b-never-leak';

type InvalidEnvCaseType = {
  label: string;
  env: IceEnvType;
  expectedVarNames: readonly string[];
};

function requireServer(servers: readonly IceServerType[], index: number, label: string): IceServerType {
  const server = servers[index];
  if (server === undefined) {
    throw new Error(`Expected ICE server at index ${index} for ${label}`);
  }
  return server;
}

function captureParseError(env: IceEnvType, label: string): Error {
  try {
    parseIceConfig(env);
  } catch (error: unknown) {
    if (error instanceof Error) {
      return error;
    }
    throw new Error(`Expected Error for ${label}, received ${String(error)}`, { cause: error });
  }
  throw new Error(`Expected parseIceConfig to throw for ${label}`);
}

test.group('parseIceConfig and buildIceServers', (): void => {
  test('treats missing, undefined, empty, and whitespace-only env vars as unset defaults', ({ assert }): void => {
    const cases: { label: string; env: IceEnvType }[] = [
      { label: 'empty object', env: {} },
      {
        label: 'explicit undefined values',
        env: {
          STUN_URLS: undefined,
          TURN_URLS: undefined,
          TURN_USERNAME: undefined,
          TURN_CREDENTIAL: undefined,
          TURN_SECRET: undefined,
          TURN_TTL: undefined,
        },
      },
      {
        label: 'empty strings',
        env: {
          STUN_URLS: '',
          TURN_URLS: '',
          TURN_USERNAME: '',
          TURN_CREDENTIAL: '',
          TURN_SECRET: '',
          TURN_TTL: '',
        },
      },
      {
        label: 'whitespace-only strings',
        env: {
          STUN_URLS: '   \t ',
          TURN_URLS: '  ',
          TURN_USERNAME: '\t  ',
          TURN_CREDENTIAL: '   ',
          TURN_SECRET: ' \n ',
          TURN_TTL: '   ',
        },
      },
      {
        label: 'all-empty comma lists',
        env: {
          STUN_URLS: ' , ',
          TURN_URLS: ' , ',
        },
      },
    ];

    for (const testCase of cases) {
      const config: IceConfigType = parseIceConfig(testCase.env);
      const body: IceServersResponseType = buildIceServers(config, FRACTIONAL_NOW_MS);
      const parsed = iceServersResponseSchema.parse(body);

      assert.sameMembers(Object.keys(body), ['iceServers', 'ttl'], testCase.label);
      assert.equal(parsed.ttl, DEFAULT_TURN_TTL, testCase.label);
      assert.lengthOf(parsed.iceServers, 1, testCase.label);

      const rawStunEntry = requireServer(body.iceServers, 0, testCase.label);
      assert.sameMembers(Object.keys(rawStunEntry), ['urls'], testCase.label);
      assert.deepEqual(rawStunEntry.urls, [DEFAULT_STUN_URL], testCase.label);
      assert.deepEqual(parsed.iceServers, body.iceServers, testCase.label);
    }
  });

  test('trims list entries, drops empty comma entries, and preserves URL order', ({ assert }): void => {
    const config = parseIceConfig({
      STUN_URLS: '  stun:first.example.com , , stuns:second.example.com:5349 , stun:203.0.113.5:3478 , ',
      TURN_URLS: ' , turn:alpha.example.com:3478?transport=udp , , turns:[2001:db8::1]:5349?transport=tcp , ',
      TURN_USERNAME: 'fixed-user',
      TURN_CREDENTIAL: 'fixed-pass',
    });

    const body = buildIceServers(config, FRACTIONAL_NOW_MS);
    const parsed = iceServersResponseSchema.parse(body);
    assert.sameMembers(Object.keys(body), ['iceServers', 'ttl']);
    assert.equal(parsed.ttl, DEFAULT_TURN_TTL);
    assert.lengthOf(parsed.iceServers, 2);

    const stunEntry = requireServer(body.iceServers, 0, 'ordered STUN');
    assert.sameMembers(Object.keys(stunEntry), ['urls']);
    assert.deepEqual(stunEntry.urls, [
      'stun:first.example.com',
      'stuns:second.example.com:5349',
      'stun:203.0.113.5:3478',
    ]);

    const turnEntry = requireServer(body.iceServers, 1, 'ordered TURN');
    assert.sameMembers(Object.keys(turnEntry), ['urls', 'username', 'credential']);
    assert.deepEqual(turnEntry.urls, [
      'turn:alpha.example.com:3478?transport=udp',
      'turns:[2001:db8::1]:5349?transport=tcp',
    ]);
    assert.deepEqual(parsed.iceServers, body.iceServers);
  });

  test('accepts valid STUN_URLS formats across hostnames, IPv4, bracketed IPv6, and ports', ({ assert }): void => {
    const validUrls: readonly string[] = [
      'stun:stun.example.com',
      'stun:localhost',
      'stun:stun.example.com:1',
      'stun:stun.example.com:65535',
      'stuns:stun.example.com',
      'stuns:stun.example.com:5349',
      'stun:192.0.2.10',
      'stun:192.0.2.10:3478',
      'stuns:192.0.2.10:5349',
      'stun:[2001:db8::1]',
      'stun:[::1]:3478',
      'stuns:[2001:db8:85a3::8a2e:370:7334]:5349',
    ];

    for (const url of validUrls) {
      const config = parseIceConfig({ STUN_URLS: url });
      const body = buildIceServers(config, FRACTIONAL_NOW_MS);
      const stunEntry = requireServer(body.iceServers, 0, url);
      assert.deepEqual(stunEntry.urls, [url]);
    }
  });

  test('accepts valid TURN_URLS formats with optional ports and udp/tcp transport queries', ({ assert }): void => {
    const validUrls: readonly string[] = [
      'turn:turn.example.com',
      'turn:localhost:3478',
      'turn:turn.example.com:1',
      'turn:turn.example.com:65535',
      'turns:turn.example.com:5349',
      'turn:198.51.100.2',
      'turn:198.51.100.2:3478?transport=udp',
      'turns:198.51.100.2:5349?transport=tcp',
      'turn:[2001:db8::2]?transport=udp',
      'turns:[2001:db8::2]:5349?transport=tcp',
    ];

    for (const url of validUrls) {
      const config = parseIceConfig({
        TURN_URLS: url,
        TURN_SECRET: SECRET_MARKER,
      });
      const body = buildIceServers(config, FRACTIONAL_NOW_MS);
      const turnEntry = requireServer(body.iceServers, 1, url);
      assert.deepEqual(turnEntry.urls, [url]);
    }
  });

  test('refuses invalid STUN_URLS entries, names STUN_URLS, and hides secret and credential', ({ assert }): void => {
    const invalidUrls: readonly string[] = [
      'stun://stun.example.com',
      'stuns://stun.example.com:5349',
      'stun:stun .example.com',
      'stun:stun.example.com :3478',
      'stun:',
      'stun::3478',
      'stun:stun.example.com:0',
      'stun:stun.example.com:65536',
      'stun:stun.example.com:-1',
      'stun:stun.example.com:abc',
      'stun:stun.example.com:',
      'turn:stun.example.com',
      'turns:stun.example.com',
      'http:stun.example.com',
      'stun.example.com',
      'stun:stun.example.com?transport=udp',
      'stun:2001:db8::1',
      'stun:[2001:db8::1',
      'stun:[]',
      'stun:user@stun.example.com',
      'stun:stun.example.com/path',
      'stun:ok.example.com, stun://bad.example.com',
      'stun:[not-ipv6]',
      'stun:[fe80::1%eth0]',
      'STUN:stun.example.com',
    ];

    for (const badUrl of invalidUrls) {
      const secretError = captureParseError(
        {
          STUN_URLS: badUrl,
          TURN_URLS: 'turn:turn.example.com',
          TURN_SECRET: SECRET_MARKER,
        },
        `STUN_URLS=${badUrl} with secret`,
      );
      assert.isTrue(secretError.message.includes('STUN_URLS'), `Expected STUN_URLS in error for ${badUrl}`);
      assert.isFalse(secretError.message.includes(SECRET_MARKER), `Error leaked secret for ${badUrl}`);

      const credentialError = captureParseError(
        {
          STUN_URLS: badUrl,
          TURN_URLS: 'turn:turn.example.com',
          TURN_USERNAME: 'fixed-user',
          TURN_CREDENTIAL: CREDENTIAL_MARKER,
        },
        `STUN_URLS=${badUrl} with credential`,
      );
      assert.isTrue(credentialError.message.includes('STUN_URLS'), `Expected STUN_URLS in error for ${badUrl}`);
      assert.isFalse(credentialError.message.includes(CREDENTIAL_MARKER), `Error leaked credential for ${badUrl}`);
    }
  });

  test('refuses invalid TURN_URLS entries, names TURN_URLS, and hides secret and credential', ({ assert }): void => {
    const invalidUrls: readonly string[] = [
      'turn://turn.example.com',
      'turns://turn.example.com:5349',
      'turn:turn .example.com',
      'turn:turn.example.com?transport= udp',
      'turn:',
      'turn:?transport=udp',
      'turn::3478',
      'turn:turn.example.com:0',
      'turn:turn.example.com:65536',
      'turn:turn.example.com:-1',
      'turn:turn.example.com:abc',
      'turn:turn.example.com:',
      'stun:turn.example.com',
      'stuns:turn.example.com',
      'https://turn.example.com',
      'turn.example.com',
      'turn:turn.example.com?transport=tls',
      'turn:turn.example.com?transport=sctp',
      'turn:turn.example.com?foo=bar',
      'turn:turn.example.com?transport=udp&foo=bar',
      'turn:turn.example.com?',
      'turn:2001:db8::2',
      'turn:[2001:db8::2',
      'turn:[]',
      'turn:user@turn.example.com',
      'turn:turn.example.com/path',
      'turn:ok.example.com, turn://bad.example.com',
      'turn:[not-ipv6]',
      'turn:[fe80::1%eth0]',
      'TURN:turn.example.com',
      'turn:turn.example.com?transport=UDP',
    ];

    for (const badUrl of invalidUrls) {
      const secretError = captureParseError(
        {
          TURN_URLS: badUrl,
          TURN_SECRET: SECRET_MARKER,
        },
        `TURN_URLS=${badUrl} with secret`,
      );
      assert.isTrue(secretError.message.includes('TURN_URLS'), `Expected TURN_URLS in error for ${badUrl}`);
      assert.isFalse(secretError.message.includes(SECRET_MARKER), `Error leaked secret for ${badUrl}`);

      const credentialError = captureParseError(
        {
          TURN_URLS: badUrl,
          TURN_USERNAME: 'fixed-user',
          TURN_CREDENTIAL: CREDENTIAL_MARKER,
        },
        `TURN_URLS=${badUrl} with credential`,
      );
      assert.isTrue(credentialError.message.includes('TURN_URLS'), `Expected TURN_URLS in error for ${badUrl}`);
      assert.isFalse(credentialError.message.includes(CREDENTIAL_MARKER), `Error leaked credential for ${badUrl}`);
    }
  });

  test('names the position of a wrong list entry without printing it', ({ assert }): void => {
    const marker = 'url-password-marker';
    const stunError = captureParseError(
      { STUN_URLS: `stun:ok.example.com, stun:user:${marker}@bad.example.com` },
      'STUN_URLS list with a password-bearing second entry',
    );
    assert.isTrue(stunError.message.includes('entry 2'), 'STUN error should name entry 2');
    assert.isTrue(stunError.message.includes('stun:HOST'), 'STUN error should show the expected form');
    assert.isFalse(stunError.message.includes(marker), 'STUN error must not print the password');
    assert.isFalse(stunError.message.includes('bad.example.com'), 'STUN error must not print the host');
    assert.isUndefined(stunError.cause);

    const turnError = captureParseError(
      { TURN_URLS: `turn:ok.example.com, turn:user:${marker}@bad.example.com`, TURN_SECRET: SECRET_MARKER },
      'TURN_URLS list with a password-bearing second entry',
    );
    assert.isTrue(turnError.message.includes('entry 2'), 'TURN error should name entry 2');
    assert.isTrue(turnError.message.includes('turn:HOST'), 'TURN error should show the expected form');
    assert.isFalse(turnError.message.includes(marker), 'TURN error must not print the password');
    assert.isFalse(turnError.message.includes('bad.example.com'), 'TURN error must not print the host');
    assert.isUndefined(turnError.cause);
  });

  test('refuses mismatched TURN URL and credential combinations without leaking secrets', ({ assert }): void => {
    const cases: readonly InvalidEnvCaseType[] = [
      {
        label: 'TURN_URLS without any credentials',
        env: { TURN_URLS: 'turn:turn.example.com' },
        expectedVarNames: ['TURN_URLS', 'TURN_SECRET', 'TURN_USERNAME', 'TURN_CREDENTIAL'],
      },
      {
        label: 'TURN_URLS with whitespace-only TURN_SECRET',
        env: { TURN_URLS: 'turn:turn.example.com', TURN_SECRET: '   ' },
        expectedVarNames: ['TURN_URLS', 'TURN_SECRET', 'TURN_USERNAME', 'TURN_CREDENTIAL'],
      },
      {
        label: 'all-empty TURN_URLS list with TURN_SECRET',
        env: { TURN_URLS: ' , ', TURN_SECRET: SECRET_MARKER },
        expectedVarNames: ['TURN_SECRET', 'TURN_URLS'],
      },
      {
        label: 'TURN_SECRET without TURN_URLS',
        env: { TURN_SECRET: SECRET_MARKER },
        expectedVarNames: ['TURN_SECRET', 'TURN_URLS'],
      },
      {
        label: 'fixed credentials without TURN_URLS',
        env: { TURN_USERNAME: 'fixed-user', TURN_CREDENTIAL: CREDENTIAL_MARKER },
        expectedVarNames: ['TURN_URLS', 'TURN_USERNAME', 'TURN_CREDENTIAL'],
      },
      {
        label: 'TURN_USERNAME without TURN_CREDENTIAL',
        env: { TURN_URLS: 'turn:turn.example.com', TURN_USERNAME: 'fixed-user' },
        expectedVarNames: ['TURN_USERNAME', 'TURN_CREDENTIAL'],
      },
      {
        label: 'TURN_USERNAME with whitespace-only TURN_CREDENTIAL',
        env: { TURN_URLS: 'turn:turn.example.com', TURN_USERNAME: 'fixed-user', TURN_CREDENTIAL: '  ' },
        expectedVarNames: ['TURN_USERNAME', 'TURN_CREDENTIAL'],
      },
      {
        label: 'TURN_CREDENTIAL without TURN_USERNAME',
        env: { TURN_URLS: 'turn:turn.example.com', TURN_CREDENTIAL: CREDENTIAL_MARKER },
        expectedVarNames: ['TURN_USERNAME', 'TURN_CREDENTIAL'],
      },
      {
        label: 'TURN_SECRET together with TURN_USERNAME and TURN_CREDENTIAL',
        env: {
          TURN_URLS: 'turn:turn.example.com',
          TURN_SECRET: SECRET_MARKER,
          TURN_USERNAME: 'fixed-user',
          TURN_CREDENTIAL: CREDENTIAL_MARKER,
        },
        expectedVarNames: ['TURN_SECRET', 'TURN_USERNAME', 'TURN_CREDENTIAL'],
      },
      {
        label: 'TURN_SECRET together with TURN_USERNAME only',
        env: {
          TURN_URLS: 'turn:turn.example.com',
          TURN_SECRET: SECRET_MARKER,
          TURN_USERNAME: 'fixed-user',
        },
        expectedVarNames: ['TURN_SECRET', 'TURN_USERNAME', 'TURN_CREDENTIAL'],
      },
      {
        label: 'TURN_SECRET together with TURN_CREDENTIAL only',
        env: {
          TURN_URLS: 'turn:turn.example.com',
          TURN_SECRET: SECRET_MARKER,
          TURN_CREDENTIAL: CREDENTIAL_MARKER,
        },
        expectedVarNames: ['TURN_SECRET', 'TURN_USERNAME', 'TURN_CREDENTIAL'],
      },
    ];

    for (const testCase of cases) {
      const error = captureParseError(testCase.env, testCase.label);
      const namesEveryVariable = testCase.expectedVarNames.every((name): boolean => error.message.includes(name));
      assert.isTrue(
        namesEveryVariable,
        `Expected error for ${testCase.label} to name all of ${testCase.expectedVarNames.join(', ')}`,
      );
      assert.isFalse(error.message.includes(SECRET_MARKER), `Error leaked secret for ${testCase.label}`);
      assert.isFalse(error.message.includes(CREDENTIAL_MARKER), `Error leaked credential for ${testCase.label}`);
    }
  });

  test('validates TURN_TTL as a positive whole number and hides secret and credential on failure', ({
    assert,
  }): void => {
    const validTtls: readonly string[] = ['1', '60', '3600', '86400', ' 60 '];
    for (const rawTtl of validTtls) {
      const config = parseIceConfig({ TURN_TTL: rawTtl });
      const body = buildIceServers(config, FRACTIONAL_NOW_MS);
      assert.equal(body.ttl, Number.parseInt(rawTtl, 10));
    }

    const invalidTtls: readonly string[] = [
      '0',
      '-5',
      '1.5',
      '1e3',
      '60s',
      'abc',
      '+60',
      '10_000',
      '1.0',
      '-0',
      '9007199254740993',
      '9'.repeat(309),
    ];
    for (const rawTtl of invalidTtls) {
      const stunOnlyError = captureParseError({ TURN_TTL: rawTtl }, `TURN_TTL=${rawTtl} without TURN`);
      assert.isTrue(stunOnlyError.message.includes('TURN_TTL'), `Expected TURN_TTL in error for ${rawTtl}`);

      const secretError = captureParseError(
        {
          TURN_URLS: 'turn:turn.example.com',
          TURN_SECRET: SECRET_MARKER,
          TURN_TTL: rawTtl,
        },
        `TURN_TTL=${rawTtl} with secret`,
      );
      assert.isTrue(secretError.message.includes('TURN_TTL'), `Expected TURN_TTL in error for ${rawTtl}`);
      assert.isFalse(secretError.message.includes(SECRET_MARKER), `Error leaked secret for TURN_TTL=${rawTtl}`);

      const credentialError = captureParseError(
        {
          TURN_URLS: 'turn:turn.example.com',
          TURN_USERNAME: 'fixed-user',
          TURN_CREDENTIAL: CREDENTIAL_MARKER,
          TURN_TTL: rawTtl,
        },
        `TURN_TTL=${rawTtl} with credential`,
      );
      assert.isTrue(credentialError.message.includes('TURN_TTL'), `Expected TURN_TTL in error for ${rawTtl}`);
      assert.isFalse(
        credentialError.message.includes(CREDENTIAL_MARKER),
        `Error leaked credential for TURN_TTL=${rawTtl}`,
      );
    }
  });

  test('passes fixed TURN credentials through unchanged alongside STUN servers and TTL', ({ assert }): void => {
    const config = parseIceConfig({
      STUN_URLS: 'stun:stun.example.com',
      TURN_URLS: 'turn:turn.example.com:3478?transport=udp, turns:turn.example.com:5349?transport=tcp',
      TURN_USERNAME: 'fixed-user-42',
      TURN_CREDENTIAL: 'fixed-cred-xyz',
      TURN_TTL: '1200',
    });

    const first = buildIceServers(config, FRACTIONAL_NOW_MS);
    const second = buildIceServers(config, FRACTIONAL_NOW_MS + 5_000);

    for (const body of [first, second]) {
      const parsed = iceServersResponseSchema.parse(body);
      assert.sameMembers(Object.keys(body), ['iceServers', 'ttl']);
      assert.equal(parsed.ttl, 1200);
      assert.lengthOf(parsed.iceServers, 2);

      const stunEntry = requireServer(body.iceServers, 0, 'fixed STUN');
      assert.sameMembers(Object.keys(stunEntry), ['urls']);
      assert.deepEqual(stunEntry.urls, ['stun:stun.example.com']);

      const turnEntry = requireServer(body.iceServers, 1, 'fixed TURN');
      assert.sameMembers(Object.keys(turnEntry), ['urls', 'username', 'credential']);
      assert.deepEqual(turnEntry.urls, [
        'turn:turn.example.com:3478?transport=udp',
        'turns:turn.example.com:5349?transport=tcp',
      ]);
      assert.equal(turnEntry.username, 'fixed-user-42');
      assert.equal(turnEntry.credential, 'fixed-cred-xyz');
      assert.deepEqual(parsed.iceServers, body.iceServers);
    }
  });

  test('generates per-call HMAC credentials using floored nowMs without reading a clock', ({ assert }): void => {
    const ttlSeconds = 3600;
    const config = parseIceConfig({
      TURN_URLS: 'turn:turn.example.com:3478?transport=udp',
      TURN_SECRET: SECRET_MARKER,
      TURN_TTL: String(ttlSeconds),
    });

    const first = buildIceServers(config, FRACTIONAL_NOW_MS);
    const second = buildIceServers(config, FRACTIONAL_NOW_MS);
    const expectedExpiry = Math.floor(FRACTIONAL_NOW_MS / 1000) + ttlSeconds;
    const usernames: string[] = [];

    for (const body of [first, second]) {
      const parsed = iceServersResponseSchema.parse(body);
      assert.sameMembers(Object.keys(body), ['iceServers', 'ttl']);
      assert.equal(parsed.ttl, ttlSeconds);
      assert.lengthOf(parsed.iceServers, 2);

      const stunEntry = requireServer(body.iceServers, 0, 'HMAC STUN');
      assert.sameMembers(Object.keys(stunEntry), ['urls']);
      assert.deepEqual(stunEntry.urls, [DEFAULT_STUN_URL]);

      const turnEntry = requireServer(body.iceServers, 1, 'HMAC TURN');
      assert.sameMembers(Object.keys(turnEntry), ['urls', 'username', 'credential']);
      assert.deepEqual(turnEntry.urls, ['turn:turn.example.com:3478?transport=udp']);
      assert.deepEqual(parsed.iceServers, body.iceServers);

      const { username, credential } = turnEntry;
      if (username === undefined || credential === undefined) {
        throw new Error('Expected generated username and credential');
      }
      const parts = username.split(':');
      assert.lengthOf(parts, 2);
      const [expiryText, randomPart] = parts;
      if (expiryText === undefined || randomPart === undefined) {
        throw new Error('Expected <expiry>:<random> username parts');
      }
      assert.equal(expiryText, String(expectedExpiry));
      assert.isAbove(randomPart.length, 0);

      const expectedCredential = createHmac('sha1', SECRET_MARKER).update(username).digest('base64');
      assert.equal(credential, expectedCredential);
      assert.isFalse(JSON.stringify(body).includes(SECRET_MARKER));
      usernames.push(username);
    }

    const [firstUsername, secondUsername] = usernames;
    if (firstUsername === undefined || secondUsername === undefined) {
      throw new Error('Expected two generated usernames');
    }
    assert.notEqual(firstUsername, secondUsername);

    // Passing a timestamp in 1970 verifies buildIceServers computes expiry strictly from nowMs.
    const defaultTtlConfig = parseIceConfig({
      TURN_URLS: 'turn:turn.example.com',
      TURN_SECRET: SECRET_MARKER,
    });
    const pastNowMs = 1_000_999;
    const pastBody = buildIceServers(defaultTtlConfig, pastNowMs);
    const pastTurn = requireServer(pastBody.iceServers, 1, 'past nowMs');
    if (pastTurn.username === undefined || pastTurn.credential === undefined) {
      throw new Error('Expected generated username and credential for past nowMs');
    }
    const pastParts = pastTurn.username.split(':');
    assert.lengthOf(pastParts, 2);
    assert.equal(pastParts[0], String(Math.floor(pastNowMs / 1000) + DEFAULT_TURN_TTL));
    assert.equal(pastTurn.credential, createHmac('sha1', SECRET_MARKER).update(pastTurn.username).digest('base64'));
  });

  test('does not mutate the input env object passed to parseIceConfig', ({ assert }): void => {
    const env: IceEnvType = Object.freeze({
      STUN_URLS: ' stun:stun.example.com ',
      TURN_URLS: ' turn:turn.example.com ',
      TURN_SECRET: SECRET_MARKER,
      TURN_TTL: '600',
    });

    const config = parseIceConfig(env);
    const body = buildIceServers(config, FRACTIONAL_NOW_MS);
    assert.equal(body.ttl, 600);
  });

  test('uses TURN credentials exactly as given, including surrounding whitespace', ({ assert }): void => {
    const fixedConfig = parseIceConfig({
      TURN_URLS: 'turn:turn.example.com',
      TURN_USERNAME: ' user ',
      TURN_CREDENTIAL: ' pass ',
    });
    const fixedBody = buildIceServers(fixedConfig, FRACTIONAL_NOW_MS);
    const fixedTurn = requireServer(fixedBody.iceServers, 1, 'spaced fixed credentials');
    assert.equal(fixedTurn.username, ' user ');
    assert.equal(fixedTurn.credential, ' pass ');

    const secretConfig = parseIceConfig({ TURN_URLS: 'turn:turn.example.com', TURN_SECRET: ' secret ' });
    const secretBody = buildIceServers(secretConfig, FRACTIONAL_NOW_MS);
    const secretTurn = requireServer(secretBody.iceServers, 1, 'spaced secret');
    const { username, credential } = secretTurn;
    if (username === undefined || credential === undefined) {
      throw new Error('Expected generated username and credential for spaced secret');
    }
    assert.equal(credential, createHmac('sha1', ' secret ').update(username).digest('base64'));
  });
});
