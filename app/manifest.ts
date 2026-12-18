import type { MetadataRoute } from "next";
import { getLocale, getTranslations } from "next-intl/server";
import { BRAND } from "@/lib/brand/mark";
import { THEME_COLORS } from "@/lib/theme";
import { MASKABLE_ICON_SIZES } from "@/lib/pwa/splash";
import {
  INSTALLED_APP_ID,
  INSTALLED_APP_SCOPE,
  INSTALLED_APP_START_URL,
} from "@/lib/pwa/start";

/**
 * The one web app manifest (served at /manifest.webmanifest), in the
 * request's locale. Icons are the generated ones from `app/icon.tsx` and
 * `app/apple-icon.tsx`, drawn from the shared mark (F5.10).
 *
 * Mobile Step M3: the installed app opens on the workspaces (sign-in when
 * signed out) with a fixed `id`; see `lib/pwa/start.ts`. Shortcuts (long
 * press on the icon) reuse the app's own labels.
 *
 * Mobile Step M5: maskable icons (Android crops icons into its own shape; the
 * rounded tile was cut into a circle) and a `background_color` equal to the
 * dark theme's background, so Android's start-up splash (this colour and the
 * 512 px maskable icon) runs into our own logo screen without a jump. The
 * manifest can hold one colour only: in the light theme the app follows the
 * dark splash with a light screen (see `lib/pwa/splash.ts`).
 */
export default async function manifest(): Promise<MetadataRoute.Manifest> {
  const locale = await getLocale();
  const t = await getTranslations("Metadata.manifest");
  const tApp = await getTranslations("Chat");
  const shortcutIcons = [{ src: "/icon/192", sizes: "192x192", type: "image/png" }];

  return {
    name: t("name"),
    short_name: t("shortName"),
    description: t("description"),
    id: INSTALLED_APP_ID,
    scope: INSTALLED_APP_SCOPE,
    start_url: INSTALLED_APP_START_URL,
    display: "standalone",
    background_color: THEME_COLORS.dark,
    theme_color: BRAND.accentDark,
    lang: locale,
    icons: [
      { src: "/icon/192", sizes: "192x192", type: "image/png" },
      { src: "/icon/512", sizes: "512x512", type: "image/png" },
      { src: "/apple-icon", sizes: "180x180", type: "image/png" },
      ...MASKABLE_ICON_SIZES.map((px) => ({
        src: `/maskable-icon/${px}`,
        sizes: `${px}x${px}`,
        type: "image/png",
        purpose: "maskable" as const,
      })),
    ],
    shortcuts: [
      {
        name: tApp("newChat"),
        url: "/workspaces?source=pwa-shortcut",
        icons: shortcutIcons,
      },
      {
        name: tApp("settings"),
        url: "/settings?source=pwa-shortcut",
        icons: shortcutIcons,
      },
    ],
  };
}
