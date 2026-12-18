/**
 * Mobile Step M6: when Klecx offers to be installed (MOBILE_UPGRADE.md §3.1).
 *
 * - **Android / desktop Chrome and Edge** fire `beforeinstallprompt`; we keep
 *   it (`lib/pwa/install-event.ts`) and offer "Install Klecx" ourselves.
 * - **iPhone / iPad** have no prompt: a one-time hint (Share → Add to Home Screen).
 *
 * Never on the first visit, only right after an answer finishes (a moment the
 * person has seen Klecx work), never in the installed app, and never again
 * once dismissed or installed. Visits are browser sessions (sessionStorage).
 * Everything lives in this browser's storage; nothing is sent anywhere.
 */

export const INSTALL_STORAGE_KEYS = {
  visits: "klecx-install-visits",
  sessionCounted: "klecx-install-session-counted",
  done: "klecx-install-done",
} as const;

export type InstallPlatform = "prompt" | "ios" | "none";

export interface InstallOfferState {
  platform: InstallPlatform;
  installed: boolean;
  visits: number;
  done: boolean;
}

/** The first visit never gets the offer. */
export const MIN_VISITS_BEFORE_OFFER = 2;

export function shouldOfferInstall(state: InstallOfferState): boolean {
  if (state.platform === "none" || state.installed || state.done) return false;
  return state.visits >= MIN_VISITS_BEFORE_OFFER;
}

/**
 * iPhone and iPad (iPadOS reports itself as a Mac with touch). Any iOS
 * browser can add to the home screen from the Share menu since iOS 16.4.
 */
export function isIosDevice(userAgent: string, maxTouchPoints: number): boolean {
  if (/iPhone|iPad|iPod/i.test(userAgent)) return true;
  return /Macintosh/i.test(userAgent) && maxTouchPoints > 1;
}

export function detectInstallPlatform(input: {
  userAgent: string;
  maxTouchPoints: number;
  hasDeferredPrompt: boolean;
}): InstallPlatform {
  if (input.hasDeferredPrompt) return "prompt";
  if (isIosDevice(input.userAgent, input.maxTouchPoints)) return "ios";
  return "none";
}

type StorageLike = Pick<Storage, "getItem" | "setItem">;

/** Counts this browser session once; returns the number of visits so far. */
export function countVisit(local: StorageLike, session: StorageLike): number {
  const previous = Number.parseInt(local.getItem(INSTALL_STORAGE_KEYS.visits) ?? "0", 10);
  const visits = Number.isFinite(previous) && previous > 0 ? previous : 0;
  if (session.getItem(INSTALL_STORAGE_KEYS.sessionCounted) === "1") return visits;
  session.setItem(INSTALL_STORAGE_KEYS.sessionCounted, "1");
  local.setItem(INSTALL_STORAGE_KEYS.visits, String(visits + 1));
  return visits + 1;
}

/** Dismissed, installed or (iOS) hint already shown: never offer again. */
export function markInstallOfferDone(local: StorageLike): void {
  local.setItem(INSTALL_STORAGE_KEYS.done, "1");
}

export function isInstallOfferDone(local: StorageLike): boolean {
  return local.getItem(INSTALL_STORAGE_KEYS.done) === "1";
}
