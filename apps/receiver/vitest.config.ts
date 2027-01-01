import { defineConfig, mergeConfig } from 'vitest/config';

import shared from '../../vitest.shared.js';

/**
 * receiver test project. The player, WHEP client and DOM helpers drive real DOM APIs
 * (document, navigator, HTMLAudioElement, and RTCPeerConnection shims the tests supply), so
 * they run under jsdom — mirroring the sender-web project.
 */
export default mergeConfig(
  shared,
  defineConfig({
    test: {
      name: 'receiver',
      environment: 'jsdom',
      include: ['tests/**/*.test.ts'],
    },
  }),
);
