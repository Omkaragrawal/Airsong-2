import { defineConfig, mergeConfig } from 'vitest/config';

import shared from '../../vitest.shared.js';

/**
 * sender-web test project. The UI, capture and sharing tests drive real DOM APIs
 * (DOMParser, document, navigator, Element), so they run under jsdom.
 *
 * `__AIRSONG_TEST_TONE__` is intentionally NOT defined here: the browser build injects it
 * via Vite `define`, while the tests that exercise the test-tone path set it themselves with
 * `vi.stubGlobal('__AIRSONG_TEST_TONE__', true)`.
 */
export default mergeConfig(
  shared,
  defineConfig({
    test: {
      name: 'sender-web',
      environment: 'jsdom',
      include: ['tests/**/*.test.ts'],
    },
  }),
);
