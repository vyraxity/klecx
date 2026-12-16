import "server-only";
import { getSiteConfig } from "@/server/config/site";
import { renderEmailLayout } from "./layout";
import { escapeHtml } from "./escape";
import { AccountRecoveryData, EmailTemplateResult, EmailTranslator } from "./types";

/**
 * Backoffice Step 4.3: support acted on the person's account (email changed,
 * sign-in method removed, set-password link). One template, one `kind` each.
 */
export function renderAccountRecovery(
  data: AccountRecoveryData,
  t: EmailTranslator,
  toEmail: string
): EmailTemplateResult {
  const site = getSiteConfig();
  const k = `accountRecovery.${data.kind}`;
  const values: Record<string, string | number> = { time: data.time };
  let actionUrl = `${site.appUrl}/settings/security`;
  if (data.kind === "emailChangedOld") values.newEmail = data.newEmail;
  if (data.kind === "emailChangedNew") actionUrl = `${site.appUrl}/auth/login`;
  if (data.kind === "methodRemoved") values.providerName = data.providerName;
  if (data.kind === "passwordLink") {
    values.hours = data.hours;
    actionUrl = data.url;
  }

  const subject = t(`${k}.subject`);
  const bodyText = t(`${k}.body`, values);
  const disclaimerText = t(data.kind === "passwordLink" ? `${k}.disclaimer` : "accountRecovery.disclaimer", values);

  const rendered = renderEmailLayout({
    title: subject,
    heading: t(`${k}.heading`),
    greeting: t("accountRecovery.greeting"),
    bodyHtml: `<p style="margin: 0;">${escapeHtml(bodyText)}</p>`,
    bodyText,
    actionUrl,
    actionLabel: t(`${k}.button`),
    disclaimerHtml: escapeHtml(disclaimerText),
    disclaimerText,
    toEmail,
    supportEmail: site.emails.support,
    copyUrlNotice: t("layout.copyUrlNotice"),
    supportNotice: t("layout.supportNotice", { supportEmail: site.emails.support }),
    legalNotice: t("layout.legalNotice", {
      companyLegalName: site.company.legalName,
      companyAddress: site.company.address,
      year: new Date().getFullYear().toString(),
    }),
    merchantOfRecordNotice: site.billingEnabled ? t("layout.merchantOfRecordNotice") : undefined,
    transactionalDisclaimer: t("layout.transactionalDisclaimer", { email: toEmail }),
  });

  return { subject, html: rendered.html, text: rendered.text };
}
