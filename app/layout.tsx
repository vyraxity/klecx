import type { Metadata, Viewport } from "next";
import { Inter, JetBrains_Mono } from "next/font/google";
import "./globals.css";
import { HIGHLIGHT_CSS } from "@/lib/annotations/highlight-styles";
import QueryProvider from "@/components/providers/query-provider";
import { FeatureStatesProvider } from "@/lib/api/hooks/features";
import { getFeatureStates } from "@/server/flags";
import { defaultFeatureStates } from "@/lib/features/flags";
import { SiteConfigProvider } from "@/components/providers/site-config-provider";
import { cookies, headers } from "next/headers";
import { ThemeProvider } from "@/components/providers/theme-provider";
import { getActor } from "@/server/auth/session";
import { getDisplayPreferences } from "@/server/services/user-preferences";
import { getLocaleSuggestion } from "@/server/i18n/locale-suggestion";
import { LocaleSuggestionBanner } from "@/components/layout/locale-suggestion-banner";
import {
  THEME_COLORS,
  THEME_COOKIE,
  THEME_INIT_SCRIPT,
  parseTheme,
  serverThemeAttribute,
} from "@/lib/theme";
import { Toaster } from "@/components/ui/sonner";
import { OfflineBanner } from "@/components/offline/offline-banner";
import { ServiceWorkerRegistration } from "@/components/pwa/service-worker-registration";
import { CookieNotice } from "@/components/legal/cookie-notice";
import { NextIntlClientProvider } from "next-intl";
import { getLocale, getMessages, getTranslations } from "next-intl/server";
import { getSiteConfig } from "@/server/config/site";
import { getLocaleDefinition, getAlternateOgLocales } from "@/i18n/locales";
import { startupImages } from "@/lib/pwa/splash";

const inter = Inter({
  subsets: ["latin"],
  variable: "--font-inter",
  display: "swap",
});

const jetbrainsMono = JetBrains_Mono({
  subsets: ["latin"],
  variable: "--font-mono",
  display: "swap",
});

const siteUrl = getSiteConfig().appUrl;

/*
 * Mobile step M1. `viewportFit: "cover"` lets the page use the whole screen
 * (notch, rounded corners, home bar); the app keeps its content clear of them
 * with the safe-area insets in app/globals.css. `resizes-content`: the on-screen
 * keyboard shrinks the page instead of covering the composer (Chrome on Android;
 * iOS ignores it). `theme-color` per device scheme; ThemeProvider switches both
 * to the chosen theme's colour.
 */
export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  viewportFit: "cover",
  interactiveWidget: "resizes-content",
  themeColor: [
    { media: "(prefers-color-scheme: light)", color: THEME_COLORS.light },
    { media: "(prefers-color-scheme: dark)", color: THEME_COLORS.dark },
  ],
};

export async function generateMetadata(): Promise<Metadata> {
  const locale = await getLocale();
  const localeDef = getLocaleDefinition(locale);
  const t = await getTranslations("Metadata");
  const tManifest = await getTranslations("Metadata.manifest");
  const site = getSiteConfig();
  const xHandle = site.social.x
    ? new URL(site.social.x).pathname.split("/").filter(Boolean)[0]
    : undefined;

  const defaultTitle = t("root.title");
  const titleTemplate = t("root.titleTemplate");
  const description = t("root.description");
  const applicationName = t("root.applicationName");
  const keywordsString = t("root.keywords");
  const keywords = keywordsString.split(",").map((k) => k.trim());

  return {
    metadataBase: new URL(siteUrl),
    title: {
      default: defaultTitle,
      template: titleTemplate,
    },
    description,
    applicationName,
    authors: [{ name: site.appName }],
    keywords,
    manifest: "/manifest.webmanifest",
    // Mobile Step M5: the installed app on iPhone and iPad. `startupImage` = one
    // launch screen per device, orientation and colour scheme (lib/pwa/splash.ts,
    // drawn by app/splash/[id]); without them iOS shows a white screen at start.
    // The title is the Home Screen name, as in the manifest.
    appleWebApp: {
      capable: true,
      title: tManifest("shortName"),
      statusBarStyle: "default",
      startupImage: startupImages(),
    },
    // Next.js writes only the standard `mobile-web-app-capable`; older iOS
    // versions look for the Apple name before they use the startup images.
    other: { "apple-mobile-web-app-capable": "yes" },
    // Icons come from the file conventions: app/favicon.ico, app/icon.tsx and
    // app/apple-icon.tsx, all drawn from lib/brand/mark.ts (F5.10).
    openGraph: {
      type: "website",
      locale: localeDef.ogLocale,
      alternateLocale: getAlternateOgLocales(locale),
      url: siteUrl,
      siteName: site.appName,
      title: defaultTitle,
      description,
      // Images: app/opengraph-image.tsx and app/twitter-image.tsx (localized).
    },
    twitter: {
      card: "summary_large_image",
      title: defaultTitle,
      description,
      ...(xHandle ? { creator: `@${xHandle}` } : {}),
    },
  };
}

export default async function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  const locale = await getLocale();
  const messages = await getMessages();
  const siteConfig = getSiteConfig();

  // Step 9.2: theme and reduced motion are on <html> in the first HTML, so the
  // page never flashes the wrong colours. A signed-in person's account choice
  // wins over this device's cookie.
  const cookieTheme = parseTheme((await cookies()).get(THEME_COOKIE)?.value);
  // Step 10.1: the per-request CSP nonce from proxy.ts (inline scripts need it).
  const nonce = (await headers()).get("x-nonce") ?? undefined;
  const actor = await getActor().catch(() => null);
  const display = actor
    ? await getDisplayPreferences(actor.userId).catch(() => null)
    : null;
  const theme = display?.theme ?? cookieTheme;
  // Feature switches (booleans only), so the browser renders e.g. image generation right
  // before `GET /api/v1/features` answers, on signed-out pages too.
  const featureStates = await getFeatureStates().catch(() => defaultFeatureStates());
  const localeSuggestion = await getLocaleSuggestion(locale, actor?.userId ?? null).catch(
    () => null
  );

  return (
    <html
      lang={locale}
      // Step 10.5: from the locale registry (all "ltr" today); the UI uses
      // logical classes (ms-/pe-, text-start…) so an "rtl" language just works.
      dir={getLocaleDefinition(locale).dir}
      suppressHydrationWarning
      className={`${inter.variable} ${jetbrainsMono.variable}`}
      data-theme-pref={theme ?? undefined}
      data-theme={theme ? serverThemeAttribute(theme) : undefined}
      data-reduce-motion={display?.reduceMotion ? "true" : undefined}
      data-density={display?.density === "compact" ? "compact" : undefined}
    >
      <head>
        {/* Resolves "system" (and an old next-themes choice) before paint. */}
        <script nonce={nonce} dangerouslySetInnerHTML={{ __html: THEME_INIT_SCRIPT }} />
        <style dangerouslySetInnerHTML={{ __html: HIGHLIGHT_CSS }} />
      </head>
      <body className="bg-bg text-fg font-sans antialiased">
        <NextIntlClientProvider locale={locale} messages={messages}>
          <SiteConfigProvider value={siteConfig}>
            <QueryProvider>
              <FeatureStatesProvider value={featureStates}>
                <ThemeProvider
                  initialTheme={theme}
                  cookieTheme={cookieTheme}
                  saveToAccount={Boolean(actor)}
                >
                  <OfflineBanner />
                  <ServiceWorkerRegistration />
                  {localeSuggestion && (
                    <LocaleSuggestionBanner
                      suggestion={localeSuggestion}
                      saveToAccount={Boolean(actor)}
                    />
                  )}
                  {children}
                  <CookieNotice />
                  <Toaster position="bottom-right" />
                </ThemeProvider>
              </FeatureStatesProvider>
            </QueryProvider>
          </SiteConfigProvider>
        </NextIntlClientProvider>
      </body>
    </html>
  );
}
