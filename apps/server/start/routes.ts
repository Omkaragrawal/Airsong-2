import router from '@adonisjs/core/services/router';
import { SessionModeEnum, type InfoResponseType } from '@airsong/protocol';

import { middleware } from '#start/kernel';
import { servePublic } from '#static/serve_public';

/** Lazily loaded so the controller (and its deps) aren't imported until a sender route is hit. */
const SessionsController = (): Promise<typeof import('#controllers/sessions_controller')> =>
  import('#controllers/sessions_controller');

/** Lazily loaded, like the sender controller, so nothing is imported until a receiver route is hit. */
const DiscoveryController = (): Promise<typeof import('#controllers/discovery_controller')> =>
  import('#controllers/discovery_controller');
const WhepController = (): Promise<typeof import('#controllers/whep_controller')> =>
  import('#controllers/whep_controller');
const IceServersController = (): Promise<typeof import('#controllers/ice_servers_controller')> =>
  import('#controllers/ice_servers_controller');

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

/**
 * Receiver signaling endpoints, keyed by the session code and open to any origin without a token.
 * `nearby` is registered before `:code` so the literal path is never matched as a code. All are
 * registered before the catch-all so the SPA fallback never shadows them.
 */
router.get('/api/sessions/nearby', [DiscoveryController, 'nearby']);
router.get('/api/sessions/:code', [DiscoveryController, 'summary']);
router.post('/api/sessions/:code/whep', [WhepController, 'offer']);
router.delete('/api/sessions/:code/whep/:viewerId', [WhepController, 'leave']);

/** STUN/TURN servers for the browser's RTCPeerConnection. No token; registered before the catch-all. */
router.get('/api/ice-servers', [IceServersController, 'index']);

/** Everything else is the built front-end from public/, with a single-page fallback. */
router.get('*', servePublic);
