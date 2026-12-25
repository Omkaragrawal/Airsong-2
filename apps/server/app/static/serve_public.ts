import { errors } from '@adonisjs/core';
import { type HttpContext } from '@adonisjs/core/http';

import { resolvePublicFile } from '#static/public_files';

/**
 * Serves the built front-end from `publicRoot` (passed by the route). {@link resolvePublicFile} maps the
 * request to a real file or the matching single-page app's index.html; a missing hashed asset (or a
 * missing index.html) throws E_ROUTE_NOT_FOUND, which the exception handler renders as the JSON 404 and
 * logs without the URL — never an app page. index.html, send/index.html and sw.js are sent with
 * `no-cache`, so a new build is picked up at once. Before a build public/ is absent, so every path 404s.
 */
export function servePublic(ctx: HttpContext, publicRoot: string): void {
  const resolved = resolvePublicFile(publicRoot, ctx.request.url());
  if (resolved === null) {
    throw new errors.E_ROUTE_NOT_FOUND([ctx.request.method(), ctx.request.url()]);
  }

  if (resolved.noCache) {
    ctx.response.header('cache-control', 'no-cache');
  }
  ctx.response.download(resolved.path);
}
