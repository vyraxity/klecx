"use client";

import * as React from "react";

/**
 * Mobile Step M3: is Klecx running as an installed app (home screen, dock,
 * desktop window) or in a browser tab?
 *
 * The server can't tell (an installed app sends the same requests and, on
 * Android, shares Chrome's cookies), so this is read in the browser only.
 * `display-mode: standalone` covers Android, desktop Chrome/Edge and iOS
 * 13+; `navigator.standalone` is iOS Safari's older flag. `fullscreen` and
 * `minimal-ui` count as installed too (the manifest asks for standalone, but
 * a browser may fall back to them).
 */
export type DisplayMode = "standalone" | "browser";

const INSTALLED_QUERIES = [
  "(display-mode: standalone)",
  "(display-mode: fullscreen)",
  "(display-mode: minimal-ui)",
] as const;

export function readDisplayMode(): DisplayMode {
  if (typeof window === "undefined") return "browser";
  try {
    const nav = window.navigator as Navigator & { standalone?: boolean };
    if (nav.standalone === true) return "standalone";
    if (typeof window.matchMedia !== "function") return "browser";
    return INSTALLED_QUERIES.some((q) => window.matchMedia(q).matches)
      ? "standalone"
      : "browser";
  } catch {
    return "browser";
  }
}

export function isInstalledApp(): boolean {
  return readDisplayMode() === "standalone";
}

function subscribe(onChange: () => void): () => void {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return () => {};
  }
  const lists = INSTALLED_QUERIES.map((q) => window.matchMedia(q));
  for (const list of lists) list.addEventListener?.("change", onChange);
  return () => {
    for (const list of lists) list.removeEventListener?.("change", onChange);
  };
}

/**
 * `"standalone"` in the installed app, `"browser"` in a tab. Always
 * `"browser"` on the server and during hydration, so the first render matches
 * the server's HTML; the real value follows right after.
 */
export function useDisplayMode(): DisplayMode {
  return React.useSyncExternalStore(subscribe, readDisplayMode, () => "browser");
}
