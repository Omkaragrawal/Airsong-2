import 'reflect-metadata';
import { createServer, type IncomingMessage, type Server as NodeHttpServer, type ServerResponse } from 'node:http';
import { type Socket } from 'node:net';
import { fileURLToPath } from 'node:url';
import { Ignitor } from '@adonisjs/core/ignitor';
import { type ApplicationService } from '@adonisjs/core/types';

import { type SignalingHub } from '#sessions/signaling_hub';

export type HubFactoryType = () => SignalingHub | Promise<SignalingHub>;

export type TestAppType = {
  readonly baseUrl: string;
  swapHub: (hubOrFactory: SignalingHub | HubFactoryType) => void;
  restoreHub: () => void;
  waitForSocketClose: (remotePort: number) => Promise<void>;
  shutdown: () => Promise<void>;
};

const TEST_APP_KEY = 'test-only-app-key-do-not-use-in-production-0000';
const SOCKET_CLOSE_TIMEOUT_MS = 5_000;
const TESTS_DIR = fileURLToPath(new URL('../', import.meta.url));

let bootedTestAppPromise: Promise<TestAppType> | null = null;

function applyTestEnv(): void {
  process.env.NODE_ENV = 'test';
  process.env.PORT = '0';
  process.env.HOST = '127.0.0.1';
  process.env.LOG_LEVEL = 'silent';
  process.env.APP_KEY = TEST_APP_KEY;
  process.env.APP_URL = 'http://127.0.0.1';
  process.env.TRUST_PROXY = 'loopback';
  process.env.ALLOWED_ORIGINS = 'https://sender.test';
  // Remove ICE and limit settings so a developer's shell environment cannot alter the default endpoint tests.
  delete process.env.STUN_URLS;
  delete process.env.TURN_URLS;
  delete process.env.TURN_USERNAME;
  delete process.env.TURN_CREDENTIAL;
  delete process.env.TURN_SECRET;
  delete process.env.TURN_TTL;
  delete process.env.MAX_SESSIONS_PER_NETWORK;
  delete process.env.MAX_WAITING_LISTENERS_PER_SESSION;
  // Point dot-env at the .env-free tests folder, so a developer's apps/server/.env can't refill the deleted vars.
  process.env.ENV_PATH = TESTS_DIR;
}

function listenOnLoopback(nodeServer: NodeHttpServer): Promise<void> {
  return new Promise<void>((resolve, reject): void => {
    const onError = (error: Error): void => {
      nodeServer.off('listening', onListening);
      reject(error);
    };
    const onListening = (): void => {
      nodeServer.off('error', onError);
      resolve();
    };
    nodeServer.once('error', onError);
    nodeServer.once('listening', onListening);
    nodeServer.listen(0, '127.0.0.1');
  });
}

function closeNodeServer(nodeServer: NodeHttpServer, sockets: ReadonlySet<Socket>): Promise<void> {
  return new Promise<void>((resolve, reject): void => {
    if (!nodeServer.listening) {
      for (const socket of sockets) {
        socket.destroy();
      }
      resolve();
      return;
    }
    nodeServer.close((error): void => {
      if (error !== undefined) {
        reject(error);
        return;
      }
      resolve();
    });
    for (const socket of sockets) {
      socket.destroy();
    }
    nodeServer.closeAllConnections();
  });
}

async function bootTestApp(): Promise<TestAppType> {
  applyTestEnv();

  const appRoot = new URL('../../', import.meta.url);
  const importer = (filePath: string): Promise<unknown> => {
    if (filePath.startsWith('./') || filePath.startsWith('../')) {
      return import(new URL(filePath, appRoot).href);
    }
    return import(filePath);
  };

  const { SignalingHub: SignalingHubClass } = await import('#sessions/signaling_hub');

  const ignitor = new Ignitor(appRoot, { importer }).tap((bootingApp): void => {
    bootingApp.booting(async (): Promise<void> => {
      await import('#start/env');
    });
  });

  const app: ApplicationService = ignitor.createApp('test');
  const sockets = new Set<Socket>();
  let nodeServer: NodeHttpServer | null = null;

  try {
    await app.init();
    await app.boot();
    await app.start((): void => undefined);

    const adonisServer = await app.container.make('server');
    await adonisServer.boot();

    const httpServer = createServer((req: IncomingMessage, res: ServerResponse): void => {
      void adonisServer.handle(req, res);
    });
    nodeServer = httpServer;
    httpServer.on('connection', (socket: Socket): void => {
      sockets.add(socket);
      socket.once('close', (): void => {
        sockets.delete(socket);
      });
    });
    adonisServer.setNodeServer(httpServer);

    await listenOnLoopback(httpServer);
  } catch (error: unknown) {
    if (nodeServer !== null) {
      await closeNodeServer(nodeServer, sockets);
    }
    await app.terminate();
    throw new Error('Failed to boot AdonisJS test app', { cause: error });
  }

  const address = nodeServer.address();
  if (address === null || typeof address === 'string') {
    await closeNodeServer(nodeServer, sockets);
    await app.terminate();
    throw new Error('Expected TCP address from HTTP test server');
  }
  const baseUrl = `http://127.0.0.1:${address.port}`;

  let shutDown = false;
  return {
    baseUrl,
    swapHub: (hubOrFactory: SignalingHub | HubFactoryType): void => {
      const factory: HubFactoryType =
        typeof hubOrFactory === 'function' ? hubOrFactory : (): SignalingHub => hubOrFactory;
      app.container.swap(SignalingHubClass, factory);
    },
    restoreHub: (): void => {
      app.container.restore(SignalingHubClass);
    },
    waitForSocketClose: (remotePort: number): Promise<void> => {
      let target: Socket | undefined;
      for (const socket of sockets) {
        if (socket.remotePort === remotePort) {
          target = socket;
          break;
        }
      }
      if (target === undefined) {
        return Promise.resolve();
      }
      const trackedSocket = target;
      return new Promise<void>((resolve, reject): void => {
        const signal = AbortSignal.timeout(SOCKET_CLOSE_TIMEOUT_MS);
        const onClose = (): void => {
          signal.removeEventListener('abort', onAbort);
          resolve();
        };
        const onAbort = (): void => {
          trackedSocket.off('close', onClose);
          reject(
            new Error(`Server socket for client port ${remotePort} did not close within ${SOCKET_CLOSE_TIMEOUT_MS} ms`),
          );
        };
        signal.addEventListener('abort', onAbort, { once: true });
        trackedSocket.once('close', onClose);
      });
    },
    shutdown: async (): Promise<void> => {
      if (shutDown) {
        return;
      }
      shutDown = true;
      app.container.restoreAll();
      await closeNodeServer(nodeServer, sockets);
      await app.terminate();
    },
  };
}

/**
 * Boots and caches the single AdonisJS test application for this process.
 */
export function startTestApp(): Promise<TestAppType> {
  bootedTestAppPromise ??= bootTestApp();
  return bootedTestAppPromise;
}

/**
 * Shuts down the shared AdonisJS test application if it was started in this process.
 */
export async function stopTestApp(): Promise<void> {
  if (bootedTestAppPromise === null) {
    return;
  }
  const appPromise = bootedTestAppPromise;
  bootedTestAppPromise = null;
  let app: TestAppType;
  try {
    app = await appPromise;
  } catch {
    // Boot failed before returning a handle, so bootTestApp already cleaned up.
    return;
  }
  // Shut down outside the try, so a shutdown error surfaces instead of being swallowed.
  await app.shutdown();
}
