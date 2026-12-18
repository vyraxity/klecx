"use client";

import * as React from "react";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { ChevronLeft, ChevronRight } from "lucide-react";
import { SETTINGS_ICONS } from "@/components/settings/settings-nav";
import {
  SETTINGS_GROUPS,
  SETTINGS_HOME,
  SETTINGS_INDEX,
  activeSettingsPage,
  settingsHref,
} from "@/lib/settings/nav";
import { PHONE_LAYOUT_QUERY } from "@/lib/layout/phone-layout";

/**
 * Mobile step M7: `/settings` on a phone is the list of every Settings page,
 * in groups, like a phone's own settings. From `md` up the side nav is already
 * on screen, so the page moves on to Profile (`SETTINGS_HOME`), as `/settings`
 * always did; that also happens if a phone turns wide enough.
 */
export function SettingsPhoneList() {
  const t = useTranslations("Settings.nav");
  const router = useRouter();

  React.useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const phone = window.matchMedia(PHONE_LAYOUT_QUERY);
    const check = () => {
      if (!phone.matches) router.replace(SETTINGS_HOME);
    };
    check();
    phone.addEventListener?.("change", check);
    return () => phone.removeEventListener?.("change", check);
  }, [router]);

  return (
    <nav aria-label={t("label")} className="flex flex-col gap-6 md:hidden" data-testid="settings-phone-list">
      {SETTINGS_GROUPS.map((group) => {
        const headingId = `settings-group-${group.key}`;
        return (
          <section key={group.key} aria-labelledby={headingId} className="flex flex-col gap-2">
            <h2 id={headingId} className="px-1 text-xs font-semibold uppercase tracking-wide text-muted">
              {t(`groups.${group.key}`)}
            </h2>
            <ul className="overflow-hidden rounded-2xl border border-border bg-surface shadow-xs">
              {group.pages.map((page, i) => {
                const Icon = SETTINGS_ICONS[page];
                return (
                  <li key={page} className={i > 0 ? "border-t border-border" : undefined}>
                    <Link
                      href={settingsHref(page)}
                      className="flex min-h-12 items-center gap-3 px-4 py-3 text-sm font-medium text-fg transition-colors hover:bg-surface-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent active:bg-surface-2"
                    >
                      <Icon className="h-5 w-5 shrink-0 text-muted" strokeWidth={1.75} aria-hidden />
                      <span className="min-w-0 flex-1">{t(page)}</span>
                      <ChevronRight className="h-4 w-4 shrink-0 text-muted rtl:rotate-180" strokeWidth={1.75} aria-hidden />
                    </Link>
                  </li>
                );
              })}
            </ul>
          </section>
        );
      })}
    </nav>
  );
}

/**
 * Mobile step M7: above each Settings page on a phone, a link back to the list
 * of pages (the side nav is hidden there). Nothing from `md` up or on the list
 * itself.
 */
export function SettingsBackLink() {
  const t = useTranslations("Settings.nav");
  const pathname = usePathname();
  if (!activeSettingsPage(pathname)) return null;
  return (
    <Link
      href={SETTINGS_INDEX}
      className="-ms-2 -my-2 inline-flex min-h-11 items-center gap-1 self-start rounded-lg px-2 text-sm font-medium text-accent hover:bg-surface-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent md:hidden"
      data-testid="settings-list-link"
    >
      <ChevronLeft className="h-4 w-4 shrink-0 rtl:rotate-180" strokeWidth={2} aria-hidden />
      {t("backToList")}
    </Link>
  );
}
