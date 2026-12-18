import { RUNTIME_CACHE_PREFIX } from "@/lib/pwa/sw-policy";

/**
 * Mobile Step M6: deletes the service worker's runtime caches (build files
 * and icons; nothing personal is ever cached, but sign-out leaves the device
 * as clean as possible). Called by `clearAllClientCaches()` on sign-out and
 * when another account signs in. The precache (offline page, CSS) stays, so
 * the offline page keeps working.
 */
export async function clearServiceWorkerCaches(): Promise<number> {
  if (typeof window === "undefined" || !("caches" in window)) return 0;
  try {
    const names = await window.caches.keys();
    const ours = names.filter((name) => name.startsWith(RUNTIME_CACHE_PREFIX));
    await Promise.all(ours.map((name) => window.caches.delete(name)));
    return ours.length;
  } catch {
    return 0;
  }
}
