import { useSyncExternalStore } from "react";

/**
 * The phone layout: below Tailwind's `md` breakpoint (48rem), where the side
 * drawer replaces the sidebar. Some actions behave differently there, e.g.
 * renaming opens a dialog instead of a narrow inline field (MOBILE_UPGRADE.md
 * M2). Checked when the action starts, so it needs no subscription and
 * renders the same on the server.
 */
export const PHONE_LAYOUT_QUERY = "(max-width: 47.99rem)";

export function isPhoneLayout(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return false;
  }
  return Boolean(window.matchMedia(PHONE_LAYOUT_QUERY)?.matches);
}

/**
 * For a dialog's `onOpenAutoFocus`: focus the field and select its text, so a
 * rename can be typed over at once.
 */
export function focusAndSelect(
  event: Event,
  input: HTMLInputElement | null,
): void {
  if (!input) return;
  event.preventDefault();
  input.focus();
  input.select();
}

function subscribePhoneLayout(onChange: () => void): () => void {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return () => undefined;
  }
  const query = window.matchMedia(PHONE_LAYOUT_QUERY);
  // Old Safari (< 14) only has addListener.
  if (typeof query?.addEventListener === "function") {
    query.addEventListener("change", onChange);
    return () => query.removeEventListener("change", onChange);
  }
  if (typeof query?.addListener === "function") {
    query.addListener(onChange);
    return () => query.removeListener(onChange);
  }
  return () => undefined;
}

/**
 * For what CSS can't switch, such as a placeholder's text (M8). `false` on the
 * server and during hydration (the wide layout), then the real answer, kept
 * up to date when the window is resized or the phone turns.
 */
export function useIsPhoneLayout(): boolean {
  return useSyncExternalStore(subscribePhoneLayout, isPhoneLayout, () => false);
}
