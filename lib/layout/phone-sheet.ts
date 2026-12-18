/**
 * Classes that turn a centred dialog into a bottom sheet below `md`
 * (MOBILE_UPGRADE.md M9): full width (at most `max-w-lg`, centred on tablets),
 * stuck to the bottom above the on-screen keyboard (`--keyboard-inset`, see
 * `lib/layout/keyboard-inset.ts`), rounded top corners, scrolls inside itself,
 * and keeps clear of the home bar with a bottom border the colour of the
 * sheet. From `md` up the classes give the centred modal used before.
 *
 * Positioning lives here, never in the callers' `className`, so callers keep
 * setting only width, padding and layout. Their `max-h-*` / `overflow-*`
 * apply from `md` up; on phones the sheet's own limits win.
 */
export const PHONE_SHEET_CLASSES = [
  "fixed inset-x-0 bottom-[var(--keyboard-inset,0px)] mx-auto w-full max-w-lg rounded-t-2xl",
  "max-md:max-h-[calc(100dvh-var(--keyboard-inset,0px)-env(safe-area-inset-top,0px)-1rem)]",
  "max-md:overflow-y-auto max-md:overscroll-contain",
  "max-md:border-b-[length:env(safe-area-inset-bottom,0px)] max-md:border-b-surface",
  "max-md:motion-safe:data-[state=open]:animate-in max-md:motion-safe:data-[state=open]:slide-in-from-bottom-8",
  "md:inset-x-auto md:bottom-auto md:left-1/2 md:top-1/2 md:mx-0 md:w-[92vw] md:-translate-x-1/2 md:-translate-y-1/2 md:rounded-xl",
].join(" ");

/**
 * The same dialog near the top of the screen on phones, for dialogs that are
 * mostly a search field with results below it (the command palette): the
 * keyboard would cover a bottom sheet's results.
 */
export const PHONE_TOP_CLASSES = [
  "fixed inset-x-3 top-[calc(env(safe-area-inset-top,0px)+0.75rem)] mx-auto w-auto max-w-lg rounded-xl",
  "max-md:max-h-[calc(100dvh-var(--keyboard-inset,0px)-env(safe-area-inset-top,0px)-1.5rem)]",
  "md:inset-x-auto md:left-1/2 md:top-1/2 md:mx-0 md:w-[92vw] md:-translate-x-1/2 md:-translate-y-1/2",
].join(" ");

export type PhoneLayout = "sheet" | "top";

export function phoneLayoutClasses(layout: PhoneLayout = "sheet"): string {
  return layout === "top" ? PHONE_TOP_CLASSES : PHONE_SHEET_CLASSES;
}

/**
 * A dialog footer on phones: stays at the bottom of the sheet while its
 * content scrolls (e.g. with the keyboard open), over the sheet's own bottom
 * padding (`p-6`), buttons full width and stacked. `bottom` is minus that
 * padding: a sticky box stops at the scroll container's padding edge, so
 * `bottom-0` would lift the footer over the text above it.
 */
export const PHONE_SHEET_FOOTER_CLASSES =
  "max-md:sticky max-md:-bottom-6 max-md:z-10 max-md:-mx-6 max-md:-mb-6 max-md:bg-surface max-md:px-6 max-md:pb-5 max-md:pt-3";
