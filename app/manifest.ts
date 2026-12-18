import type { MetadataRoute } from "next";
import { getLocale, getTranslations } from "next-intl/server";
import { BRAND } from "@/lib/brand/mark";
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
    background_color: BRAND.tileDark,
    theme_color: BRAND.accentDark,
    lang: locale,
    icons: [
      { src: "/icon/192", sizes: "192x192", type: "image/png" },
      { src: "/icon/512", sizes: "512x512", type: "image/png" },
      { src: "/apple-icon", sizes: "180x180", type: "image/png" },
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
