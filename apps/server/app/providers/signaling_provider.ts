import { performance } from 'node:perf_hooks';

import { type ApplicationService } from '@adonisjs/core/types';

import env from '#start/env';
import { SignalingHub } from '#sessions/signaling_hub';

/** Grace after a sender disconnects before its session expires. */
const GRACE_MS = 30_000;

/** How long a viewer's offer waits for the sender's answer before it times out. */
const OFFER_TIMEOUT_MS = 15_000;

/** Keep-alive interval on the sender's SSE stream. */
const PING_MS = 15_000;

/** How often expired sessions are swept and their offers failed. */
const SWEEP_MS = 5_000;

/**
 * After {@link SignalingHub.close} ends the SSE streams, force any socket still open this long later to
 * close, so a stalled client or a half-sent request can never block shutdown forever.
 */
const SHUTDOWN_BACKSTOP_MS = 5_000;

/** How often, during shutdown, to close connections that have newly gone idle so the server can finish closing. */
const SHUTDOWN_SWEEP_MS = 50;

/**
 * Registers the application's single {@link SignalingHub} as a container singleton keyed by the class,
 * wired to production clocks and timers, and arranges for it to close cleanly on shutdown.
 */
export default class SignalingProvider {
  private hub: SignalingHub | null = null;

  public constructor(protected app: ApplicationService) {}

  public register(): void {
    this.app.container.singleton(SignalingHub, (): SignalingHub => {
      this.hub = new SignalingHub({
        // A monotonic wall clock in milliseconds: timeOrigin is fixed and now() never goes backwards.
        now: (): number => performance.timeOrigin + performance.now(),
        setTimer: (callback: () => void, ms: number): (() => void) => {
          const timer = setTimeout(callback, ms);
          // An unref'd timer never keeps the process alive on its own.
          timer.unref();
          return (): void => {
            clearTimeout(timer);
          };
        },
        graceMs: GRACE_MS,
        offerTimeoutMs: OFFER_TIMEOUT_MS,
        pingMs: PING_MS,
        sweepMs: SWEEP_MS,
        // start/env.ts has already validated these (a bad value stopped the server at startup), so here
        // they are finished positive integers; this provider is the only place the env is read.
        maxSessionsPerNetwork: env.get('MAX_SESSIONS_PER_NETWORK'),
        maxWaitingListenersPerSession: env.get('MAX_WAITING_LISTENERS_PER_SESSION'),
      });
      return this.hub;
    });
  }

  public ready(): void {
    // Register the shutdown hook here in ready(), not in register() or boot(): the HTTP server registers
    // its own nodeHttpServer.close() terminating hook from the app.start() callback, which runs before
    // provider ready(). Terminating hooks run in reverse registration order, so registering ours later
    // makes hub.close() run BEFORE the server closes — ending the open SSE streams so the server's close
    // can finish instead of hanging on a response that never ends.
    this.app.terminating(async (): Promise<void> => {
      // Only a hub that was actually built needs closing. In tests the real hub is swapped out and never
      // constructed, so this stays null and nothing is resolved merely to tear it down.
      this.hub?.close();

      // Backstop: hub.close() ends the SSE streams, but a stalled client or a request whose body never
      // finishes can still hold a socket open and keep the HTTP server's own close() from completing.
      // Force every remaining connection shut a short while later. The timer is unref'd, so it never
      // keeps the process alive on its own; if shutdown finishes first, the process exits and it never
      // fires. This hook completes before the server's close hook (reverse order), so the backstop is
      // already armed when the server begins waiting on its connections.
      const httpServer = await this.app.container.make('server');
      const nodeServer = httpServer.getNodeServer();
      if (nodeServer !== undefined) {
        // server.close() only closes the connections idle at the instant it is called. A kept-alive socket
        // that finishes its in-flight request and goes idle *after* that is not swept, so it would otherwise
        // linger until the backstop below. Re-sweep on a short interval so each connection is closed as soon
        // as it goes idle and the server's close() can finish promptly. Unref'd so it never keeps the process
        // alive; cleared on the server's 'close', the moment there is nothing left to sweep.
        const sweep = setInterval((): void => {
          nodeServer.closeIdleConnections();
        }, SHUTDOWN_SWEEP_MS);
        sweep.unref();
        nodeServer.once('close', (): void => {
          clearInterval(sweep);
        });

        const backstop = setTimeout((): void => {
          nodeServer.closeAllConnections();
        }, SHUTDOWN_BACKSTOP_MS);
        backstop.unref();
      }
    });
  }
}
