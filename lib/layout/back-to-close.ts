"use client";

import * as React from "react";
import { isPhoneLayout } from "@/lib/layout/phone-layout";

/**
 * Back closes what is open before it leaves the page (MOBILE_UPGRADE.md M9).
 *
 * On phones and touch screens, opening a dialog, sheet, the drawer or a
 * bottom-sheet popover adds a history entry for the same address, marked with
 * its depth (`klecxOverlay` in `history.state`; Next.js's own keys are kept,
 * so its router still owns the entry). The browser's Back button, Android's
 * back gesture or iOS's swipe then goes to the entry below, and every overlay
 * opened deeper than that entry closes, without Next.js seeing the traversal.
 *
 * An overlay closed any other way (its X, Escape, a button, a link) does not
 * call `history.back()`: that could undo a navigation the same click started.
 * Its entry stays behind, marked as "stale", and the next Back that lands
 * below it on the same page goes back once more, so one press still leaves
 * the page. Thread columns already live in the address (`?thread=`), so Back
 * closes them without this.
 *
 * Desktop (wide screens with a mouse) is unchanged: no entries are added.
 */

export const OVERLAY_HISTORY_KEY = "klecxOverlay";

type OpenOverlay = { depth: number; href: string; close: () => void };

const openOverlays: OpenOverlay[] = [];
let stale: { depth: number; href: string } | null = null;
let listening = false;

export function overlayDepth(state: unknown): number {
  const value =
    state && typeof state === "object"
      ? (state as Record<string, unknown>)[OVERLAY_HISTORY_KEY]
      : undefined;
  return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : 0;
}

function remove(overlay: OpenOverlay): boolean {
  const index = openOverlays.indexOf(overlay);
  if (index === -1) return false;
  openOverlays.splice(index, 1);
  return true;
}

function onPopState(event: PopStateEvent): void {
  const to = overlayDepth(event.state);
  const href = window.location.href;

  // Back closes every overlay opened above the entry it lands on.
  const closing = openOverlays.filter((o) => o.depth > to).reverse();
  if (closing.length > 0) {
    stale = null;
    for (const overlay of closing) {
      remove(overlay);
      overlay.close();
    }
    // Same page: the router has nothing to restore.
    if (closing.every((o) => o.href === href)) event.stopImmediatePropagation();
    return;
  }

  // Back left an entry of an overlay that was already closed: nothing would
  // change on screen, so carry on back.
  if (stale && to < stale.depth && href === stale.href) {
    event.stopImmediatePropagation();
    stale = to > 0 ? { depth: to, href } : null;
    window.history.back();
  }
}

/** Whether overlays get a history entry here: phone layout or a touch screen. */
export function closesOnBack(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return false;
  }
  return isPhoneLayout() || window.matchMedia("(hover: none) and (pointer: coarse)").matches;
}

/**
 * Adds the history entry for an overlay that has just opened. Returns the
 * function to call when it closes any other way (or unmounts).
 */
export function registerOverlay(close: () => void): () => void {
  if (!listening) {
    // Capture: runs before the router's own popstate listener, so it can stop it.
    window.addEventListener("popstate", onPopState, { capture: true });
    listening = true;
  }
  const depth = overlayDepth(window.history.state) + 1;
  const href = window.location.href;
  const state =
    window.history.state && typeof window.history.state === "object"
      ? (window.history.state as Record<string, unknown>)
      : {};
  window.history.pushState({ ...state, [OVERLAY_HISTORY_KEY]: depth }, "");
  const overlay: OpenOverlay = { depth, href, close };
  openOverlays.push(overlay);

  return () => {
    if (!remove(overlay)) return; // already closed by Back
    if (
      overlayDepth(window.history.state) === overlay.depth &&
      window.location.href === overlay.href
    ) {
      stale = { depth: overlay.depth, href: overlay.href };
    }
  };
}

/**
 * Closes the overlay with Back while `open` (phones and touch screens only;
 * decided when it opens). `close` should set it closed, like `onOpenChange(false)`.
 */
export function useCloseOnBack(open: boolean, close: () => void, enabled = true): void {
  const closeRef = React.useRef(close);
  React.useEffect(() => {
    closeRef.current = close;
  });
  React.useEffect(() => {
    if (!open || !enabled || !closesOnBack()) return;
    return registerOverlay(() => closeRef.current());
  }, [open, enabled]);
}

/**
 * Open state for a Radix root that may be controlled (`open` + `onOpenChange`)
 * or not (`defaultOpen`, a Trigger), so the wrapper can close it on Back.
 */
export function useOpenState(
  openProp: boolean | undefined,
  defaultOpen: boolean | undefined,
  onOpenChange: ((open: boolean) => void) | undefined,
): [boolean, (open: boolean) => void] {
  const [inner, setInner] = React.useState(defaultOpen ?? false);
  const controlled = openProp !== undefined;
  const open = controlled ? openProp : inner;
  const onChangeRef = React.useRef(onOpenChange);
  React.useEffect(() => {
    onChangeRef.current = onOpenChange;
  });
  const setOpen = React.useCallback(
    (next: boolean) => {
      if (!controlled) setInner(next);
      onChangeRef.current?.(next);
    },
    [controlled],
  );
  return [open, setOpen];
}

/** Test helper: forgets every overlay and the listener. */
export function resetOverlayHistoryForTesting(): void {
  openOverlays.length = 0;
  stale = null;
  if (listening) {
    window.removeEventListener("popstate", onPopState, { capture: true });
    listening = false;
  }
}
