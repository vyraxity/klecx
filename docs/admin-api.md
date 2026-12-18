# Admin API (`/api/v1/admin/*`)

Built in Backoffice Step 2.1 (`Klecx_Backoffice_Implementation_Guide.md` in `vyraxity/klecx-backoffice`, sections A2–A4). The **Klecx Backoffice** is a separate app with its own database. It never reads Klecx's database: every admin screen and action calls these routes, which run Klecx's own services.

## Authentication

Every call carries a token the backoffice signs **for that request**:

```
Authorization: Backoffice <jwt>
Idempotency-Key: <one per form submission>   (writes)
```

The JWT (EdDSA / Ed25519, header `kid`) holds:

| Claim | Meaning |
| --- | --- |
| `iss` | `klecx-backoffice` |
| `aud` | the Klecx environment: `klecx-local`, `klecx-preview` or `klecx-production` (`BACKOFFICE_AUDIENCE`) |
| `sub`, `email` | the backoffice admin's id and email (written to `audit_logs`) |
| `perms` | the admin's permissions at that moment (computed from their roles) |
| `iat`, `exp` | at most 60 s apart; ±30 s clock skew accepted |
| `jti` | random id, refused if seen in the last 120 s (Upstash Redis `admin:jti:<jti>`; in memory locally and in tests; fails closed when Redis errors) |
| `htm`, `htu` | the HTTP method and the path + query string, exactly as requested |
| `bh` | base64url SHA-256 of the body exactly as sent; **required for every method but GET/HEAD** (the hash of `""` when there is no body) |
| `rid` | the backoffice request id: logged by both apps and stored in the audit row |
| `reason` | optional, the admin's reason, stored in the audit row |
| `ipSubject`, `approvalId` | optional (Backoffice Step 4.1): an approved, unexpired IP reveal of the Klecx user `ipSubject`, approved in the backoffice as `approvalId`. Added by the backoffice only while that approval is valid (1 hour); only `GET /api/v1/admin/users/:id/sign-in-ips` reads them, and only for `:id` = `ipSubject` |
| `credits` | optional (Backoffice Step 5.2): `{ limit, dailyLimit, approvedDelta? }`, the admin's credit-adjustment limits from their backoffice roles (credits per adjustment and per UTC day; `null` = none without approval) and, with `approvalId`, the exact `delta` a second staff member approved. Only `POST /api/v1/admin/users/:id/credits/adjust` reads it |

`server/http/admin-token.ts` verifies all of it; `server/testing/admin-token.ts` signs test tokens the same way the backoffice does.

Admin routes accept **only** this token: no cookie session, so no origin check and no CSRF. **Exception until Backoffice Step 7.2:** outside production (`NODE_ENV !== "production"`) a request **without** a `Backoffice` token may use a normal Klecx session cookie of an account with `User.role = ADMIN` (every permission, same-origin only). In production that path is closed: no token → 401.

## Errors

| Status | Code | When |
| --- | --- | --- |
| 401 | `admin_token_invalid` | no token, or any check above failed (the reason is only logged: `admin token refused`, `failure`), or the keys/audience aren't configured |
| 403 | `admin_permission_missing` | valid token without the route's permission (`details.permission`) |
| 401 / 403 | `unauthorized` / `forbidden` | dev cookie path only: signed out / not `role = ADMIN` |
| 429 | `rate_limited` | more than 300 calls a minute by one admin (`admin:default`) |

Other errors are the services' own (`{ error: { code, message, details?, requestId } }`).

## Permissions

The strings are the backoffice's catalog (guide A3), copied in `lib/admin/permissions.ts`. The backoffice's contract test fails if a route here names one its catalog doesn't have, so a new permission is added **there first**.

## Routes

`server/admin/routes.ts` lists every route with its permission; `GET /api/v1/admin/meta` returns that list.

| Method and path | Permission | Service |
| --- | --- | --- |
| `GET /api/v1/admin/meta` | any valid token | environment (`BACKOFFICE_AUDIENCE`), version (`VERCEL_GIT_COMMIT_SHA`), permissions, routes |
| `GET /api/v1/admin/users/search?q=` | `users.read` | `searchUsers()` (exact id, email, username with or without `@`, Creem customer or subscription id; email prefix ≥ 3 characters only with `users.pii`; ≤ 20; email masked `j•••@g•••.com` and username null without `users.pii`; `matchedBy`) |
| `GET /api/v1/admin/users/reserved-username-conflicts` | `users.read` | `listReservedUsernameConflicts()` (Backoffice Step 4.2: live accounts whose username or display username is in `RESERVED_FOR_GROUP_MENTIONS`; id, username, the reserved word, created; ≤ 500) |
| `GET /api/v1/admin/users/purged?since&cursor` | `users.read` | `listPurgedUsers()` (Backoffice Step 4.4: ids and erase times of accounts erased at or after `since`, oldest first, 500 a page) |
| `GET /api/v1/admin/users/:id` | `users.read` | `getAdminUser()` (account, state incl. `usernameChangeCount`, sign-in methods with `users.pii`, subscription summary, effective plan, credits, counts, collaborator grace, last 10 audit rows) |
| `GET /api/v1/admin/users/:id/audit?cursor&limit` | `users.read` | `listUserAudit()` (rows the person wrote or that target them, newest first, 50 a page; metadata reduced to `…Id` values and, on admin rows, the reason) |
| `GET /api/v1/admin/users/:id/sign-in-ips` | `users.ip.request` + `ipSubject` = `:id` | `listSignInIps()` (sessions' IP, browser, created, last active, 50 newest; 403 `ip_reveal_not_approved` without the reveal; audited `ADMIN_VIEWED_IPS` with the approval id; never on the dev cookie path) |
| `POST /api/v1/admin/users/:id/suspend` `{ reason, freezeCredits? }` | `users.moderate` | `suspendUser()` |
| `POST /api/v1/admin/users/:id/unsuspend` | `users.moderate` | `unsuspendUser()` |
| `POST /api/v1/admin/users/:id/freeze-credits` `{ reason }` | `users.moderate` | `freezeCredits()` |
| `POST /api/v1/admin/users/:id/unfreeze-credits` | `users.moderate` | `unfreezeCredits()` |
| `POST /api/v1/admin/users/:id/reset-two-factor` `{ identityCheck }` | `users.security` | `adminResetTwoFactor()` (`identityCheck`: how support verified the person, 10–1,000 characters, kept in the audit metadata; Backoffice Step 4.2) |
| `POST /api/v1/admin/users/:id/purge-deleted` `{ force? }` | `users.erase` | `adminPurgeDeletedAccount()` |
| `POST /api/v1/admin/users/:id/reset-username-limit` | `users.profile` | `resetUsernameLimit()` |
| `POST /api/v1/admin/users/:id/revoke-sessions` | `users.security` | `adminRevokeSessions()` (Backoffice Step 4.2: ends every session; `{ revoked }`; audited `ADMIN_REVOKE_SESSIONS`) |
| `POST /api/v1/admin/users/:id/rename-username` `{ username }` | `users.profile` | `adminRenameUsername()` (Backoffice Step 4.2: `validateUsernameFormat()` incl. reserved names → 400 `invalid_username`; 409 `username_taken` / `same_username` / `account_deleted`; change counter untouched; emails `username-changed`; audited `ADMIN_RENAME_USERNAME`) |
| `POST /api/v1/admin/users/:id/change-email` `{ newEmail, identityCheck }` | `users.security` | `adminChangeEmail()` (Backoffice Step 4.3: refuses the same (422 `same_email`), throwaway (422 `DISPOSABLE_EMAIL`) and taken (409 `email_in_use`) addresses; sets it verified, revokes every session, emails the old address (new one masked) and the new one; audited `ADMIN_CHANGE_EMAIL`) |
| `POST /api/v1/admin/users/:id/send-password-link` | `users.security` | `adminSendPasswordLink()` (Better Auth reset token, Better Auth's expiry (1 h), page `/auth/reset-password`; creates the password on an account that has none; 502 `email_failed` leaves no usable link; audited `ADMIN_SEND_PASSWORD_LINK`) |
| `DELETE /api/v1/admin/users/:id/sign-in-methods/:provider` `{ identityCheck, sendPasswordLink? }` | `users.security` | `adminRemoveSignInMethod()` (`google` \| `github` \| `credential`; the last method only with `sendPasswordLink: true` (else 409 `last_sign_in_method`), the link goes out first; revokes every session; audited `ADMIN_REMOVE_SIGN_IN_METHOD`) |
| `GET /api/v1/admin/support-tickets?status&topic&userId&order&cursor&limit` | `support.read` | `listAdminSupportTickets()` (Backoffice Step 4.5: oldest first unless `order=newest`, 50 a page (≤ 100), `counts` per status for the same topic/person; no message text; the email the person typed only with `users.pii`, else masked) |
| `GET /api/v1/admin/support-tickets/:id` | `support.read` | `getAdminSupportTicket()` (Backoffice Step 4.5: the message, the support form's known diagnostics only, screenshots as signed links valid **10 minutes**, the person's effective plan and subscription status, and for `billing` requests today's refund check `getRefundEligibility()`) |
| `PATCH /api/v1/admin/support-tickets/:id` `{ status }` | `support.manage` | `setAdminSupportTicketStatus()` (Backoffice Step 4.5: `OPEN` \| `IN_PROGRESS` \| `RESOLVED` \| `CLOSED`; the person sees it in Settings → Support; same status → `changed: false`, nothing written; a change meanwhile → 409 `ticket_changed`; audited `ADMIN_SET_TICKET_STATUS` with `ticketId`, `previousStatus`, `status`, `target_id` = the person or null for a signed-out request) |
| `GET /api/v1/admin/users/:id/subscription` | `billing.read` | `getAdminUserSubscription()` (Backoffice Step 5.1: status, plan, interval, effective plan, period, cancel at period end, both Creem ids, last event, `actions` (what `billing.manage` can do now), credits summary, refund check `getRefundEligibility()` with the policy's numbers, the last 20 refund approvals, each plan's allowance and collaborator limit for the change-plan preview; read-only, no lazy grant) |
| `GET /api/v1/admin/subscriptions?status&cursor&limit` | `billing.read` | `listAdminSubscriptions()` (Backoffice Step 5.1: newest change first, 50 a page (≤ 100), `total`; a disputed one carries `disputedAt`, the newest `dispute.created` of that person. Billing → Disputes reads `status=DISPUTED`) |
| `POST /api/v1/admin/subscriptions/:id/cancel` `{ when: "period_end" \| "now" }` | `billing.manage` | `cancelAdminSubscription()` (Backoffice Step 5.1, `:id` = our `Subscription.id`: `period_end` = the person's own `cancelSubscription()` (Creem schedules it, they are told); `now` = `cancelSubscriptionNow()`: Creem cancels immediately, status CANCELED here (a DISPUTED one stays DISPUTED), collaborator limits follow, "ended" notice with the webhook's dedupe key. 409 `not_cancellable` / `subscription_ended`; audited `ADMIN_CANCEL_SUBSCRIPTION`) |
| `POST /api/v1/admin/subscriptions/:id/change-plan` `{ plan, interval, proration, creditsAction }` | `billing.manage` | `changeSubscriptionPlanBySupport()` (Backoffice Step 5.1: up **or down**; `proration` `charge_immediately` \| `charge_next_invoice` \| `none` = Creem's `update_behavior` `proration-charge-immediately` \| `proration-charge` \| `proration-none`; our row and the allowance plan change at once; `creditsAction` `none` \| `set_to_plan` (plan balance = the new plan's allowance) \| `{ adjust: n }` (±5,000 at most; larger = a credit adjustment with four eyes) through `adjust()`, ledger `ADJUST` `admin_plan_change:<from>-<to>`; if the credits can't be written the change stands and `creditsError` says why. 409 `subscription_not_active` / `cancel_scheduled` / `same_plan`; audited `ADMIN_CHANGE_PLAN`) |
| `POST /api/v1/admin/subscriptions/:id/clear-dispute` `{ status: "ACTIVE" \| "CANCELED" \| "EXPIRED" }` | `billing.manage` | `clearDispute()` (Backoffice Step 5.1, `ADMIN_CONSOLE.md` §1: only from DISPUTED (409 `not_disputed`), under the webhooks' user-row lock; lifts `billing_frozen`; collaborator limits follow the plan; credits that expired meanwhile are a credit adjustment; audited `ADMIN_CLEAR_DISPUTE`) |
| `GET /api/v1/admin/billing-drifts?state=open\|resolved&cursor&limit` | `billing.read` | `listAdminBillingDrifts()` (Backoffice Step 5.5, `ADMIN_CONSOLE.md` §23: the subscriptions `reconcile-billing` found out of step, open (default, newest first) or resolved (newest resolution first), 50 a page (≤ 100), `counts`; each with `reasons`, our side and the provider's as the job saw them, our row `current`ly, the resolution and what can be done) |
| `POST /api/v1/admin/billing-drifts/:id/resync` | `billing.manage` | `resyncBillingDrift()` (Backoffice Step 5.5: reads the subscription from Creem now and runs the webhook transition its status matches (`subscription.update` for active / scheduled cancel / trialing, `subscription.past_due`, `subscription.paused`, `subscription.canceled`, `subscription.expired`) through `applyBillingEvent()`, then its effects (notices, collaborator limits). **Never grants credits.** DISPUTED stays. Closes the drift (`resynced`) when nothing differs any more, else keeps it open (`remainingReasons`). 409 `drift_resolved` / `missing_at_provider` / `unknown_provider_status` / `subscription_replaced`, 503 `billing_unavailable`; reason required; audited `ADMIN_RESYNC_BILLING_DRIFT`) |
| `POST /api/v1/admin/billing-drifts/:id/dismiss` `{ reason }` | `billing.manage` | `dismissBillingDrift()` (Backoffice Step 5.5: closes the drift (`dismissed`, reason 3–500), changes nothing else; 409 `drift_resolved`; audited `ADMIN_DISMISS_BILLING_DRIFT`) |
| `POST /api/v1/admin/refund-approvals` `{ subscriptionId, amountCents, note }` | `billing.manage` | `recordRefundApproval()` (Backoffice Step 5.1, `ADMIN_CONSOLE.md` §6: an `audit_logs` row `ADMIN_REFUND_APPROVED` on the person with the amount, note and the refund check at that moment; the refund itself is issued in Creem's dashboard and its `refund.created` webhook does the rest) |
| `GET /api/v1/admin/billing-events?attention&status&type&reason&userId&cursor&limit` | `billing.read` | `listAdminBillingEvents()` (Backoffice Step 5.3, `ADMIN_CONSOLE.md` §4: newest first, 50 a page (≤ 100); `attention=1` = FAILED, IGNORED for a reason in `attentionReasons` (`user_not_found`, `unknown_product`, `other_subscription`, `refund_without_grant`, `refunded_before_paid`, `malformed_refund`) or RECEIVED for over 10 minutes; `reason` = IGNORED's code, `error` = FAILED's message; the ids the payload carries (`requestId`, customer, subscription, transaction); `attentionCount` whatever the filter; `types` for the filter) |
| `GET /api/v1/admin/billing-events/:id` | `billing.read` | `getAdminBillingEvent()` (Backoffice Step 5.3: the event, the stored **payload** with every `*email*` masked and a customer's name/phone and every `*address*` hidden unless `users.pii` (`redactBillingPayload()`), the checkout its `request_id` names, for an unmatched event the accounts whose email equals the buyer's (a suggestion, ≤ 3) and the last 20 re-runs) |
| `POST /api/v1/admin/billing-events/:id/rerun` `{ userId? }` | `billing.manage` | `rerunAdminBillingEvent()` (Backoffice Step 5.3: parses the stored payload (`BillingProvider.parseStoredEvent()`) and runs `applyBillingEvent()` in a transaction that locks the event row, like the webhook: a payment is granted once (`creem:paid:<transaction id>`), stale events don't change the subscription, DISPUTED stays; effects run after the commit **without** the billing-inbox alert email. 409 `event_already_processed` (PROCESSED events are never re-run); `userId` only for an IGNORED `user_not_found` event (409 `event_already_matched`; 404 unknown, 409 `account_deleted`) and only used when the event's own ids still find nobody. A handler failure marks the event FAILED and is answered (`status: "FAILED"`). Same `Idempotency-Key` → the first answer with `repeated: true`. Audited `ADMIN_RERUN_BILLING_EVENT` on the person (else on the event id) with statuses, reasons and `forUserId`) |
| `GET /api/v1/admin/users/:id/checkouts` | `billing.read` | `getAdminUserCheckouts()` (Backoffice Step 5.3, `ADMIN_CONSOLE.md` §13: the person's last 50 checkouts with the consent version, the events that carry each checkout's id and a `state` (`active` an activating event was applied, `needs_attention`, `received`, `pending` no event for < 24 h, `no_payment`), plus `unmatchedEvents`: `user_not_found` events whose buyer email equals the person's) |
| `GET /api/v1/admin/deletions?status&cursor` | `users.deletion` | `listDeletions()` (Backoffice Step 4.4: `pending` / `purged` / `failed`; account id, requested, erase date, erased, `lastErrorCode`, `lastAttemptAt`; 50 a page, newest request first) |
| `POST /api/v1/admin/users/:id/restore` `{ identityCheck }` | `users.deletion` | `adminRestoreAccount()` (Backoffice Step 4.4: what the restore link does; 409 `account_purged` / `purge_started` / `restore_window_over`, 404 when not deleted; emails `account-restored`; audited `ADMIN_RESTORE_ACCOUNT` with `identityCheck`) |
| `GET /api/v1/admin/users/:id/exports` | `exports.manage` | `listUserExports()` (Backoffice Step 4.4: last 20 exports with status, size, files included/left out, `errorCode` (`build_stale` for a build cut off), dates; `nextAllowedAt`; `extraAllowed`; no links) |
| `POST /api/v1/admin/users/:id/exports/allow-extra` | `exports.manage` | `adminAllowExtraExport()` (Backoffice Step 4.4: the next request inside the 24-hour limit goes through once; 409 `account_deleted`; audited `ADMIN_ALLOW_EXTRA_EXPORT`) |
| `POST /api/v1/admin/exports/:id/rerun` | `exports.manage` | `adminRerunExport()` (Backoffice Step 4.4: a failed export only (409 `export_not_failed`), built again as a new export in the background; the person gets the usual email; audited `ADMIN_RERUN_EXPORT`) |
| `GET /api/v1/admin/blocked-domains` | `signups.manage` | `listBlockedDomains()` (Backoffice Step 4.7: all admin-blocked domains from `blocked_email_domains`, live DB read, plus the sorted built-in `DISPOSABLE_EMAIL_DOMAINS` list) |
| `POST /api/v1/admin/blocked-domains` `{ domain, reason }` | `signups.manage` | `addBlockedDomain()` (Backoffice Step 4.7: normalizes and validates the domain → 400 `invalid_domain`; 409 `domain_already_built_in` / `domain_already_blocked`, also when a parent domain is already blocked; a retry with the same `Idempotency-Key` answers the first result; invalidates this instance's 60 s cache; audited `ADMIN_ADD_BLOCKED_DOMAIN`) |
| `DELETE /api/v1/admin/blocked-domains` `{ domain }` | `signups.manage` | `removeBlockedDomain()` (Backoffice Step 4.7: 409 `domain_built_in`, 404 `domain_not_found` (except a retry with the same `Idempotency-Key`, which answers the first result); invalidates this instance's 60 s cache; audited `ADMIN_REMOVE_BLOCKED_DOMAIN` with the token's reason) |
| `GET /api/v1/admin/member-limit-graces?state&cursor&limit` | `users.read` | `listMemberLimitGraces()` (Backoffice Step 4.6: `active` / `enforced` / all; owner email/name only with `users.pii`, effective plan, collaborators vs limit, grace end, plan-limit suspended member count, counts per state; active soonest-ending first, enforced newest first) |
| `POST /api/v1/admin/users/:id/member-limit-grace/extend` `{ days, reason? }` | `collaborators.manage` | `adminExtendMemberLimitGrace()` (Backoffice Step 4.6: `extendGrace()`, 1–30 days; 409 `grace_already_enforced` / `account_deleted`, 409 `grace_changed` when the daily job enforced or another admin changed it meanwhile (conditional update), 404 when no grace; a retry with the same `Idempotency-Key` answers the first result without adding the days again; audited `ADMIN_EXTEND_MEMBER_LIMIT_GRACE`) |
| `POST /api/v1/admin/users/:id/member-limit-grace/restore` `{ reason? }` | `collaborators.manage` | `adminRestoreMemberLimit()` (Backoffice Step 4.6: `restoreWithinLimit()`, restores plan-limit suspended members within the owner's current plan limit and clears the grace row; 409 `grace_active` while the grace still runs and the owner is still over their current limit (extend instead), 409 `account_deleted`, 404 when no grace and no suspended members; audited `ADMIN_RESTORE_MEMBER_LIMIT`) |
| `GET /api/v1/admin/features` | `features.read` | `listFeatureFlags()` |
| `GET /api/v1/admin/features/history?key&limit&cursor` | `features.read` | `listFeatureFlagHistory()` (`FEATURE_PAUSED` / `FEATURE_RESUMED` history from `audit_logs`) |
| `PUT /api/v1/admin/features/:key` `{ enabled, reason? }` | `features.manage` | `setFeatureFlag()` |
| `GET /api/v1/admin/jobs` | `jobs.read` | `listAdminJobs()` (Backoffice Step 6.4: every job of `lib/jobs/schedules.ts` with group, interval, `erasesData`, last run, last success, failed runs in 24 h, lease end, when it turns overdue and a `state`; see "Background jobs" below) |
| `GET /api/v1/admin/jobs/:job/runs?cursor&limit` | `jobs.read` | `listAdminJobRuns()` (newest first, 30 per page, ≤ 100; `job_runs` keeps 30 days; 404 for an unknown job) |
| `POST /api/v1/admin/jobs/:job/run` `{ confirm? }` | `jobs.run` | `runAdminJob()` (Backoffice Step 6.4: `runJob()` under the job's lease, recorded in `job_runs` like a scheduled run; token `reason` required (400 `reason_required`); `purge-deleted` / `delete-accounts` need `confirm` = the job's name (400 `confirmation_required`); a retry with the same `Idempotency-Key` answers the first run with `replayed: true`; audited `ADMIN_RUN_JOB` with the counts) |
| `GET /api/v1/admin/alerts?state&cursor&limit` | `alerts.read` | `listAdminAlerts()` (Backoffice Step 6.3: `state` = `open` (default) \| `acknowledged` \| `snoozed` \| `cleared`, last seen first, `counts` per state; `{ items, nextCursor, counts }`) |
| `POST /api/v1/admin/alerts/run` | `alerts.manage` | `runAlertChecksAsAdmin()` (`runAlertChecks()`, audited `ADMIN_RUN_ALERT_CHECKS`) |
| `POST /api/v1/admin/alerts/:id/acknowledge` `{ note }` | `alerts.manage` | `acknowledgeAlert()` (Backoffice Step 6.3: no more emails for this incident; 409 `alert_cleared` once it stopped firing, `changed: false` if already acknowledged; audited `ADMIN_ACKNOWLEDGE_ALERT`) |
| `POST /api/v1/admin/alerts/:id/snooze` `{ hours ≤ 72, reason }` | `alerts.manage` | `snoozeAlert()` (Backoffice Step 6.3: not emailed until it ends, replaces an earlier snooze; audited `ADMIN_SNOOZE_ALERT`) |
| `GET /api/v1/admin/metrics?from&to` | `metrics.read` | `getBusinessMetrics()` |
| `GET /api/v1/admin/limit-hits?from&to&userId&kind&cursor&limit` | `metrics.read` | `listAdminLimitHits()` (Backoffice Step 6.2, `ADMIN_CONSOLE.md` §21: daily `usage_limit_hits` rows and top 20 accounts in `[from, to)`, ≤ 92 days, filtered by `userId` and/or `kind`; person name and unmasked email gated by `users.pii`) |
| `POST /api/v1/admin/monitoring/test-error` | `alerts.manage` | `throwTestError()`: audited `ADMIN_MONITORING_TEST_ERROR`, then throws on purpose (Sentry drill) |
| `GET /api/v1/admin/costs/summary?from&to` | `costs.read` | `getAdminCostSummary()` (totals vs previous period, revenue/refunds/breakage, search free tier) |
| `GET /api/v1/admin/costs/timeseries?from&to&groupBy` | `costs.read` | `getAdminCostTimeseries()` (`groupBy`: `none` \| `kind` \| `model` \| `plan`) |
| `GET /api/v1/admin/costs/breakdown?from&to&by` | `costs.read` | `getAdminCostBreakdown()` (`by`: `kind` \| `model` \| `plan`; per-call, per-1k output tokens, margin %) |
| `GET /api/v1/admin/costs/unit-economics?from&to` | `costs.read` | `getAdminCostUnitEconomics()` (per plan and interval: paying accounts, revenue/account, mean/median/p95 cost, margin/account, accounts over payment count) |
| `GET /api/v1/admin/costs/top-accounts?from&to&limit` | `costs.accounts` | `getAdminTopAccounts()` (by provider cost; `email` populated only when token also holds `users.pii`) |
| `GET /api/v1/admin/users/:id/costs?from&to` | `costs.accounts` | `getAdminUserCosts()` (daily, by kind and model, paid by user vs spent in other people's workspaces; no workspace ids) |
| `GET /api/v1/admin/users/:id/credits` | `credits.read` | `getAdminUserCredits()` (Backoffice Step 5.2: balance plan/top-up/total, frozen, effective plan, current allowance (plan, credits, key, since), the next grant **previewed** with `decideGrant()` and explained in plain English (nothing is granted), the last 20 grants/expiries/refunds/adjustments with their reason codes) |
| `GET /api/v1/admin/users/:id/credit-history?cursor&type&limit` | `credits.read` | `listCreditHistory()` for that person (Backoffice Step 5.2): the person's own lines without workspace ids, titles or names; `limit` ≤ 5,000 so the backoffice builds its CSV from one call (instead of the guide's `format=csv`) |
| `GET /api/v1/admin/users/:id/usage/summary?period` | `credits.read` | `getUsageSummary(…, { readOnly: true })` (Backoffice Step 5.2: no lazy grant; `byKind` as a list of `{ kind, credits }`) |
| `GET /api/v1/admin/users/:id/usage/timeseries?from&to` | `credits.read` | `getUsageTimeseries()` (UTC days, default the last 30, ≤ 366) |
| `GET /api/v1/admin/users/:id/usage/by-member?period` | `credits.read` | `getUsageByMember()` (user ids always; name and username only with `users.pii`) |
| `POST /api/v1/admin/users/:id/credits/adjust` `{ delta, reason, category }` | `credits.adjust` | `adminAdjustCredits()` (Backoffice Step 5.2; see "Credit adjustments" below) |
| `GET /api/v1/admin/usage/snapshot?from&to` | `costs.read` | `getAdminUsageSnapshot()` (daily storage bytes per kind, read-aloud cache totals, emails sent, active & paying accounts; `captured: false` with storage and paying counts `null` for a day first rolled up after it ended, since those are only read live) |
| `GET /api/v1/admin/speech-cache?key&voice&model&cursor&limit` | `speech.manage` | `listAdminSpeechCache()` (Backoffice Step 6.5, `ADMIN_CONSOLE.md` §17: newest `lastUsedAt` first, 50 a page (≤ 100), filters by `key` exact/prefix, `voice` id or `"Voice N"` label, and `model`, plus live `totals` (`entries`, `bytes`, `seconds`); never any text) |
| `DELETE /api/v1/admin/speech-cache/:key` | `speech.manage` | `deleteAdminSpeechCache()` (Backoffice Step 6.5: deletes the private MP3 from storage **first**, then the `speech_cache` row, so a storage failure leaves the row to retry and the next play regenerates it; token `reason` required; idempotent replay via `Idempotency-Key`; audited `ADMIN_DELETE_SPEECH_CACHE`) |

## Cost rollups and Creem revenue payload (Backoffice Step 3.2)

All `/api/v1/admin/costs/*`, `/api/v1/admin/users/:id/costs`, and `/api/v1/admin/usage/snapshot` routes read **only** the pre-aggregated daily tables (`cost_daily`, `cost_daily_accounts`, `cost_daily_user_breakdown`, `revenue_daily`, `usage_snapshot_daily`) with inclusive UTC calendar day ranges (`from`/`to` as `YYYY-MM-DD`, default last 30 days, at most 366 days). Money values are integer **micro-USD** (`1 USD = 1,000,000`), summed as `BIGINT`. The hourly `rollup-costs` job recomputes yesterday and today idempotently (supports `?backfill=1` or `?from=YYYY-MM-DD&to=YYYY-MM-DD` on `/api/cron/rollup-costs`).

**Creem webhook findings** (verified against `docs.creem.io/code/webhooks.md` and `docs.creem.io/api-reference/endpoint/get-transaction.md` on 2026-12-11):

- **Payment fee field:** **None.** Creem's `subscription.paid` (`last_transaction`), `refund.created`, `dispute.created`, and `GET /v1/transactions` (`TransactionEntity`) do not include a processing-fee field. `revenue_daily.fee_micro_usd` (and `providerFeeMicroUsd` in `/costs/summary`) is therefore `null` unless Creem later adds `fee_amount`/`fee`; the backoffice computes payment fees from its configured Creem rate (`3.9 % + $0.40` per payment, Step 3.4).
- **Does `amount_paid` include tax?** **Yes.** On `subscription.paid`, `last_transaction.amount` is the pre-tax price before discount, `last_transaction.tax_amount` is the VAT/sales tax collected by Creem as Merchant of Record, and `last_transaction.amount_paid` is the total charged to the buyer (for example `amount: 1000`, `tax_amount: 210`, `amount_paid: 1210`). `revenue_daily.gross_revenue_micro_usd` strips tax (`max(0, amount_paid - tax_amount)`), and `refunds_micro_usd` / `disputes_micro_usd` strip tax proportionally when `transaction.tax_amount` is present; tax collected is stored separately in `tax_micro_usd` / `refund_tax_micro_usd`. Duplicate manual webhook resends are deduplicated by Creem transaction / refund / dispute id.

## Credit adjustments (Backoffice Step 5.2)

`POST /api/v1/admin/users/:id/credits/adjust { delta, reason, category }` runs `adjust()` (`server/services/credits.ts`): a positive `delta` goes to the **top-up** balance (never expires, valued $0 in the cost reports, guide A5), a negative one takes plan credits first, then top-up, and is refused with 409 `insufficient_balance` (`details.balance`) rather than going below 0. `category` is `lost_payment` | `outage_compensation` | `support_gesture` | `correction` | `other`; the ledger row's reason is `admin_adjust:<category>` (the person's history shows "Adjustment"), the admin's own reason stays in `audit_logs`. The `ADMIN_ADJUST_CREDITS` audit row (delta, category, reason, ledger id, approval id, the limits) is written **in the same transaction** as the ledger row. Deleted accounts: 409 `account_deleted`.

- **Idempotency:** the `Idempotency-Key` header is required (400 `idempotency_key_required`); the ledger key is `admin:adjust:<adminId>:<key>`, or `admin:approval:<approvalId>` for an approved one, so an approval can only ever change the balance once. A replay answers the first result with `replayed: true`.
- **Four eyes (guide A3), checked again here:** without an approval in the token, an adjustment larger than the token's `credits.limit`, larger than 5,000 (`CREDIT_ADJUST_HARD_LIMIT`), or that would take this admin's unapproved adjustments today (UTC, both directions, read from `audit_logs`) above `credits.dailyLimit`, is refused with 403 `approval_required` (`details`: `limit`, `dailyLimit`, `usedToday`, `hardLimit`, `reason` = `over_limit` | `over_daily_limit`). A token without the `credits` claim may adjust nothing. With `approvalId` + `credits.approvedDelta`, only that exact `delta` runs (else 403 `approval_mismatch`). The dev-cookie path may adjust up to 5,000 per call.

## Privacy

Admins manage accounts and money, not content (guide A4). Every admin route declares `response:`, a zod **allow-list** in `lib/schemas/admin/responses.ts`; `route()` parses the handler's result with it, so unlisted keys never leave Klecx. `__tests__/step-bo-2-1-admin-dto-privacy.test.ts` fails when a schema or a real answer contains a forbidden key (`title`, `content`, `text`, `prompt`, `body`, `markdown`, `token`, `secret`, `answer`, `transcript`, …) that its `ALLOWED` map doesn't name with a reason. Admin answers are English and skip the deleted-user name translation.

## Cost alerts, thresholds and AI budget (Backoffice Step 3.5)

- `GET /api/v1/admin/monitoring/thresholds` (`alerts.read`) and `PUT /api/v1/admin/monitoring/thresholds` (`alerts.manage`, audited `ADMIN_UPDATE_MONITORING_THRESHOLDS`): reads and updates editable alert thresholds stored one key per row in `monitoring_settings`, merged over the code defaults in `ALERT_THRESHOLDS`.
- `GET /api/v1/admin/costs/budget` (`costs.read`) and `PUT /api/v1/admin/costs/budget` (`costs.manage`, audited `ADMIN_SET_AI_BUDGET`): reads and sets `monthlyAiBudgetMicroUsd` (integer micro-USD or `null` to clear) in `monitoring_settings`, so Finance staff (`costs.manage` without `alerts.manage`) can sync the AI provider monthly budget from Costs → Budgets.
- `evaluateAlerts()` (`server/monitoring/alerts.ts`) reads thresholds from `monitoring_settings` and adds four cost rollup checks over `cost_daily` and `cost_daily_accounts`: `cost_daily_spike`, `account_cost_spike` (names the account id), `plan_margin_negative` (paid plans only), and `budget_exceeded`.

## Alerts inbox (Backoffice Step 6.3)

`monitoring_alerts` keeps one row per alert key. A run of the checks marks the alerts it no longer finds `cleared_at` (only those last seen in the 2 days before the run, `ALERT_STALE_MS`; an alert not seen for 2 days counts as cleared anyway). An alert that fires again after it cleared is a **new incident**: first seen, count and acknowledgement start again. **Acknowledged** (this incident): not emailed again. **Snoozed** (`snoozed_until`, ≤ 72 h, any state): not emailed until it ends; the condition is still recorded. States are computed at read time: snoozed, else cleared, else acknowledged or open. `values` leave Klecx flat (strings and numbers only: ids, counts, amounts).

## Subscriptions (Backoffice Step 5.1)

Every `billing.manage` write needs the token's `reason` claim (400 `reason_required` otherwise; the dev-cookie path has none) and is audited on the person. Each action changes our row the way the Creem webhook that follows will, so the webhook finds the same state (`subscription.scheduled_cancel`, `subscription.canceled`, `subscription.update`). Plan changes by support skip the `checkout` feature switch and the consent checkbox (they are not purchases by the person). With `charge_immediately`, Creem says it starts a new billing cycle from today (docs.creem.io, "Subscription upgrades", read 2026-12-17): check in test mode whether the `subscription.paid` that follows grants the new plan's full allowance.

## Billing events (Backoffice Step 5.3)

A re-run goes through the same state machine as the webhook, so "I paid but my plan isn't active" is fixed by making the event findable and re-running it: either the checkout its `request_id` names exists again, or (for an event that matched nobody, e.g. a payment link without `request_id`) the admin names the person after comparing it with the person's checkouts and the buyer email. The state machine uses the named person only when the event's own ids still find nobody, and stores the provider subscription id, so the subscription's later events find the person by themselves. A paid event never grants twice. The webhook's alert email to `BILLING_EMAIL` isn't sent again on a re-run.

## Dispute evidence pack (Backoffice Step 5.4)

`GET /api/v1/admin/subscriptions/:id/dispute-evidence?paymentId=` (`billing.read`, `server/services/admin-dispute-evidence.ts`) returns an allow-listed JSON pack that the backoffice zips for Creem: allow-listed billing events, consents to immediate start (wording version and time), the credit ledger and aggregated usage/activity counts of that payment's period (dates, credits, kinds and counts only; zero user content or titles), Terms version (`TERMS_VERSION`), refund eligibility, and sign-in dates. Email is masked without `users.pii`. Sign-in IP addresses are returned **only** when the token carries an approved reveal for that person (`ipSubject === subscription.userId` + `approvalId`) and `users.ip.request`; otherwise every `ipAddress` is `null`. Every export is audited in `audit_logs` as `ADMIN_EXPORTED_DISPUTE_EVIDENCE`.

## Billing drifts (Backoffice Step 5.5)

`reconcile-billing` (daily) writes `billing_drifts`: at most one open row per subscription (later runs update its reasons, both sides and `last_seen_at`), closed as `cleared` by a run that finds the subscription back in step. Reasons: `status`, `scheduled_cancel`, `cancel_flag`, `period_end`, `plan` (the Creem product sells another plan or interval; new in this step) and `missing_at_provider` (`server/billing/drift.ts`, shared by the job and the re-sync). A re-sync is the webhook Creem would have sent with the subscription as it is now, dated now; it writes no `billing_events` row. A **missed renewal payment** is not granted by it (only `subscription.paid` grants): the subscription's period moves, `lastGrantPeriod` doesn't, so Creem resending the missed `subscription.paid` still grants it once; otherwise use a credit adjustment (Step 5.2). To try it on preview: in the preview database set a test-mode subscription's `status` to something Creem doesn't say (e.g. `PAST_DUE`), run `/api/cron/reconcile-billing`, then re-sync it from Billing → Drift.

## Background jobs (Backoffice Step 6.4)

`server/services/admin-jobs.ts`. A job's `state` is the most urgent of: `running` (its lease in `job_locks` is held), `stuck` (a run still `RUNNING` past `jobStuckMinutes`, started in the last 24 h), `failed` (its latest run failed, including `partial_failure`), `overdue` (no success for `jobOverdueIntervals` intervals + 30 min, the `job_overdue` alert's rule, `jobOverdueMs()`), `never_run`, `ok`; both thresholds come from `monitoring_settings` (Step 3.5). A run's result is sent as `counts: [{ name, value }]` (numbers and booleans only, sorted by name) plus `more`, so a counter such as `messages` (from `reap-ask-messages`) is data, not a response key. "Run now" uses the same lease as the scheduler: while a run holds it the answer is `SKIPPED` and no `job_runs` row is written. A run takes as long as the job (the function may run 300 s), so the backoffice waits longer for this call than for others. Options of the cron route (`rollup-costs?backfill=1`) aren't offered here.

## Support tickets (Backoffice Step 4.5)

Support tickets are the one place the admin API answers with text people wrote: they wrote it **to support** (guide A4, `support.read`). The list carries no message; the detail carries the message and only the support form's diagnostic fields (`appVersion`, `build`, `clientTimestamp`, `userAgent`, `language`, `screen`, `timeZone`, `hasActiveSession`; `diagnostics.userAgent` is allowed in the privacy test for that route). Screenshot links are signed for 10 minutes (the support email's stay 7 days); the screenshots themselves are deleted 90 days after the request (`screenshotsDeleteAfter`). Replies still go by email from the support mailbox.

## Account access recovery (Backoffice Step 4.3)

`change-email`, `send-password-link` and `sign-in-methods/:provider` (`server/services/admin-access-recovery.ts`) act only after support verified the person; the backoffice asks for step-up and shows the checklist. All three refuse deleted accounts (409 `account_deleted`, restore first) and Klecx `ADMIN` accounts (403 `admin_target`), are limited to 10 an hour per person (`admin:recovery`), store `identityCheck` (10–500 characters) in the audit metadata (never an email address: audit rows outlive erasure) and email the person (`account-recovery` template, `en`/`es`/`fr`). The set-password link is Better Auth's own reset token (`reset-password:<token>` in `verifications`), so `POST /api/auth/reset-password` checks the password as usual and, in better-auth 1.7, creates the `credential` account when the person had none. Creem keeps the customer's old email for receipts until it is changed in Creem.

## Audit

Admin actions write `audit_logs` with `actor_type = ADMIN`, `admin_id` and `admin_email` from the token, `target_id` = the person (or the feature key), and in `metadata` the `backofficeRequestId`, `reason` and `idempotencyKey`. `user_id` is null for backoffice staff; on the dev cookie path it is the Klecx admin account. Build the row with `adminAuditData()` (`server/admin/actor.ts`). Rows written before the migration by Klecx `ADMIN` accounts were marked `ADMIN` by the migration.

**Every write is checked (Backoffice Step 7.1).** After a successful write through a token, `route()` looks for an `audit_logs` row of that admin with the token's `rid`, or with the request's idempotency key (a retried write answers the first result). In tests a missing row fails the request with 500; elsewhere it is logged (`admin write not audited`) and sent to Sentry. A write that changed nothing on purpose (the same ticket status again, an alert already acknowledged) calls `markAdminWriteUnchanged(admin)` instead of writing a row. `npm run check:admin-audit` (also in CI and `verify`) fails when a write route in `ADMIN_ROUTES` was never called successfully by a test.

## Adding an admin route

1. Put the business rule in a service (or reuse one). It takes an `AdminCaller` and starts with `requireAdminPermission(caller, "<permission>")`, so it is safe however it is reached; it writes `adminAuditData(...)` for every change.
2. The route: `route({ admin: "<permission>", body?, query?, response: <dto>, handler: ({ admin, … }) => service(admin, …) })`. The handler gets `admin`, never `actor`.
3. Add the response allow-list to `lib/schemas/admin/responses.ts` (no content), and the route to `server/admin/routes.ts`.
4. Tests: a service test that calls the route successfully through a token (that also checks its audit row, and `check:admin-audit` fails without one), and the two Step 2.1 suites cover the token, permission and privacy checks automatically once the route is listed (add a sample body in `sample()` of `__tests__/step-bo-2-1-admin-api-auth.test.ts` if the route has one). If the route takes an id, add its row to the two-user suite.
5. Update `ADMIN_CONSOLE.md` (mark the entry as built in the Backoffice step).

## Keys

`node scripts/generate-signing-key.mjs <local|preview|production>` prints a new key pair: the private JWK and its `kid` go into the **backoffice's** environment (`BACKOFFICE_SIGNING_KEY`, `BACKOFFICE_KEY_ID`), the public JWK into **Klecx's** (`BACKOFFICE_PUBLIC_KEYS`). One pair per environment (Vercel: Preview scoped to `dev`, and Production); never in git or chat. A private key in `BACKOFFICE_PUBLIC_KEYS` stops Klecx from starting.

**Rotation:** generate a new pair; add the new public JWK to Klecx's `BACKOFFICE_PUBLIC_KEYS` array (keep the old one) and redeploy Klecx; switch the backoffice's `BACKOFFICE_SIGNING_KEY` + `BACKOFFICE_KEY_ID` and redeploy it; remove the old public JWK from Klecx and redeploy.
