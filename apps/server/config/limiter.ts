import { defineConfig, stores } from '@adonisjs/limiter';
import { type InferLimiters } from '@adonisjs/limiter/types';

/**
 * Rate limiting uses a single in-memory store. Every limit it backs — session creation and the
 * receiver's failed code lookups — is per-process state that needs no Redis or database, so `memory`
 * is the one store and the default. No env var selects it.
 */
const limiterConfig = defineConfig({
  default: 'memory',
  stores: {
    memory: stores.memory({}),
  },
});

export default limiterConfig;

declare module '@adonisjs/limiter/types' {
  // eslint-disable-next-line @typescript-eslint/consistent-type-definitions, @typescript-eslint/no-empty-object-type
  export interface LimitersList extends InferLimiters<typeof limiterConfig> {}
}
