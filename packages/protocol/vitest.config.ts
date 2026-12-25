import { defineConfig, mergeConfig } from 'vitest/config';

import shared from '../../vitest.shared.js';

/** Protocol test project: pure schema/type tests, so a Node environment is enough. */
export default mergeConfig(
  shared,
  defineConfig({
    test: {
      name: 'protocol',
      environment: 'node',
      include: ['tests/**/*.test.ts'],
    },
  }),
);
