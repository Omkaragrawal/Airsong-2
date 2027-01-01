import router from '@adonisjs/core/services/router';
import server from '@adonisjs/core/services/server';

/**
 * The error handler converts an exception into an HTTP response.
 */
server.errorHandler((): Promise<typeof import('#exceptions/handler')> => import('#exceptions/handler'));

/**
 * Middleware that runs on every HTTP request, even without a matched route. CORS runs here, before the
 * body parser, so it answers preflights and still sets Access-Control-Allow-Origin on errors raised
 * before a route matches (malformed JSON, a 413, a 429). Its config scopes it to the sender endpoints.
 */
server.use([
  (): Promise<typeof import('#middleware/container_bindings_middleware')> =>
    import('#middleware/container_bindings_middleware'),
  (): Promise<typeof import('@adonisjs/cors/cors_middleware')> => import('@adonisjs/cors/cors_middleware'),
]);

/**
 * Middleware that runs on every request with a matched route.
 */
router.use([
  (): Promise<typeof import('@adonisjs/core/bodyparser_middleware')> => import('@adonisjs/core/bodyparser_middleware'),
]);

/**
 * Named middleware, assigned explicitly to routes. `senderAuth` guards every sender endpoint but
 * session creation: it checks the session exists (404) and then the bearer token (401).
 */
export const middleware = router.named({
  senderAuth: (): Promise<typeof import('#middleware/sender_auth_middleware')> =>
    import('#middleware/sender_auth_middleware'),
});
