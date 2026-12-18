# Admin console — backlog

The owner will build an **admin console in a separate codebase** (owner's plan, 2026-11-21), so that managing users and troubleshooting never needs raw database edits. This file lists what that console needs. It is a backlog, not a design: each entry says **what** an admin must be able to do, **why**, and **what exists in this app today** (the service, table or endpoint the console can use, and what is still missing).

How to use this file:

- **Add** an entry whenever a step or review builds something that today needs a database edit, a log search or a provider dashboard to manage or fix (rule in `CLAUDE.md`). Give it the next number and the step that found it.
- **Don't build the console here.** If a step needs an admin action right away, add the service function and an `/api/v1/admin/*` route (`route({ admin: "<permission>" })`, `docs/admin-api.md`) and record it here.
- **Decided (owner, 2026-11-30): admin API routes.** The console is the **Klecx Backoffice** (`vyraxity/klecx-backoffice`, plan: `Klecx_Backoffice_Implementation_Guide.md` there, Part C maps each entry below to its step). It has its own database and never reads Klecx's: every screen calls `/api/v1/admin/*` with a per-request signed token (Ed25519, audience-bound, replay-protected; built in Backoffice Step 2.1, `docs/admin-api.md`), and Klecx runs its own services. When a Backoffice step builds an entry, mark it here ("built in Backoffice Step x.y").

---

## Billing and credits

### 1. Clear a payment dispute
- **Found:** Step 8.3.
- **Why:** `dispute.created` sets `Subscription.status = DISPUTED`, which freezes the account's credits (`reserve()` throws `billing_frozen`). DISPUTED is sticky: no later Creem event lifts it. When the dispute is won or settled, an admin must set the subscription back (to ACTIVE, or CANCELED/EXPIRED if it ended).
- **Today:** a database edit of `subscriptions.status`. Needed: a service function that sets the new status, writes an audit entry and, if the plan changes, calls `applyMemberLimitForPlanChange()`.
- **Built in Backoffice Step 5.1:** `clearDispute()` in `server/services/billing.ts`, `POST /api/v1/admin/subscriptions/:id/clear-dispute { status }` (`billing.manage`, audited `ADMIN_CLEAR_DISPUTE`); `GET /api/v1/admin/subscriptions?status=DISPUTED` lists them.

### 2. Dispute evidence
- **Found:** Step 8.3.
- **Why:** Creem asks the merchant for evidence (usage, dates). The admin needs the person's credit ledger, activity log and billing events for the disputed payment, exportable.
- **Today:** `credit_ledger`, `activity_log`, `billing_events` and `billing_consents` (the consent to immediate start given before each checkout and upgrade, with the wording version; Step 8.5) tables only.
- **Built in Backoffice Step 5.4:** `GET /api/v1/admin/subscriptions/:id/dispute-evidence?paymentId=` (`billing.read`, `server/services/admin-dispute-evidence.ts`): allow-listed JSON pack (billing events, consents to immediate start, credit ledger and aggregated usage/activity counts for that payment's period, sign-in dates with IP addresses only while an approved reveal `ipSubject` + `approvalId` exists, refund eligibility and Terms version; zero user content), audited `ADMIN_EXPORTED_DISPUTE_EVIDENCE`; the backoffice zips and downloads it from Billing → Disputes and the person's Billing tab.

### 3. Add or remove credits by hand
- **Found:** Steps 8.3 / 8.4.
- **Why:** a lost `subscription.paid` message (`OPEN_DECISIONS.md` §7), an outage the refund policy compensates, a support gesture.
- **Today:** `adjust()` in `server/services/credits.ts` (writes an `ADJUST` ledger entry with `actorId` and a reason). No route or UI calls it.
- **Built in Backoffice Step 5.2:** `POST /api/v1/admin/users/:id/credits/adjust { delta, reason, category }` (`credits.adjust`, `server/services/admin-credits.ts`): `adjust()` with the four-eyes rule (above the admin's role limit, daily limit or 5,000 credits only with an approval signed into the token), idempotent, audited `ADMIN_ADJUST_CREDITS` with the ledger row; the backoffice's Credits tab and Billing → Adjustments page (`docs/admin-api.md`, "Credit adjustments").

### 4. Billing events inbox
- **Found:** Step 8.3.
- **Why:** webhook events that failed (`status = FAILED`) or were ignored for a reason that needs a person: `user_not_found`, `unknown_product`, `other_subscription`, `paid_other_subscription`, `refund_without_grant`, `refunded_before_paid`. Each one also emails `BILLING_EMAIL` today (`billing-alert`), with ids only.
- **Today:** the `billing_events` table (payload kept forever). Needed: a list with filters, the payload, and a **re-run** action (process the stored event again, same idempotency rules).
- **Built in Backoffice Step 5.3:** `GET /api/v1/admin/billing-events?attention&status&type&reason&userId&cursor` and `GET /api/v1/admin/billing-events/:id` (`billing.read`; the payload with the buyer's details masked without `users.pii`), `POST /api/v1/admin/billing-events/:id/rerun { userId? }` (`billing.manage`, `server/services/admin-billing-events.ts`: same state machine and idempotency as the webhook, never a PROCESSED event, `userId` only for an event that matched nobody; audited `ADMIN_RERUN_BILLING_EVENT`); the backoffice's Billing → Events inbox.

### 5. Subscription lookup and actions
- **Found:** Step 8.3.
- **Why:** find a person's subscription from their email or from a Creem customer / subscription id, see its status, period and effective plan, and cancel it (at period end or immediately).
- **Today:** `subscriptions` table; `cancelSubscription()` in `server/services/billing.ts` (period end only, for the person themselves); immediate cancellation only in the Creem dashboard.
- **Built in Backoffice Step 4.1 (lookup):** `GET /api/v1/admin/users/search?q=` (`users.read`; exact id, email, username, Creem customer or subscription id; email prefix with `users.pii`) and `GET /api/v1/admin/users/:id` (subscription summary with both Creem ids, status, period, effective plan). Actions follow in Step 5.1.
- **Built in Backoffice Step 5.1 (actions):** `GET /api/v1/admin/users/:id/subscription` (`billing.read`) and `POST /api/v1/admin/subscriptions/:id/cancel { when: "period_end" | "now" }` (`billing.manage`; immediate cancellation is `cancelSubscriptionNow()`).

### 6. Refund decisions
- **Found:** Step 8.4.
- **Why:** support must check the refund policy before refunding.
- **Today:** `getRefundEligibility(subscriptionId)` in `server/billing/refunds.ts`; billing support emails already include it. The refund itself is issued in the Creem dashboard, and the `refund.created` webhook does the rest. Needed: the eligibility on the subscription page, and a note of who approved the refund.
- **Built in Backoffice Step 5.1:** the eligibility and the policy's numbers in `GET /api/v1/admin/users/:id/subscription`; `POST /api/v1/admin/refund-approvals { subscriptionId, amountCents, note }` records the approval (`audit_logs` `ADMIN_REFUND_APPROVED`).

### 7. Credit grants overview
- **Found:** Step 8.4.
- **Why:** answer "why do I have N credits?" without reading the ledger by hand: the current allowance (`CreditAccount.allowancePlan` / `allowanceKey`), when it resets, and the last grants, expiries and refunds.
- **Today:** `credit_accounts`, `credit_ledger`; `decideGrant()` in `server/billing/grants.ts` explains what the next grant will be.
- **Built in Backoffice Step 4.1 (summary):** `GET /api/v1/admin/users/:id` shows the balances (plan + top-up), `allowancePlan` and `allowanceKey`. Grants and history follow in Step 5.2.
- **Built in Backoffice Step 5.2:** `GET /api/v1/admin/users/:id/credits` (`credits.read`): balances, frozen state, the current allowance and when it started, the next grant previewed with `decideGrant()` (`previewGrantForUser()`, nothing granted) and explained, the last 20 grants, expiries, refunds and adjustments.

## Users and collaboration

### 8. Collaborator limit grace periods
- **Found:** F1.3 / Step 8.4.
- **Why:** see owners over their collaborator limit, when their 14-day grace ends, who was suspended; extend a grace or restore people as a support gesture.
- **Today:** `member_limit_grace` table (`enforcedAt` set once enforcement ran); `startOverLimitGrace()`, `enforceMemberLimit()`, `restoreWithinLimit()`, `extendGrace()` in `server/services/member-limits.ts`.
- **Built in Backoffice Step 4.6:** `GET /api/v1/admin/member-limit-graces?state=active|enforced&cursor&limit` (`users.read`; owner email/name gated by `users.pii`, effective plan, collaborators vs limit, grace end, plan-limit suspended member count, active/enforced counts), `POST /api/v1/admin/users/:id/member-limit-grace/extend { days ≤ 30, reason }` (`collaborators.manage`; calls `extendGrace()`, audited `ADMIN_EXTEND_MEMBER_LIMIT_GRACE`), and `POST /api/v1/admin/users/:id/member-limit-grace/restore { reason }` (`collaborators.manage`; calls `restoreWithinLimit()`, refused with 409 `grace_active` while the grace runs and the owner is still over the limit, audited `ADMIN_RESTORE_MEMBER_LIMIT`) in `server/services/admin-member-limits.ts`. Backoffice: People → Over collaborator limit.

### 9. Reset a person's username-change limit
- **Found:** earlier steps.
- **Today:** `POST /api/v1/admin/users/:id/reset-username-limit` (`users.profile`; backoffice token since Backoffice Step 2.1). The console only needs a button.
- **Built in Backoffice Step 4.2:** the person page's Actions menu has **Reset username limit** (`users.profile`, reason required); the account page shows `state.usernameChangeCount`.

### 10. Blocked sign-up email domains
- **Found:** Step 8.4.
- **Why:** add a newly seen throwaway-inbox domain without a code change and deploy.
- **Today:** a hard-coded list in `server/auth/disposable-email.ts`. Needed: a table (or setting) the list is read from, plus the console screen.
- **Built in Backoffice Step 4.7:** `blocked_email_domains` table (`domain`, `reason`, `added_by_admin_id`, `created_at`), checked alongside the built-in list in `server/auth/disposable-email.ts` (`isBlockedEmail()`, cached 60 s per instance; falls back to the built-in list on a table outage so sign-ups are never blocked by a DB hiccup; used at sign-up, self-service email change and admin email change), and `GET|POST|DELETE /api/v1/admin/blocked-domains` (`signups.manage`, `server/services/admin-blocked-domains.ts`, audited `ADMIN_ADD_BLOCKED_DOMAIN` / `ADMIN_REMOVE_BLOCKED_DOMAIN`). Backoffice: People → Blocked domains (list, add with reason, remove, test an address).

### 24. Rename an account whose username became reserved
- **Found:** pre-10.6 fix PR 4 (2026-11-28).
- **Why:** usernames such as `all`, `everyone`, `owner` or the role names are now reserved for group mentions (`RESERVED_FOR_GROUP_MENTIONS` in `lib/username.ts`). An account that took one earlier keeps it, but can't be mentioned by name (`@all` means everyone in the workspace). Support renames it (and tells the person), or asks them to choose another.
- **Today:** `node scripts/list-reserved-username-conflicts.mjs` (with that environment's `DATABASE_URL`) lists the accounts (ids and usernames only). Renaming is a database edit of `users.username` / `display_username`; the person can also change it themselves in Settings → Profile if their change limit allows (§9 resets it). Needed: a "rename username" action that checks the new name like `validateUsernameFormat()`.
- **Built in Backoffice Step 4.2:** `GET /api/v1/admin/users/reserved-username-conflicts` (`users.read`; what the script prints: ids, usernames and the reserved word, deleted accounts left out) and `POST /api/v1/admin/users/:id/rename-username { username }` (`users.profile`; `validateUsernameFormat()` incl. reserved names, unique, doesn't use up the person's own change, emails the person `username-changed`, audited `ADMIN_RENAME_USERNAME` with the old and new name). Backoffice: People → Reserved usernames (list with a Rename button) and Rename username in the person's Actions menu.

## Support

### 11. Support tickets
- **Found:** F5.8 / Step 8.4.
- **Why:** today every request is only an email to `SUPPORT_EMAIL` (and a `support_tickets` row). A console view would show the ticket, the person's plan and subscription, the refund check for billing topics, and the screenshots (signed links expire after 7 days).
- **Today:** `support_tickets`, `support_attachments` tables; `supportScreenshotLinks()` in `server/services/support-screenshots.ts`.
- **Step 9.1:** Settings → Support now shows each person their own requests **with their status** (`GET /api/v1/me/support-tickets`). Nothing in the app changes `support_tickets.status`, so every request shows **Open** until an admin sets it (today a database edit). The console needs "set status" (Open / In progress / Resolved / Closed) on a ticket.
- **Built in Backoffice Step 4.5:** `GET /api/v1/admin/support-tickets?status&topic&userId&order&cursor` (`support.read`; oldest first, counts per status, email only with `users.pii`), `GET /api/v1/admin/support-tickets/:id` (`support.read`; the message, known diagnostics, screenshots as 10-minute signed links, the person's plan and subscription status, the refund check for billing requests) and `PATCH /api/v1/admin/support-tickets/:id { status }` (`support.manage`, audited `ADMIN_SET_TICKET_STATUS`; Settings → Support shows the new status) in `server/services/admin-support.ts`. The backoffice's Support inbox, ticket page (with internal notes kept only in the backoffice) and the person page's Support tab call them. Replies still go by email from the support mailbox.

### 12. Change a customer's plan by hand
- **Found:** Step 8.5.
- **Why:** downgrades aren't self-service (`OPEN_DECISIONS.md` §9); support may move someone to a smaller plan or another billing period, or fix a plan after a mistake.
- **Today:** only in Creem's dashboard ("Modify Subscription"). The `subscription.update` webhook then syncs `Subscription.plan`, but nothing adjusts the credits or `CreditAccount.allowancePlan`. Needed: an admin action that calls the provider's plan change (`changeSubscriptionPlan()`) with the chosen proration and sets the credits deliberately (`adjust()`), with an audit entry.
- **Built in Backoffice Step 5.1:** `changeSubscriptionPlanBySupport()` and `POST /api/v1/admin/subscriptions/:id/change-plan { plan, interval, proration, creditsAction }` (`billing.manage`, audited `ADMIN_CHANGE_PLAN`).

### 13. Checkout and activation troubleshooting
- **Found:** Step 8.5.
- **Why:** "I paid but my plan isn't active" (the billing page says so after 60 s). The admin needs the person's `billing_checkouts` (our checkout ids sent as `request_id`), the matching `billing_events` and their status, side by side.
- **Today:** the `billing_checkouts` and `billing_events` tables only.
- **Built in Backoffice Step 5.3:** `GET /api/v1/admin/users/:id/checkouts` (`billing.read`): each checkout with its consent, the events carrying its id and a state, plus the unmatched events naming the person's email as the buyer; fixed by a re-run (§4). Shown on the person's Billing tab in the backoffice.

### 14. Suspend an account, freeze its credits
- **Found:** Step 8.6.
- **Why:** abuse reports and AUP violations (Creem asks merchants to be able to act on abuse), fraud, card testing.
- **Today:** built in this app (`users.moderate`, backoffice token since Backoffice Step 2.1; every change in `audit_logs` with `actor_type = ADMIN`): `POST /api/v1/admin/users/:id/suspend { reason, freezeCredits? }` (sign-in refused with `ACCOUNT_SUSPENDED`, all sessions revoked), `/unsuspend`, `/freeze-credits { reason }` (`reserve()` → 403 `credits_frozen`), `/unfreeze-credits` (`server/services/account-moderation.ts`). The console needs the screens: find a person, see `suspendedAt` / `frozenAt` and the reason, act, and read the audit history.
- **Built in Backoffice Step 4.1 (state):** `GET /api/v1/admin/users/:id` (`users.read`) shows `suspendedAt` + reason and the credits' `frozenAt` + reason; the person's `audit_logs` history: `GET /api/v1/admin/users/:id/audit?cursor` (ids and admin reasons only). Sign-in IPs (`GET /api/v1/admin/users/:id/sign-in-ips`) need `users.ip.request` and a token carrying an approved reveal of that person (`ipSubject` + `approvalId`), audited `ADMIN_VIEWED_IPS`.
- **Built in Backoffice Step 4.2 (actions):** the person page's Actions menu: Suspend (with "also freeze credits"), Unsuspend, Freeze / Unfreeze credits (`users.moderate`, reason required), and End all sessions: `POST /api/v1/admin/users/:id/revoke-sessions` (`users.security`, audited `ADMIN_REVOKE_SESSIONS` with the count).

### 15. Account access recovery (email and sign-in methods)
- **Found:** Step 9.1.
- **Why:** someone who lost access to their email inbox can't change their email address (Settings → Profile sends the approval link to the **current** address first), and someone whose only sign-in method is a social account they lost can't get back in. Support has to verify the person, then change the email or the sign-in methods for them.
- **Today:** the person's own actions only: `POST /api/v1/me/email` (Better Auth's two-step change), `GET /api/v1/me/linked-accounts`, `DELETE /api/v1/me/linked-accounts/:provider` (`server/services/account-security.ts`; never the last method; `ACCOUNT_UNLINKED` and `PASSWORD_CHANGED` in `audit_logs`). Needed: admin actions to see a person's sign-in methods (the `accounts` table, provider ids only), change the email directly (then revoke sessions and email both addresses), remove a sign-in method or send a set-password link, each with an audit entry.
- **Built in Backoffice Step 4.1 (read):** `GET /api/v1/admin/users/:id` lists the sign-in methods (provider ids, `users.pii` only). Recovery actions follow in Step 4.3.
- **Built in Backoffice Step 4.3 (actions):** `POST /api/v1/admin/users/:id/change-email { newEmail, identityCheck }` (verified at once, sessions revoked, both addresses emailed), `POST /api/v1/admin/users/:id/send-password-link` (Better Auth's reset link; it adds a password to a social-only account) and `DELETE /api/v1/admin/users/:id/sign-in-methods/:provider { identityCheck, sendPasswordLink? }` (the last method only together with a set-password link), all `users.security` (`server/services/admin-access-recovery.ts`), audited `ADMIN_CHANGE_EMAIL` / `ADMIN_SEND_PASSWORD_LINK` / `ADMIN_REMOVE_SIGN_IN_METHOD` with the identity-check note. The backoffice's Recovery panel calls them with step-up. Still by hand: the customer's email at Creem (receipts) after an email change.

### 16. A person's usage and credit history
- **Found:** Step 9.3.
- **Why:** "where did my credits go?", disputes and refund checks (the refund policy depends on how much of a payment was used) need the same view the person has, from the admin side.
- **Today:** `getUsageSummary()`, `getUsageTimeseries()`, `getUsageByMember()` and `listCreditHistory()` in `server/services/usage.ts` take a user id; the `/api/v1/me/*` routes only serve the signed-in person. Needed: admin routes (or console reads) that call these for a looked-up user, read-only.
- **Built in Backoffice Step 3.2 (costs part):** `GET /api/v1/admin/users/:id/costs` (`costs.accounts`) returns one person's daily AI costs, credits and realized value split by kind and model, separated into calls paid by them vs calls in other people's workspaces (no workspace ids; reads daily rollup tables). Credit history and usage routes follow in Step 5.2.
- **Built in Backoffice Step 5.2:** `GET /api/v1/admin/users/:id/credit-history?cursor&type&limit` (no workspace titles or names) and `GET /api/v1/admin/users/:id/usage/summary|timeseries|by-member` (read-only; member names only with `users.pii`), all `credits.read`.
- **Built in Backoffice Step 4.1 (summary):** the account page's counts (support tickets, exports, workspaces, projects, memberships, collaborators and limit) and credit balances. Full views in Phase 5.

### 17. Read-aloud audio cache
- **Found:** Step 9.4.
- **Why:** a wrongly pronounced or broken clip should be regenerated, and storage use watched; also to see how much natural-voice audio a person generated (support, refund checks).
- **Today:** `speech_cache` rows (key, voice, model, seconds, `storage_id`, `last_used_at`) and the private MP3 files under `<CLOUDINARY_UPLOAD_FOLDER>/speech/` in storage; SPEECH generations (with `usage.seconds`) per person. Needed: list/search cache entries, delete one (file + row: the next play regenerates it), and a person's read-aloud history (already in their usage page via `kind = SPEECH`).
- **Built in Backoffice Step 3.2 (totals):** `GET /api/v1/admin/usage/snapshot` (`costs.read`) includes daily read-aloud cache totals (entries, bytes, seconds) in `usage_snapshot_daily`. Cache list/search and delete routes follow in Step 6.5.

### 18. Account deletions (restore on someone's behalf, erase now)
- **Found:** Step 9.5.
- **Why:** someone who deleted their account by mistake and lost the restore email asks support to bring it back; a verified erasure request (privacy law) may need the data erased before the 30 days are over; an erase that failed (a storage error) needs to be retried and watched.
- **Today:** `account_deletions` rows (`requested_at`, `purge_after`, `purged_at`) and `users.deleted_at`; `restoreAccount(token)` only works with the emailed token; `purgeDueAccounts()` erases accounts past their 30 days (to be scheduled daily in Step 10.3); `POST /api/v1/admin/users/:id/purge-deleted { force? }` (`users.erase`, backoffice token, audit-logged) erases one deleted account now (`force` before the 30 days are over). `ACCOUNT_DELETION_REQUESTED`, `ACCOUNT_DELETION_CANCELLED`, `ACCOUNT_PURGED` in `audit_logs`. Needed: find deleted accounts and their erase dates, restore one for a verified person (same effect as the link: clear `deleted_at`, the notes deleted with it and the `account_deleted` membership suspensions), erase now, and see failed erases.
- **Built in Backoffice Step 4.4:** `GET /api/v1/admin/deletions?status=pending|purged|failed&cursor` (`users.deletion`; account id, requested, erase date, erased, last error code and attempt), `POST /api/v1/admin/users/:id/restore { identityCheck }` (`users.deletion`; `restoreDeletedAccount()`, the code the restore link now uses too; refused once an erase was attempted, after the erase date or once erased; emails `account-restored`; audited `ADMIN_RESTORE_ACCOUNT` with the identity-check note) and `GET /api/v1/admin/users/purged?since=` (`users.read`; ids of erased accounts, for the backoffice's note clean-up). A failed erase (daily job or an admin's) now keeps its error code in `account_deletions.last_error_code` / `last_attempt_at`. Backoffice: People → Deletions (filters, Restore, Erase now with step-up) and a daily job deleting its notes about erased accounts.

### 19. Data exports
- **Found:** Step 9.5.
- **Why:** an export that failed or never arrived ("I didn't get the email"), or a person asking for a second copy the same day.
- **Today:** `data_exports` rows (status, size, files included/left out, `error_code`, `expires_at`); one per person per 24 hours (`requestDataExport()`), built by `buildDataExport(id)` (`server/services/data-export.ts`). Needed: see a person's exports and their status, re-run a failed one, and allow an extra export.
- **Built in Backoffice Step 4.4:** `GET /api/v1/admin/users/:id/exports` (status, size, files included/left out, error code, dates; no links), `POST /api/v1/admin/exports/:id/rerun` (a failed one only, built again as a new export; audited `ADMIN_RERUN_EXPORT`) and `POST /api/v1/admin/users/:id/exports/allow-extra` (a `data_export_allowances` row the next request inside the 24 hours spends; audited `ADMIN_ALLOW_EXTRA_EXPORT`), all `exports.manage`. Backoffice: the person page's Exports tab.

### 20. Two-factor sign-in reset
- **Found:** two-factor sign-in (after Step 10.1).
- **Why:** someone who lost their phone **and** their backup codes can't sign in with their password any more. Support verifies who they are (they write from the account's address; ask for details only the owner would know, e.g. recent workspace titles or their plan and payment date) and then removes two-factor so they can sign in and turn it on again. A locked challenge (too many wrong codes) also lifts by itself after a few minutes.
- **Today:** `users.two_factor_enabled` and the `two_factors` row (encrypted secret and backup codes, `failed_verification_count`, `locked_until`); trusted devices are `verification` rows whose identifier starts with `trust-device-` and whose value is the user id. `POST /api/v1/admin/users/:id/reset-two-factor` (`users.security`, backoffice token, `server/services/two-factor.ts` → `adminResetTwoFactor()`) removes all of it, writes `ADMIN_RESET_TWO_FACTOR` to `audit_logs` and emails the person. Other changes are logged as `TWO_FACTOR_ENABLED`, `TWO_FACTOR_DISABLED` and `TWO_FACTOR_BACKUP_CODES_REGENERATED`. Needed: see whether a person has two-factor on (and whether it is locked right now), reset it with a required note of how identity was checked, and see the history of those audit entries.
- **Built in Backoffice Step 4.1 (state):** `GET /api/v1/admin/users/:id` shows whether two-factor is on and `twoFactorLockedUntil` while repeated wrong codes lock it. The reset with an identity-check note follows in Step 4.2.
- **Built in Backoffice Step 4.2:** `POST /api/v1/admin/users/:id/reset-two-factor` now requires `{ identityCheck }` (10–1,000 characters: how support verified the person), stored in the `ADMIN_RESET_TWO_FACTOR` audit metadata (never sent back to the backoffice). Backoffice: Reset two-factor in the Actions menu (step-up, the identity-check note and a reason).

### 21. Metrics, alerts and error drills
- **Found:** Step 10.2.
- **Why:** the owner needs to see cost against revenue, failures, latency and the sign-up funnel without SQL, see which alerts fired (and silence or acknowledge them), and check monitoring end to end.
- **Today:** (backoffice token since Backoffice Step 2.1: `metrics.read`, `alerts.read`, `alerts.manage`) `GET /api/v1/admin/metrics?from&to` (≤ 92 days, UTC; `server/services/metrics.ts`): generations per day/kind, success rate and failures by provider category, p50/p95 time to first token and total time per model, provider cost per day/kind/plan, revenue per plan and cost-to-revenue, credits burned per plan, searches (surcharge vs provider cost), transcription and read-aloud seconds/cost, review cost, Asks per workspace and depth, notes, refunds (first purchase vs renewal), disputes, webhook failures, funnel, plan-limit hits. `GET /api/v1/admin/alerts?limit` (history from `monitoring_alerts`), `POST /api/v1/admin/alerts/run` (run the checks now), `POST /api/v1/admin/monitoring/test-error` (a deliberate 500 for the Sentry/log drill). Thresholds are code constants (`ALERT_THRESHOLDS` in `server/monitoring/alerts.ts`). Needed: charts for the metrics, the alert list with "acknowledge" (today alerts can't be silenced except by fixing the cause), editable thresholds, a per-person view of `usage_limit_hits`, and a link from an alert to the account it names.
- **Built in Backoffice Step 3.1:** provider price book (`lib/ai/provider-prices.ts`, separate from Klecx's credit catalog; `generationCostUsd()` reads it at the call's timestamp) and permanent per-call cost records (`ai_cost_records`, no foreign keys and no content, written at settlement/release + `record-ai-costs` safety-net job + `scripts/backfill-ai-costs.mjs`).
- **Built in Backoffice Step 3.2:** daily rollup tables (`cost_daily`, `cost_daily_accounts`, `cost_daily_user_breakdown`, `revenue_daily`, `usage_snapshot_daily`, `email_send_daily`), hourly `rollup-costs` job (idempotent recompute of yesterday + today with `?backfill=1` / `?from&to` support), and 7 read-only admin cost & usage snapshot routes (`GET /api/v1/admin/costs/summary|timeseries|breakdown|unit-economics|top-accounts`, `GET /api/v1/admin/users/:id/costs`, `GET /api/v1/admin/usage/snapshot`; `costs.read` / `costs.accounts`, email gated by `users.pii`). Dashboards follow in Step 3.3.
- **Built in Backoffice Step 6.2 (metrics & limit hits):** `GET /api/v1/admin/limit-hits?from&to&userId&kind&cursor&limit` (`metrics.read`, `server/services/admin-limit-hits.ts`: paginated daily `usage_limit_hits` rows and top 20 accounts over `[from, to)`, ≤ 92 days, with `userName`/`userEmail` gated by `users.pii`); Operations → Metrics dashboard in `vyraxity/klecx-backoffice` (charts and tables for every metric in `GET /api/v1/admin/metrics`, per-person limit-hits drill-down, and links to Costs for cost/revenue numbers).
- **Built in Backoffice Step 3.5:** `monitoring_settings` table for editable thresholds (code values in `ALERT_THRESHOLDS` as defaults), four rollup-based cost alert checks in `server/monitoring/alerts.ts` (`cost_daily_spike`, `account_cost_spike`, `plan_margin_negative`, `budget_exceeded`), `GET/PUT /api/v1/admin/monitoring/thresholds` (`alerts.read` / `alerts.manage`, audited `ADMIN_UPDATE_MONITORING_THRESHOLDS`), and `GET/PUT /api/v1/admin/costs/budget` (`costs.read` / `costs.manage`, audited `ADMIN_SET_AI_BUDGET`) for syncing the monthly AI budget from Backoffice Costs → Budgets. The Alerts inbox and threshold editor UI follow in Step 6.3.
- **Built in Backoffice Step 6.3:** acknowledge and snooze (`monitoring_alerts.acknowledged_at` / `acknowledged_by_admin_id` / `ack_note`, `snoozed_until` / `snoozed_by_admin_id` / `snooze_reason`, `cleared_at`), `GET /api/v1/admin/alerts?state&cursor` (open / acknowledged / snoozed / cleared), `POST /api/v1/admin/alerts/:id/acknowledge { note }` and `…/snooze { hours ≤ 72, reason }` (`alerts.manage`, audited); an acknowledged incident or a snoozed key isn't emailed again; the run and the test error are audited. Backoffice: Operations → Alerts (inbox, links to the account or view an alert names, threshold editor, run checks now, send a test error) and the Overview's open-alerts card. Still open here: charts for the metrics (Step 6.2) and the per-person limit hits.

### 22. Background jobs
- **Found:** Step 10.3.
- **Why:** the housekeeping jobs (crash recovery, email retries, file clean-up, erasing deleted accounts and workspaces, credit periods, member limits, billing reconcile) run on a schedule; an admin needs to see when each last ran and what it did, why one failed, and run one now (after a fix, or before the next schedule).
- **Today:** `job_runs` (one row per run: job, status, start/end, counts, error code; 30 days) and `job_locks` (the lease of a running job). A job runs now with `POST /api/cron/<job>` and `Authorization: Bearer <CRON_SECRET>`, or from GitHub (Actions → cron → Run workflow, a whole group). Failed, unfinished and overdue jobs raise alerts (`job_failed`, `job_stuck`, `job_overdue`). Needed: a jobs page (last run per job, history, "run now" through an admin route that calls `runJob()` instead of the cron secret), and the error details (today: the logs, by job name).
- **Built in Backoffice Step 6.4 (2026-12-17):** `GET /api/v1/admin/jobs` (`jobs.read`: each job's group, last run with its counts and error code, last success, lease, state `running|stuck|failed|overdue|never_run|ok`), `GET /api/v1/admin/jobs/:job/runs?cursor` (`jobs.read`) and `POST /api/v1/admin/jobs/:job/run` (`jobs.run`: `runJob()` under the lease, no cron secret; `purge-deleted` / `delete-accounts` need `{ confirm: "<job>" }`; audited `ADMIN_RUN_JOB`). The backoffice's Operations → Jobs shows the table with overdue/failed highlighted, each job's history and "Run now" (confirmation, and step-up plus the typed job name for the two erasing jobs); the Overview has a "failed jobs" card. Error details stay an error code (the logs keep the rest, by job name).

### 23. Subscriptions out of step with Creem
- **Found:** Step 10.3.
- **Why:** the daily `reconcile-billing` job compares every live subscription with Creem (`GET /v1/subscriptions`) to catch missed webhooks. It only **detects**: a wrong guess would grant or take credits. Each drift is logged (`billing drift`, with our subscription id, both statuses and the reason: `status`, `scheduled_cancel`, `cancel_flag`, `period_end`, `missing_at_provider`) and raises the `billing_drift` alert.
- **Today:** the admin reads the log line, checks the subscription in Creem's dashboard and fixes it: usually by having Creem resend the missed webhook (the state machine applies it), otherwise a database edit of `subscriptions`. Needed: a drift list (local vs Creem side by side), "re-sync from Creem" that runs the matching state-machine transition, and credits adjustments (§3) when a payment was missed.
- **Built in Backoffice Step 5.5 (2026-12-17):** `reconcile-billing` also writes `billing_drifts` (one open row per subscription; closed as `cleared` when a later run finds it in step; new reason `plan`). `GET /api/v1/admin/billing-drifts` (`billing.read`), `POST /api/v1/admin/billing-drifts/:id/resync` (reads Creem, runs the matching webhook transition through `applyBillingEvent()`, never grants credits) and `…/dismiss { reason }` (`billing.manage`), audited `ADMIN_RESYNC_BILLING_DRIFT` / `ADMIN_DISMISS_BILLING_DRIFT`. The backoffice's Billing → Drift shows both sides with Re-sync, Dismiss and a link to adjust credits (§3).

### 25. Feature switches and the AI kill switch
- **Found:** Step 10.6.
- **Why:** during an incident (provider outage, a cost spike, spam invitations, a wave of fake sign-ups, a payment problem) an admin must pause a feature at once, see what is paused and why, and resume it, without a redeploy or a database edit.
- **Today:** built in this app (`features.read` / `features.manage`, backoffice token since Backoffice Step 2.1; every change in `audit_logs` as `FEATURE_PAUSED` / `FEATURE_RESUMED` with `target_id` = the key): `GET /api/v1/admin/features` (every switch: `enabled`, `disabledByEnv`, `paused { reason, since, byUserId, byAdminId }`), `GET /api/v1/admin/features/history?key&limit&cursor` (allow-listed pause/resume history from `audit_logs`) and `PUT /api/v1/admin/features/:key { enabled, reason? }` (`server/flags.ts`); keys and effects in `docs/feature-flags.md`.
- **Built in Backoffice Step 6.1:** read-only history route `GET /api/v1/admin/features/history` added here; Operations → Feature switches page (all switches, pause/resume with required reason, step-up and typed confirmation for `ai` and `signups`, switch history) and cached paused-switch top-bar banner built in `vyraxity/klecx-backoffice`. Links to it from cost and provider alerts come with the alert screens (Backoffice Steps 3.5 / 6.3).
- **Image generation switch (2026-12-16):** the build-time `NEXT_PUBLIC_IMAGE_GENERATION_ENABLED` became the switch `imageGeneration`, **off by default**: `PUT /api/v1/admin/features/imageGeneration { enabled: true }` turns it on (a `feature_flags` row with `enabled = true`), `{ enabled: false }` turns it back off. `GET /api/v1/admin/features` adds `defaultEnabled` and `turnedOn { reason, since, byUserId, byAdminId }`. The backoffice shows it with Turn on / Turn off (turning on needs step-up and "turn on images").
