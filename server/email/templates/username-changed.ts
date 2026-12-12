import "server-only";
import { renderSimpleEmail, appUrl } from "./simple";
import type { EmailTemplateResult, EmailTranslator, UsernameChangedData } from "./types";

/** Backoffice Step 4.2: Klecx support changed the person's username. */
export function renderUsernameChanged(
  data: UsernameChangedData,
  t: EmailTranslator,
  toEmail: string
): EmailTemplateResult {
  const body = data.previous
    ? t("usernameChanged.body", { previous: data.previous, username: data.username })
    : t("usernameChanged.bodyNoPrevious", { username: data.username });
  return renderSimpleEmail({
    t,
    toEmail,
    subject: t("usernameChanged.subject"),
    heading: t("usernameChanged.heading"),
    greeting: t("usernameChanged.greeting"),
    body,
    actionUrl: appUrl("/settings/profile"),
    actionLabel: t("usernameChanged.button"),
    disclaimer: t("usernameChanged.disclaimer"),
  });
}
