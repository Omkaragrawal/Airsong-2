import { defineConfig, mergeConfig } from 'vitest/config';

import shared from '../../vitest.shared.js';

/** sender-core test project: pure SDP/session logic over injected WebRTC shims, so a Node environment is enough. */
export default mergeConfig(
  shared,
  defineConfig({
    test: {
      name: 'sender-core',
      environment: 'node',
      include: ['tests/**/*.test.ts'],
    },
  }),
);
