import { test } from '@japa/runner';
import { ErrorCodeEnum } from '@airsong/protocol';

import { assertErrorBody, nextClientIp, sendRequest, TEST_TIMEOUT_MS } from '../helpers/http.js';
import { startTestApp, type TestAppType } from '../helpers/test_app.js';

const UNKNOWN_API_PATHS: readonly string[] = ['/api', '/api/', '/api/nope', '/api/nope/nested', '/api/nope?query=1'];

test.group('API 404 handling', (group): void => {
  group.each.timeout(TEST_TIMEOUT_MS);

  let testApp: TestAppType;

  group.setup(async (): Promise<void> => {
    testApp = await startTestApp();
  });

  test('returns 404 NOT_FOUND JSON body for GET on /api and unknown /api/* paths', async ({
    assert,
  }): Promise<void> => {
    for (const path of UNKNOWN_API_PATHS) {
      const response = await sendRequest(`${testApp.baseUrl}${path}`, {
        method: 'GET',
        ip: nextClientIp(),
      });

      await assertErrorBody(assert, response, {
        status: 404,
        code: ErrorCodeEnum.NOT_FOUND,
      });

      const contentType = response.headers.get('content-type') ?? '';
      assert.include(contentType, 'application/json', `Expected JSON content-type for GET ${path}`);
      assert.notInclude(contentType, 'text/html', `Must never return HTML for GET ${path}`);
    }
  });

  test('returns 404 with an empty body for HEAD on /api and unknown /api/* paths', async ({
    assert,
  }): Promise<void> => {
    for (const path of UNKNOWN_API_PATHS) {
      const response = await sendRequest(`${testApp.baseUrl}${path}`, {
        method: 'HEAD',
        ip: nextClientIp(),
      });

      assert.equal(response.status, 404, `Expected 404 for HEAD ${path}`);
      const contentType = response.headers.get('content-type') ?? '';
      assert.notInclude(contentType, 'text/html', `Must never return HTML for HEAD ${path}`);

      const bodyText = await response.text();
      assert.equal(bodyText, '', `Expected empty body for HEAD ${path}`);
    }
  });

  test('keeps GET /api/health returning 200 ok', async ({ assert }): Promise<void> => {
    const response = await sendRequest(`${testApp.baseUrl}/api/health`, {
      method: 'GET',
      ip: nextClientIp(),
    });

    assert.equal(response.status, 200);
    const body: unknown = await response.json();
    assert.deepEqual(body, { status: 'ok' });
  });

  test('returns 404 NOT_FOUND for POST on an unknown /api path', async ({ assert }): Promise<void> => {
    const response = await sendRequest(`${testApp.baseUrl}/api/nope`, {
      method: 'POST',
      ip: nextClientIp(),
    });

    await assertErrorBody(assert, response, {
      status: 404,
      code: ErrorCodeEnum.NOT_FOUND,
    });
  });
});
