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
  return window.matchMedia(PHONE_LAYOUT_QUERY).matches;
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
