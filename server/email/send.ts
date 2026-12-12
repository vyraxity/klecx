import "server-only";
import { log, errInfo } from "@/server/log";
import { Resend } from "resend";
// next-intl re-exports this from use-intl/core; imported directly so it works
// outside React and is unaffected by tests that mock "next-intl".
import { createTranslator } from "use-intl/core";
import { env } from "@/server/env";
import { messagesFor, resolveLocaleCode } from "@/i18n/messages";
import type { LocaleCode } from "@/i18n/locales";
import {
  EmailTemplateMap,
  EmailTemplateName,
  EmailTemplateResult,
  EmailTranslator,
} from "./templates/types";
import { renderVerifyEmail } from "./templates/verify-email";
import { renderResetPassword } from "./templates/reset-password";
import { renderInvitation } from "./templates/invitation";
import { renderNewSignIn } from "./templates/new-sign-in";
import { renderPasswordChanged } from "./templates/password-changed";
import { renderPasswordSetCode } from "./templates/password-set-code";
import { renderTwoFactorChanged } from "./templates/two-factor-changed";
import { renderAccountRecovery } from "./templates/account-recovery";
import { renderMonitoringAlert } from "./templates/monitoring-alert";
import { renderChangeEmailConfirm, renderChangeEmailVerify } from "./templates/change-email";
import { renderShareCreated } from "./templates/share-created";
import { renderCreditsLow } from "./templates/credits-low";
import { renderPaymentFailed } from "./templates/payment-failed";
import { renderSupportAck } from "./templates/support-ack";
import { renderSupportNotification } from "./templates/support-notification";
import {
  renderOwnershipTransferRequested,
  renderOwnershipTransferAccepted,
} from "./templates/ownership-transfer";
import {
  renderMemberLimitExceeded,
  renderMemberSuspended,
  renderMemberRestored,
} from "./templates/member-limits";
import { renderMentioned } from "./templates/mentioned";
import { renderWelcome } from "./templates/welcome";
import { renderBillingAlert, renderSubscriptionChanged } from "./templates/billing";
import { renderUsernameChanged } from "./templates/username-changed";
import { renderAccountDeletionScheduled, renderAccountRestored, renderDataExportReady } from "./templates/account-data";

export type {
  EmailTemplateMap,
  EmailTemplateName,
  EmailTemplateResult,
} from "./templates/types";

export type SupportedLocale = LocaleCode;



/**
 * Resolves a translator function for the given locale.
 * Uses next-intl getTranslations when in server context, or localized message dictionaries.
 */
export async function getEmailTranslator(
  locale?: string
): Promise<{ t: EmailTranslator; locale: SupportedLocale }> {
  const normLocale: SupportedLocale = resolveLocaleCode(locale);

  try {
    const { getTranslations } = await import("next-intl/server");
    const nextIntlT = await getTranslations({
      locale: normLocale,
      namespace: "Email",
    });
    return {
      t: (key: string, values?: Record<string, unknown>) =>
        nextIntlT(key as any, values as any),
      locale: normLocale,
    };
  } catch {
    // Outside a request (jobs, tests): the same messages through next-intl's
    // standalone translator, so ICU plurals and formatting still work.
    const translator = createTranslator({
      locale: normLocale,
      messages: messagesFor(normLocale),
      namespace: "Email",
      onError: () => {},
      getMessageFallback: ({ key }) => key,
    });
    return {
      t: (key: string, values?: Record<string, unknown>) =>
        (translator as unknown as (k: string, v?: Record<string, unknown>) => string)(
          key,
          values
        ),
      locale: normLocale,
    };
  }
}

/**
 * Pure template dispatcher rendering `{ subject, html, text }` for any template and locale.
 */
export async function renderEmail<T extends EmailTemplateName>(
  template: T,
  to: string,
  data: EmailTemplateMap[T],
  opts?: { locale?: string }
): Promise<EmailTemplateResult> {
  const { t, locale } = await getEmailTranslator(opts?.locale);

  switch (template) {
    case "verify-email":
      return renderVerifyEmail(
        data as EmailTemplateMap["verify-email"],
        t,
        to
      );
    case "welcome":
      return renderWelcome(data as EmailTemplateMap["welcome"], t, to);
    case "reset-password":
      return renderResetPassword(
        data as EmailTemplateMap["reset-password"],
        t,
        to
      );
    case "invitation":
      return renderInvitation(data as EmailTemplateMap["invitation"], t, to);
    case "new-sign-in":
      return renderNewSignIn(data as EmailTemplateMap["new-sign-in"], t, to, locale);
    case "monitoring-alert":
      return renderMonitoringAlert(data as EmailTemplateMap["monitoring-alert"], t, to);
    case "two-factor-changed":
      return renderTwoFactorChanged(data as EmailTemplateMap["two-factor-changed"], t, to);
    case "account-recovery":
      return renderAccountRecovery(data as EmailTemplateMap["account-recovery"], t, to);
    case "password-set-code":
      return renderPasswordSetCode(data as EmailTemplateMap["password-set-code"], t, to);
    case "password-changed":
      return renderPasswordChanged(
        data as EmailTemplateMap["password-changed"],
        t,
        to
      );
    case "change-email-confirm":
      return renderChangeEmailConfirm(data as EmailTemplateMap["change-email-confirm"], t, to);
    case "change-email-verify":
      return renderChangeEmailVerify(data as EmailTemplateMap["change-email-verify"], t, to);
    case "share-created":
      return renderShareCreated(
        data as EmailTemplateMap["share-created"],
        t,
        to
      );
    case "credits-low":
      return renderCreditsLow(data as EmailTemplateMap["credits-low"], t, to);
    case "support-ack":
      return renderSupportAck(
        data as EmailTemplateMap["support-ack"],
        t,
        to
      );
    case "support-notification":
      return renderSupportNotification(
        data as EmailTemplateMap["support-notification"],
        t,
        to
      );
    case "payment-failed":
      return renderPaymentFailed(
        data as EmailTemplateMap["payment-failed"],
        t,
        to
      );
    case "ownership-transfer-requested":
      return renderOwnershipTransferRequested(
        data as EmailTemplateMap["ownership-transfer-requested"],
        t,
        to
      );
    case "ownership-transfer-accepted":
      return renderOwnershipTransferAccepted(
        data as EmailTemplateMap["ownership-transfer-accepted"],
        t,
        to
      );
    case "member-limit-exceeded":
      return renderMemberLimitExceeded(
        data as EmailTemplateMap["member-limit-exceeded"],
        t,
        to
      );
    case "member-suspended":
      return renderMemberSuspended(
        data as EmailTemplateMap["member-suspended"],
        t,
        to
      );
    case "member-restored":
      return renderMemberRestored(
        data as EmailTemplateMap["member-restored"],
        t,
        to
      );
    case "mentioned":
      return renderMentioned(
        data as EmailTemplateMap["mentioned"],
        t,
        to
      );
    case "subscription-changed":
      return renderSubscriptionChanged(
        data as EmailTemplateMap["subscription-changed"],
        t,
        to
      );
    case "billing-alert":
      return renderBillingAlert(data as EmailTemplateMap["billing-alert"], t, to);
    case "data-export-ready":
      return renderDataExportReady(data as EmailTemplateMap["data-export-ready"], t, to);
    case "account-deletion-scheduled":
      return renderAccountDeletionScheduled(data as EmailTemplateMap["account-deletion-scheduled"], t, to);
    case "account-restored":
      return renderAccountRestored(data as EmailTemplateMap["account-restored"], t, to);
    case "username-changed":
      return renderUsernameChanged(data as EmailTemplateMap["username-changed"], t, to);
    default: {
      const exhaustiveCheck: never = template;
      throw new Error(`Unknown email template: ${exhaustiveCheck}`);
    }
  }
}

export function maskEmail(email: string): string {
  const parts = email.split("@");
  if (parts.length !== 2 || !parts[0] || !parts[1]) return "***";
  const [user, domain] = parts;
  const maskedUser =
    user.length <= 2 ? `${user[0]}*` : `${user[0]}***${user[user.length - 1]}`;
  return `${maskedUser}@${domain}`;
}

export interface SendEmailOptions {
  locale?: string;
  /**
   * Internal flag set by `server/services/notify.ts`: notification emails are
   * already counted via `notifications.email_status = 'SENT'`, so only direct
   * (auth/transactional) emails increment `email_send_daily`.
   */
  fromNotification?: boolean;
}

export interface SendEmailResult {
  success: boolean;
  id?: string;
  error?: string;
}

/**
 * Backoffice Step 3.2: best-effort atomic daily counter for direct
 * (non-notification) emails sent through this module (auth emails, welcome,
 * support, billing/monitoring alerts, etc.). Never throws.
 */
export async function recordDirectEmailSent(
  template: string,
  at: Date = new Date()
): Promise<void> {
  try {
    const { db } = await import("@/server/db/client");
    const day = new Date(
      Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), at.getUTCDate())
    );
    await db.$executeRaw`
      INSERT INTO email_send_daily (day, template, count)
      VALUES (${day}::date, ${template}, 1)
      ON CONFLICT (day, template) DO UPDATE SET count = email_send_daily.count + 1
    `;
  } catch {
    // Best-effort counter for daily usage snapshots: never break email delivery.
  }
}

export function getResendClient(): Resend {
  return new Resend(env.RESEND_API_KEY);
}

/**
 * Transactional email sender:
 * - One place that sends all emails with templates, localization, and no secrets in logs.
 * - In development with a placeholder/dummy key, writes the email (and its link) to the console.
 */
export async function sendEmail<T extends EmailTemplateName>(
  template: T,
  to: string,
  data: EmailTemplateMap[T],
  opts?: SendEmailOptions
): Promise<SendEmailResult> {
  const rendered = await renderEmail(template, to, data, opts);

  // Step 10.4: end-to-end test mode keeps emails in a test inbox (never sent).
  if (env.E2E_TEST_MODE) {
    const { recordTestEmail } = await import("@/server/testing/e2e");
    recordTestEmail({ to, template, subject: rendered.subject, text: rendered.text, html: rendered.html });
    return { success: true, id: `e2e-${Date.now()}` };
  }

  // In development with no live Resend key or a placeholder key, log the email and link for local clicking
  if (
    env.NODE_ENV === "development" &&
    (!env.RESEND_API_KEY ||
      env.RESEND_API_KEY.includes("dummy") ||
      env.RESEND_API_KEY.includes("placeholder") ||
      env.RESEND_API_KEY.startsWith("re_dev"))
  ) {
    const rawData = data as unknown as Record<string, unknown>;
    const actionUrl =
      (rawData.url as string) ||
      (rawData.inviteUrl as string) ||
      (rawData.shareUrl as string) ||
      (rawData.upgradeUrl as string) ||
      (rawData.retryUrl as string) ||
      (rawData.restoreUrl as string) ||
      null;

    console.info(
      `\n📧 [Email Dev Console]\n` +
        `Template: ${template} (locale: ${opts?.locale || "en"})\n` +
        `To: ${to}\n` +
        `Subject: ${rendered.subject}\n` +
        (actionUrl ? `Action Link: ${actionUrl}\n` : "") +
        // Development only, like the links above: a sign-in code to try flows locally.
        (typeof rawData.code === "string" ? `Code: ${rawData.code}\n` : "") +
        `----------------------------------------\n`
    );
    return { success: true, id: `dev-${Date.now()}` };
  }

  try {
    const resend = getResendClient();
    const { data: resData, error } = await resend.emails.send({
      from: env.EMAIL_FROM,
      to: [to],
      subject: rendered.subject,
      html: rendered.html,
      text: rendered.text,
    });

    if (error) {
      log.error({ template, to: maskEmail(to), err: error.message.slice(0, 300) }, "[Email] delivery failure");

      if (env.NODE_ENV === "development") {
        const rawData = data as unknown as Record<string, unknown>;
        const actionUrl =
          (rawData.url as string) ||
          (rawData.inviteUrl as string) ||
          (rawData.shareUrl as string) ||
          null;
        console.info(
          `[Dev Email Fallback:${template}] to=${to} url=${actionUrl}`
        );
      }

      return { success: false, error: error.message };
    }

    if (!opts?.fromNotification) {
      await recordDirectEmailSent(template);
    }

    if (env.NODE_ENV === "production") {
      log.info({ template, to: maskEmail(to), id: resData?.id }, "[Email] sent");
    } else {
      console.info(
        `[Email] Sent template=${template} to=${to} id=${resData?.id}`
      );
    }

    return { success: true, id: resData?.id };
  } catch (err) {
    const errorMessage =
      err instanceof Error ? err.message : "Unexpected email error";
    log.error({ template, to: maskEmail(to), err: errInfo(err) }, "[Email] unexpected error");

    if (env.NODE_ENV === "development") {
      // In dev fallback, write the clickable link
      const rawData = data as unknown as Record<string, unknown>;
      const actionUrl =
        (rawData.url as string) ||
        (rawData.inviteUrl as string) ||
        (rawData.shareUrl as string) ||
        null;
      console.info(
        `[Dev Email Fallback:${template}] to=${to} url=${actionUrl}`
      );
    }

    return { success: false, error: errorMessage };
  }
}
