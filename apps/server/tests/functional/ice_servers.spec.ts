import { test } from '@japa/runner';
import { iceServersResponseSchema } from '@airsong/protocol';

import { nextClientIp, sendRequest, TEST_TIMEOUT_MS } from '../helpers/http.js';
import { startTestApp, type TestAppType } from '../helpers/test_app.js';

test.group('GET /api/ice-servers', (group): void => {
  group.each.timeout(TEST_TIMEOUT_MS);

  let testApp: TestAppType;

  group.setup(async (): Promise<void> => {
    testApp = await startTestApp();
  });

  test('returns default STUN server and TTL with no-store and exact keys without auth', async ({
    assert,
  }): Promise<void> => {
    const response = await sendRequest(`${testApp.baseUrl}/api/ice-servers`, {
      method: 'GET',
      ip: nextClientIp(),
    });

    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');

    const rawBody: unknown = await response.json();
    assert.isObject(rawBody);
    assert.isNotNull(rawBody);
    const record = rawBody as Record<string, unknown>;
    assert.sameMembers(Object.keys(record), ['iceServers', 'ttl']);
    assert.isArray(record.iceServers);
    const rawServers = record.iceServers as unknown[];
    assert.lengthOf(rawServers, 1);
    const [rawFirstServer] = rawServers;
    assert.isObject(rawFirstServer);
    assert.isNotNull(rawFirstServer);
    assert.sameMembers(Object.keys(rawFirstServer as Record<string, unknown>), ['urls']);

    const body = iceServersResponseSchema.parse(rawBody);
    assert.equal(body.ttl, 86_400);
    assert.lengthOf(body.iceServers, 1);

    const [stunServer] = body.iceServers;
    if (stunServer === undefined) {
      throw new Error('Expected default STUN server entry');
    }
    assert.deepEqual(stunServer, { urls: ['stun:stun.l.google.com:19302'] });
  });

  test('sends Access-Control-Allow-Origin only for allowed origins', async ({ assert }): Promise<void> => {
    const allowedResponse = await sendRequest(`${testApp.baseUrl}/api/ice-servers`, {
      method: 'GET',
      ip: nextClientIp(),
      headers: { origin: 'https://sender.test' },
    });
    assert.equal(allowedResponse.status, 200);
    assert.equal(allowedResponse.headers.get('access-control-allow-origin'), 'https://sender.test');
    assert.equal(allowedResponse.headers.get('cache-control'), 'no-store');
    const allowedRaw: unknown = await allowedResponse.json();
    iceServersResponseSchema.parse(allowedRaw);

    const disallowedResponse = await sendRequest(`${testApp.baseUrl}/api/ice-servers`, {
      method: 'GET',
      ip: nextClientIp(),
      headers: { origin: 'https://disallowed.example' },
    });
    assert.equal(disallowedResponse.status, 200);
    assert.isNull(disallowedResponse.headers.get('access-control-allow-origin'));
    const disallowedRaw: unknown = await disallowedResponse.json();
    iceServersResponseSchema.parse(disallowedRaw);
  });
});
