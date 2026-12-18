/**
 * Mobile Step M6: serves the service worker built from `app/sw.ts` at
 * `/serwist/sw.js` (Serwist's Turbopack integration: esbuild bundles it when
 * `next build` prerenders this route, so it is a static file in production).
 *
 * Precached: the offline page and the build's CSS (`PRECACHE_GLOB_PATTERNS`),
 * nothing else; see `lib/pwa/sw-policy.ts`.
 */
import { createSerwistRoute } from "@serwist/turbopack";
import { OFFLINE_URL, PRECACHE_GLOB_PATTERNS, offlinePageRevision } from "@/lib/pwa/sw-policy";

export const { dynamic, dynamicParams, revalidate, generateStaticParams, GET } = createSerwistRoute({
  swSrc: "app/sw.ts",
  useNativeEsbuild: true,
  globPatterns: [...PRECACHE_GLOB_PATTERNS],
  additionalPrecacheEntries: [{ url: OFFLINE_URL, revision: offlinePageRevision(process.env) }],
  // A classic script: module service workers aren't supported everywhere yet.
  esbuildOptions: { format: "iife", sourcemap: false },
});
