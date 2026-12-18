import * as React from "react";
import { MarketingHeader } from "@/components/marketing/header";
import { MarketingFooter } from "@/components/marketing/footer";
import {
  OrganizationJsonLd,
  WebSiteJsonLd,
  SoftwareApplicationJsonLd,
} from "@/components/seo/json-ld";
import { getLocale } from "next-intl/server";
import { MAIN_CONTENT_ID, SkipLink } from "@/components/layout/skip-link";

export default async function MarketingLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  const locale = await getLocale();
  return (
    <div className="flex min-h-dvh-safe w-full flex-col bg-bg text-fg">
      <OrganizationJsonLd locale={locale} />
      <WebSiteJsonLd locale={locale} />
      <SoftwareApplicationJsonLd locale={locale} />
      <SkipLink />
      <MarketingHeader />
      <main id={MAIN_CONTENT_ID} tabIndex={-1} className="flex-1 focus:outline-none">{children}</main>
      <MarketingFooter />
    </div>
  );
}
