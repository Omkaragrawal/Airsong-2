import { Env } from '@adonisjs/core/env';

import { compileTrustProxy } from './trust_proxy.js';

export default await Env.create(new URL('../', import.meta.url), {
  NODE_ENV: Env.schema.enum(['development', 'production', 'test'] as const),
  PORT: Env.schema.number(),
  HOST: Env.schema.string({ format: 'host' }),
  LOG_LEVEL: Env.schema.string(),

  APP_KEY: Env.schema.secret(),
  APP_URL: Env.schema.string({ format: 'url', tld: false }),

  /**
   * Who to trust for `X-Forwarded-*` headers, so the real client IP is seen behind Caddy.
   * Accepts `true`, `false`, or a proxy-addr value: `loopback`, `linklocal`, `uniquelocal`,
   * a single IP, a CIDR, or a comma-separated list of those. Defaults to `false` (trust nobody).
   */
  TRUST_PROXY: (_name, value): string => {
    const raw = (value ?? 'false').trim();
    // Validate by compiling; throws a descriptive error for an invalid value or an empty list.
    compileTrustProxy(raw);
    return raw;
  },

  /**
   * Origins allowed to call the sender endpoints cross-origin, comma-separated and trimmed.
   * Covers the Electron `app://airsong` origin and dev origins. Defaults to none.
   */
  ALLOWED_ORIGINS: (_name, value): string => (value ?? '').trim(),

  /**
   * STUN/TURN settings for `GET /api/ice-servers`, declared only as optional strings here: these settings
   * constrain one another (credentials require TURN URLs; a shared secret rules out fixed credentials), so
   * `config/ice.ts` validates them together through `parseIceConfig` at boot. An unset variable (Docker
   * passes it as an empty string) becomes `undefined`.
   */
  STUN_URLS: Env.schema.string.optional(),
  TURN_URLS: Env.schema.string.optional(),
  TURN_USERNAME: Env.schema.string.optional(),
  TURN_CREDENTIAL: Env.schema.string.optional(),
  TURN_SECRET: Env.schema.string.optional(),
  TURN_TTL: Env.schema.string.optional(),
});
