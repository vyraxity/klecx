/**
 * Mobile Step M6: what the service worker (`app/sw.ts`) may keep on the
 * device, and what it never touches. Plain functions with no service-worker
 * globals, so Jest can check them and the window code can share the names.
 *
 * Privacy rule (MOBILE_UPGRADE.md §3.1): **nothing signed-in is cached.** Only
 * the build's own files (hashed and identical for everyone) and the app
 * icons. Pages, RSC payloads, `/api/*`, share pages, files, exports and
 * anything on another origin go straight to the network, as if there were no
 * service worker; a page that can't load offline gets the precached
 * `/offline` page instead.
 */

/** Where the worker is served (`app/serwist/[path]/route.ts`) and its scope. */
export const SW_URL = "/serwist/sw.js";
export const SW_SCOPE = "/";

/** Precached at install, served for any page that fails to load. */
export const OFFLINE_URL = "/offline";

/**
 * Runtime caches. All start with `klecx-`, so sign-out can find and delete
 * them (`clearServiceWorkerCaches()`); the precache (Serwist's own name,
 * the offline page and the CSS) stays, it holds nothing personal.
 * Listed in the Cookie Policy (`lib/legal/cookies.ts`).
 */
export const RUNTIME_CACHE_PREFIX = "klecx-";
export const STATIC_CACHE = "klecx-static";
export const ICON_CACHE = "klecx-icons";

/** Upper bounds, so the caches never grow without limit on a phone. */
export const STATIC_CACHE_MAX_ENTRIES = 300;
export const STATIC_CACHE_MAX_AGE_SECONDS = 30 * 24 * 60 * 60;
export const ICON_CACHE_MAX_ENTRIES = 20;

/** Path prefixes the worker never answers from a cache, whatever the request. */
export const NEVER_CACHED_PREFIXES = [
  "/api/",
  "/s/",
  "/_next/image",
  "/_next/data/",
  "/serwist/",
  "/sentry-tunnel",
] as const;

/** The generated app icons and the manifest (`app/icon.tsx`, `app/apple-icon.tsx`, `app/manifest.ts`). */
const ICON_PATHS = new Set(["/apple-icon", "/favicon.ico", "/manifest.webmanifest"]);

export function isNeverCached(pathname: string): boolean {
  return NEVER_CACHED_PREFIXES.some((prefix) => pathname.startsWith(prefix));
}

/** Hashed build files: scripts, styles, fonts (next/font serves them from here). */
export function isStaticAsset(url: URL, sameOrigin: boolean): boolean {
  return sameOrigin && url.pathname.startsWith("/_next/static/") && !isNeverCached(url.pathname);
}

export function isAppIcon(url: URL, sameOrigin: boolean): boolean {
  if (!sameOrigin || isNeverCached(url.pathname)) return false;
  return ICON_PATHS.has(url.pathname) || url.pathname === "/icon" || url.pathname.startsWith("/icon/");
}

/**
 * Page loads the worker passes through to the network (never cached), so that
 * a failed one can fall back to the offline page. Not `/api/*`: downloads are
 * navigations too and stay entirely the browser's.
 */
export function isPageNavigation(request: Pick<Request, "mode" | "method">, url: URL, sameOrigin: boolean): boolean {
  return (
    sameOrigin &&
    request.mode === "navigate" &&
    request.method === "GET" &&
    !url.pathname.startsWith("/api/")
  );
}

/**
 * The offline page's revision in the precache: a new deploy fetches it again
 * (its HTML points at that build's CSS). Vercel's commit, else the build time.
 */
export function offlinePageRevision(env: Record<string, string | undefined>, now: () => number = Date.now): string {
  return env.VERCEL_GIT_COMMIT_SHA || env.VERCEL_DEPLOYMENT_ID || `build-${now()}`;
}

/** Only CSS is precached with the offline page (fonts and scripts are cached once used). */
export const PRECACHE_GLOB_PATTERNS = [".next/static/**/*.css"] as const;
