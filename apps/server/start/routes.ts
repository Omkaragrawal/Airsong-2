import router from '@adonisjs/core/services/router';
import { SessionModeEnum, type InfoResponseType } from '@airsong/protocol';

import { middleware } from '#start/kernel';
import { servePublic } from '#static/serve_public';

/** Lazily loaded so the controller (and its deps) aren't imported until a sender route is hit. */
const SessionsController = (): Promise<typeof import('#controllers/sessions_controller')> =>
  import('#controllers/sessions_controller');

/** This server's version, reported by `GET /api/info`. */
const SERVER_VERSION = '0.0.0';

/** Liveness check for load balancers and uptime monitors. */
router.get('/api/health', (ctx): void => {
  ctx.response.send({ status: 'ok' });
});

/** Tells a client this is a web-mode server and which build it's talking to. */
router.get('/api/info', (ctx): void => {
  const info: InfoResponseType = { mode: SessionModeEnum.WEB, version: SERVER_VERSION };
  ctx.response.send(info);
});

/**
 * Sender signaling endpoints. Every one but creation is guarded by the sender token; creation is rate
 * limited inside the controller. These are registered before the catch-all so the SPA fallback never
 * shadows them.
 */
router.post('/api/sessions', [SessionsController, 'store']);
router.patch('/api/sessions/:id', [SessionsController, 'update']).use(middleware.senderAuth());
router.delete('/api/sessions/:id', [SessionsController, 'destroy']).use(middleware.senderAuth());
// Registered for GET only: router.get() would also add HEAD, and a HEAD would attach a sender to a
// response that can carry no body.
router.route('/api/sessions/:id/events', ['GET'], [SessionsController, 'events']).use(middleware.senderAuth());
router.post('/api/sessions/:id/answers/:viewerId', [SessionsController, 'answer']).use(middleware.senderAuth());

/** Everything else is the built front-end from public/, with a single-page fallback. */
router.get('*', servePublic);
