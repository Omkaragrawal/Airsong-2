import 'reflect-metadata';
import { createServer, type IncomingMessage, type Server as NodeHttpServer, type ServerResponse } from 'node:http';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HttpContextFactory, RequestFactory, ResponseFactory } from '@adonisjs/core/factories/http';
import { type HttpContext } from '@adonisjs/core/http';
import { test } from '@japa/runner';

import { servePublic } from '#static/serve_public';

const RECEIVER_INDEX = '<!doctype html><html><head><title>Airsong</title></head><body>receiver</body></html>';
const SENDER_INDEX = '<!doctype html><html><head><title>Airsong Sender</title></head><body>sender</body></html>';
const SW_SOURCE = 'self.addEventListener("install", () => {});\n';
const ASSET_SOURCE = 'export const app = 1;\n';

type ProbeResultType = {
  status: number;
  contentType: string;
  cacheControl: string | null;
  body: string;
};

/** Reads a numeric HTTP status off a thrown AdonisJS exception, or undefined when there is none. */
function statusOf(error: unknown): number | undefined {
  if (typeof error === 'object' && error !== null && 'status' in error && typeof error.status === 'number') {
    return error.status;
  }
  return undefined;
}

/** Builds an HttpContext around a live node request/response pair, wired to the real socket. */
function makeContext(req: IncomingMessage, res: ServerResponse): HttpContext {
  const request = new RequestFactory().merge({ req, res }).create();
  const response = new ResponseFactory().merge({ req, res, request }).create();
  return new HttpContextFactory().merge({ request, response }).create();
}

test.group('servePublic over HTTP', (group): void => {
  let tempBase = '';
  let publicRoot = '';
  let server: NodeHttpServer | null = null;
  let baseUrl = '';

  group.setup(async (): Promise<void> => {
    tempBase = await mkdtemp(join(tmpdir(), 'airsong-serve-public-'));
    publicRoot = join(tempBase, 'public');
    await mkdir(join(publicRoot, 'assets'), { recursive: true });
    await mkdir(join(publicRoot, 'send'), { recursive: true });
    await writeFile(join(publicRoot, 'index.html'), RECEIVER_INDEX, 'utf8');
    await writeFile(join(publicRoot, 'sw.js'), SW_SOURCE, 'utf8');
    await writeFile(join(publicRoot, 'assets', 'app.js'), ASSET_SOURCE, 'utf8');
    await writeFile(join(publicRoot, 'send', 'index.html'), SENDER_INDEX, 'utf8');

    // A real node server: each request builds a context on the live socket, servePublic writes (or
    // throws, which a live AdonisJS turns into a 404), and finish() flushes the response.
    const httpServer = createServer((req: IncomingMessage, res: ServerResponse): void => {
      const ctx = makeContext(req, res);
      try {
        servePublic(ctx, publicRoot);
      } catch (error: unknown) {
        ctx.response.status(statusOf(error) ?? 500);
      }
      ctx.response.finish();
    });
    await new Promise<void>((resolve): void => {
      httpServer.listen(0, '127.0.0.1', (): void => {
        resolve();
      });
    });
    server = httpServer;

    const address = httpServer.address();
    if (address === null || typeof address === 'string') {
      throw new Error('Expected a TCP address for the serve-public test server');
    }
    baseUrl = `http://127.0.0.1:${address.port}`;
  });

  group.teardown(async (): Promise<void> => {
    const activeServer = server;
    if (activeServer !== null) {
      activeServer.closeAllConnections();
      await new Promise<void>((resolve, reject): void => {
        activeServer.close((error): void => {
          if (error !== undefined) {
            reject(error);
            return;
          }
          resolve();
        });
      });
    }
    if (tempBase.length > 0) {
      await rm(tempBase, { recursive: true, force: true });
    }
  });

  async function probe(method: string, path: string): Promise<ProbeResultType> {
    const response = await fetch(`${baseUrl}${path}`, { method });
    return {
      status: response.status,
      contentType: response.headers.get('content-type') ?? '',
      cacheControl: response.headers.get('cache-control'),
      body: await response.text(),
    };
  }

  test('serves the sender page for a /send route as no-cache HTML', async ({ assert }): Promise<void> => {
    const result = await probe('GET', '/send/room');
    assert.equal(result.status, 200);
    assert.include(result.contentType, 'text/html');
    assert.equal(result.cacheControl, 'no-cache');
    assert.equal(result.body, SENDER_INDEX);
  });

  test('serves sw.js with its own content and no-cache', async ({ assert }): Promise<void> => {
    const result = await probe('GET', '/sw.js');
    assert.equal(result.status, 200);
    assert.equal(result.cacheControl, 'no-cache');
    assert.equal(result.body, SW_SOURCE);
  });

  test('serves a hashed asset with a JavaScript type and without no-cache', async ({ assert }): Promise<void> => {
    const result = await probe('GET', '/assets/app.js');
    assert.equal(result.status, 200);
    assert.include(result.contentType, 'javascript');
    assert.notEqual(result.cacheControl, 'no-cache');
    assert.equal(result.body, ASSET_SOURCE);
  });

  test('sends an empty body for a HEAD request', async ({ assert }): Promise<void> => {
    const result = await probe('HEAD', '/');
    assert.equal(result.status, 200);
    assert.equal(result.body, '');
  });

  test('throws a 404 error for a missing asset instead of writing a body', ({ assert }): void => {
    const request = new RequestFactory().merge({ url: '/assets/missing.js', method: 'GET' }).create();
    const ctx = new HttpContextFactory().merge({ request }).create();

    let thrown: unknown;
    try {
      servePublic(ctx, publicRoot);
    } catch (error: unknown) {
      thrown = error;
    }

    assert.instanceOf(thrown, Error);
    assert.equal(statusOf(thrown), 404);
  });
});
