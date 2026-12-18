/// <reference lib="webworker" />
/**
 * Mobile Step M6: Klecx's service worker, bundled by Serwist
 * (`app/serwist/[path]/route.ts`) and served at `/serwist/sw.js`.
 *
 * What it does, and nothing more (rules in `lib/pwa/sw-policy.ts`):
 * - precaches the offline page and the build's CSS;
 * - keeps the build's hashed files (`/_next/static/*`) and the app icons once
 *   they've been used, so the installed app starts quickly;
 * - passes page loads to the network and shows the offline page when that
 *   fails. **No page, API answer, file or anything signed-in is cached.**
 * - a new version waits until the person presses "Reload"
 *   (`components/pwa/service-worker-registration.tsx` sends SKIP_WAITING).
 *
 * Later steps (push M15, share target M16, offline reading M17) add their own
 * module next to this file (`app/sw/<feature>.ts`) and import it here.
 */
import {
  CacheFirst,
  ExpirationPlugin,
  NetworkOnly,
  Serwist,
  StaleWhileRevalidate,
  type PrecacheEntry,
  type SerwistGlobalConfig,
} from "serwist";
import {
  ICON_CACHE,
  ICON_CACHE_MAX_ENTRIES,
  OFFLINE_URL,
  STATIC_CACHE,
  STATIC_CACHE_MAX_AGE_SECONDS,
  STATIC_CACHE_MAX_ENTRIES,
  isAppIcon,
  isPageNavigation,
  isStaticAsset,
} from "../lib/pwa/sw-policy";

declare global {
  interface WorkerGlobalScope extends SerwistGlobalConfig {
    __SW_MANIFEST: (PrecacheEntry | string)[] | undefined;
  }
}

declare const self: ServiceWorkerGlobalScope;

const serwist = new Serwist({
  precacheEntries: self.__SW_MANIFEST,
  precacheOptions: { cleanupOutdatedCaches: true },
  // The new version waits for "Reload" (SKIP_WAITING), so an open page never
  // runs against a worker from another build.
  skipWaiting: false,
  clientsClaim: true,
  navigationPreload: true,
  disableDevLogs: true,
  runtimeCaching: [
    {
      matcher: ({ request, url, sameOrigin }) => isPageNavigation(request, url, sameOrigin),
      handler: new NetworkOnly(),
    },
    {
      matcher: ({ url, sameOrigin }) => isStaticAsset(url, sameOrigin),
      method: "GET",
      handler: new CacheFirst({
        cacheName: STATIC_CACHE,
        plugins: [
          new ExpirationPlugin({
            maxEntries: STATIC_CACHE_MAX_ENTRIES,
            maxAgeSeconds: STATIC_CACHE_MAX_AGE_SECONDS,
            maxAgeFrom: "last-used",
            purgeOnQuotaError: true,
          }),
        ],
      }),
    },
    {
      matcher: ({ url, sameOrigin }) => isAppIcon(url, sameOrigin),
      method: "GET",
      handler: new StaleWhileRevalidate({
        cacheName: ICON_CACHE,
        plugins: [new ExpirationPlugin({ maxEntries: ICON_CACHE_MAX_ENTRIES, purgeOnQuotaError: true })],
      }),
    },
  ],
  fallbacks: {
    entries: [
      {
        url: OFFLINE_URL,
        matcher: ({ request }) => request.mode === "navigate",
      },
    ],
  },
});

serwist.addEventListeners();
