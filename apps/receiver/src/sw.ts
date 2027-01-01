/// <reference lib="WebWorker" />
import { type PrecacheEntry, createHandlerBoundToURL, precacheAndRoute } from 'workbox-precaching';
import { NavigationRoute, registerRoute } from 'workbox-routing';

declare const self: ServiceWorkerGlobalScope & { readonly __WB_MANIFEST: Array<PrecacheEntry | string> };

// Precache the built app shell (the manifest is injected here at build time).
precacheAndRoute(self.__WB_MANIFEST);

// Single-page app: serve index.html for navigations, but never shadow the server's own paths — the API,
// the hashed assets, or the sender-web app under /send. Workbox matches the denylist against pathname +
// search, so this one pattern also covers a query string (e.g. /send?x=1, /api) while leaving /sendx,
// /apix and /r/send to the receiver.
registerRoute(
  new NavigationRoute(createHandlerBoundToURL('index.html'), { denylist: [/^\/(?:api|assets|send)(?:[/?]|$)/] }),
);

self.addEventListener('install', (): void => {
  void self.skipWaiting();
});
self.addEventListener('activate', (): void => {
  void self.clients.claim();
});
