/**
 * Step 9.1: the Settings pages, in nav order (Usage since Step 9.3, Voice
 * since 9.4, Your data since 9.5). A page is added by the step that builds
 * it, so the nav never shows a page that doesn't work yet.
 */
export const SETTINGS_PAGES = [
  "profile",
  "security",
  "sessions",
  "language",
  "appearance",
  "voice",
  "notifications",
  "usage",
  "billing",
  "data",
  // Pre-10.6 fixes PR 6 and PR 8: "Deleted & archived" (deleted items restorable for
  // 30 days on one tab, archived items on the other).
  "deleted",
  "support",
] as const;

export type SettingsPage = (typeof SETTINGS_PAGES)[number];

/** Where `/settings` sends a wide screen (phones get the list of pages there). */
export const SETTINGS_HOME = "/settings/profile";

/** The list of every Settings page (phones, M7). */
export const SETTINGS_INDEX = "/settings";

/**
 * Mobile step M7: on phones `/settings` lists the pages in these groups, like
 * a phone's own settings. Every page is in exactly one group, in nav order
 * (a test checks both).
 */
export const SETTINGS_GROUPS = [
  { key: "account", pages: ["profile", "security", "sessions"] },
  { key: "preferences", pages: ["language", "appearance", "voice", "notifications"] },
  { key: "plan", pages: ["usage", "billing"] },
  { key: "data", pages: ["data", "deleted"] },
  { key: "help", pages: ["support"] },
] as const satisfies readonly { key: string; pages: readonly SettingsPage[] }[];

export function settingsHref(page: SettingsPage): string {
  return `/settings/${page}`;
}

/** The page a pathname belongs to (`/settings/billing?x` → `billing`), or null. */
export function activeSettingsPage(pathname: string | null | undefined): SettingsPage | null {
  const match = pathname?.match(/^\/settings\/([^/?#]+)/);
  const page = match?.[1];
  return page && (SETTINGS_PAGES as readonly string[]).includes(page) ? (page as SettingsPage) : null;
}
