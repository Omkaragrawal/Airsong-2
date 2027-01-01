import { test } from '@japa/runner';

import { DEFAULT_MAX_SESSIONS_PER_NETWORK, DEFAULT_MAX_WAITING_LISTENERS_PER_SESSION } from '#config/limits';

import { startTestApp } from '../helpers/test_app.js';

/**
 * Guards the wiring from each limit env variable to its default. The shared test app boots with both
 * variables unset (see applyTestEnv), so `#start/env` — imported dynamically only after the app has
 * started and validated the env — must report each variable's own default. Without this a swapped pair
 * (the sessions default read for the listeners variable, or the reverse) would pass every behaviour test,
 * since both defaults happen to be plain positive integers.
 */
test.group('limit env defaults', (group): void => {
  group.setup(async (): Promise<void> => {
    await startTestApp();
  });

  test('#start/env resolves each limit variable to its own default', async ({ assert }): Promise<void> => {
    const { default: env } = await import('#start/env');

    assert.equal(env.get('MAX_SESSIONS_PER_NETWORK'), DEFAULT_MAX_SESSIONS_PER_NETWORK);
    assert.equal(env.get('MAX_WAITING_LISTENERS_PER_SESSION'), DEFAULT_MAX_WAITING_LISTENERS_PER_SESSION);
  });
});
