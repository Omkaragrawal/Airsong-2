import env from '#start/env';
import { type HttpContext } from '@adonisjs/core/http';
import { defineConfig } from '@adonisjs/cors';

/**
 * The origins the sender endpoints accept cross-origin, from ALLOWED_ORIGINS.
 * Empty means no cross-origin browser access is allowed.
 */
const allowedOrigins = env
  .get('ALLOWED_ORIGINS')
  .split(',')
  .map((origin) => origin.trim())
  .filter((origin) => origin.length > 0);

/**
 * True for the endpoints a browser may reach cross-origin: the whole sessions tree — sender and receiver
 * alike — and ice-servers.
 */
function isSignalingPath(ctx: HttpContext): boolean {
  const path = ctx.request.url();
  return path === '/api/sessions' || path.startsWith('/api/sessions/') || path === '/api/ice-servers';
}

/**
 * CORS runs as server middleware (before the body parser), scoped to the sessions tree and ice-servers,
 * so it answers preflights and still sets Access-Control-Allow-Origin on errors raised before the route —
 * malformed JSON, a 413, a 429. The receiver endpoints sit under the same tree and are matched too; they
 * are reached same-origin in practice, so those headers simply go unused on them rather than being
 * withheld. Retry-After is exposed so a browser can read it on a 429 cross-origin.
 */
const corsConfig = defineConfig({
  enabled: isSignalingPath,
  origin: allowedOrigins,
  methods: ['GET', 'POST', 'PATCH', 'DELETE'],
  headers: true,
  exposeHeaders: ['Location', 'Retry-After'],
  credentials: false,
  maxAge: 90,
});

export default corsConfig;
