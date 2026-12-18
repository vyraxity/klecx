import { z } from "zod";
import { FEATURE_KEYS } from "@/lib/features/flags";

/** Step 8.6: admin abuse operations (`/api/v1/admin/users/:id/*`). */
export const suspendUserSchema = z
  .object({
    /** Internal note (never shown to the person). */
    reason: z.string().trim().min(3).max(500),
    /** Also freeze the account's credits. */
    freezeCredits: z.boolean().optional(),
  })
  .strict();

export const freezeCreditsSchema = z
  .object({
    reason: z.string().trim().min(3).max(500),
  })
  .strict();

/** Step 10.6: pause or resume a feature switch (`PUT /api/v1/admin/features/:key`). */
export const setFeatureFlagSchema = z
  .object({
    enabled: z.boolean(),
    /** Internal note: why it was paused (never shown to users). */
    reason: z.string().trim().max(500).optional(),
  })
  .strict();

/** Backoffice Step 6.1: query params for `GET /api/v1/admin/features/history`. */
export const adminFeatureHistoryQuerySchema = z.object({
  key: z.enum(FEATURE_KEYS).optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
  cursor: z.string().trim().min(1).max(200).optional(),
});

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

/** Valid UTC calendar day string (`YYYY-MM-DD`). */
export const utcDaySchema = z
  .string()
  .regex(DAY_RE, "Expected YYYY-MM-DD")
  .refine((value) => {
    const d = new Date(`${value}T00:00:00.000Z`);
    return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === value;
  }, "Invalid calendar date");

/** Backoffice Step 3.2: common UTC day range (`from`/`to`, inclusive, ≤ 366 days). */
export const adminDateRangeQuerySchema = z.object({
  from: utcDaySchema.optional(),
  to: utcDaySchema.optional(),
});

export const adminCostGroupBySchema = z.enum(["none", "kind", "model", "plan"]);
export const adminCostBreakdownBySchema = z.enum(["kind", "model", "plan"]);

export const adminCostTimeseriesQuerySchema = adminDateRangeQuerySchema.extend({
  groupBy: adminCostGroupBySchema.optional(),
});

export const adminCostBreakdownQuerySchema = adminDateRangeQuerySchema.extend({
  by: adminCostBreakdownBySchema.optional(),
});

export const adminCostTopAccountsQuerySchema = adminDateRangeQuerySchema.extend({
  limit: z.coerce.number().int().min(1).max(200).optional(),
});

/**
 * Backoffice Step 4.1: `GET /api/v1/admin/users/search?q=`. An empty `q`
 * answers no results (not an error), so the refusal tests see the token checks.
 */
export const adminUserSearchQuerySchema = z.object({
  q: z.string().trim().max(320).optional(),
});

/** Backoffice Step 4.1: `GET /api/v1/admin/users/:id/audit?cursor&limit`. */
export const adminUserAuditQuerySchema = z.object({
  cursor: z.string().trim().min(1).max(64).optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
});

/**
 * Backoffice Step 4.2: how support verified who the person is (an internal
 * note, kept in the audit metadata; never shown to the person).
 */
const identityCheckSchema = z.string().trim().min(10).max(1000);

/** Backoffice Step 4.2: `POST /api/v1/admin/users/:id/reset-two-factor`. */
export const adminResetTwoFactorSchema = z.object({ identityCheck: identityCheckSchema }).strict();

/** Backoffice Step 4.2: `POST /api/v1/admin/users/:id/rename-username`. */
export const adminRenameUsernameSchema = z.object({ username: z.string().trim().min(1).max(64) }).strict();

/** Backoffice Step 4.4: `POST /api/v1/admin/users/:id/restore`. */
export const adminRestoreAccountSchema = z.object({ identityCheck: identityCheckSchema }).strict();

/** Backoffice Step 4.4: `GET /api/v1/admin/deletions`. */
export const adminDeletionsQuerySchema = z
  .object({
    status: z.enum(["pending", "purged", "failed"]).optional(),
    cursor: z.string().max(128).optional(),
  })
  .strict();

/** Backoffice Step 4.4: `GET /api/v1/admin/users/purged`. */
export const adminPurgedUsersQuerySchema = z
  .object({
    since: z.string().datetime({ offset: true }),
    cursor: z.string().max(128).optional(),
  })
  .strict();

/**
 * Backoffice Step 4.3: account access recovery. `identityCheck` is support's
 * note of how the person's identity was verified (stored in `audit_logs`).
 */
const recoveryIdentityCheck = z.string().trim().min(10).max(500);

export const adminChangeEmailSchema = z
  .object({
    newEmail: z.string().trim().toLowerCase().email().max(254),
    identityCheck: recoveryIdentityCheck,
  })
  .strict();

export const adminRemoveSignInMethodSchema = z
  .object({
    identityCheck: recoveryIdentityCheck,
    /** Required to remove the last way to sign in: a set-password link goes out first. */
    sendPasswordLink: z.boolean().optional(),
  })
  .strict();

export const adminSignInMethodParamSchema = z.enum(["credential", "google", "github"]);

/** Backoffice Step 4.5: support ticket statuses (`TicketStatus`). */
export const adminTicketStatusSchema = z.enum(["OPEN", "IN_PROGRESS", "RESOLVED", "CLOSED"]);

/** Backoffice Step 4.5: `GET /api/v1/admin/support-tickets?status&topic&userId&order&cursor&limit`. */
export const adminSupportTicketsQuerySchema = z.object({
  status: adminTicketStatusSchema.optional(),
  topic: z.string().trim().min(1).max(100).optional(),
  userId: z.string().trim().min(1).max(128).optional(),
  /** `oldest` (default: the inbox works oldest first) or `newest`. */
  order: z.enum(["oldest", "newest"]).optional(),
  cursor: z.string().trim().min(1).max(64).optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
});

/** Backoffice Step 4.5: `PATCH /api/v1/admin/support-tickets/:id`. */
export const adminSetTicketStatusSchema = z.object({ status: adminTicketStatusSchema }).strict();

/** Backoffice Step 4.7: `POST /api/v1/admin/blocked-domains`. */
export const adminAddBlockedDomainSchema = z
  .object({
    domain: z.string().trim().min(1).max(255),
    reason: z.string().trim().min(3).max(500),
  })
  .strict();

/** Backoffice Step 4.7: `DELETE /api/v1/admin/blocked-domains`. */
export const adminRemoveBlockedDomainSchema = z
  .object({
    domain: z.string().trim().min(1).max(255),
  })
  .strict();

/** Backoffice Step 4.6: `GET /api/v1/admin/member-limit-graces?state=active|enforced`. */
export const adminMemberLimitGraceStateSchema = z.enum(["active", "enforced"]);
export const adminMemberLimitGracesQuerySchema = z.object({
  state: adminMemberLimitGraceStateSchema.optional(),
  cursor: z.string().trim().min(1).max(64).optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
});

// ── Backoffice Step 5.1: subscriptions ─────────────────────────────────────

const subStatusSchema = z.enum(["ACTIVE", "TRIALING", "PAST_DUE", "PAUSED", "CANCELED", "EXPIRED", "DISPUTED"]);

/** `GET /api/v1/admin/subscriptions?status&cursor&limit` (Billing → Disputes: `status=DISPUTED`). */
export const adminSubscriptionsQuerySchema = z.object({
  status: subStatusSchema.optional(),
  cursor: z.string().trim().min(1).max(64).optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
});

/** Backoffice Step 4.6: `POST /api/v1/admin/users/:id/member-limit-grace/extend`. */
export const adminExtendMemberLimitGraceSchema = z
  .object({
    days: z.number().int().min(1).max(30),
    reason: z.string().trim().min(3).max(500).optional(),
  })
  .strict();

/** Backoffice Step 4.6: `POST /api/v1/admin/users/:id/member-limit-grace/restore`. */
export const adminRestoreMemberLimitGraceSchema = z
  .object({
    reason: z.string().trim().min(3).max(500).optional(),
  })
  .strict();

/** `POST /api/v1/admin/subscriptions/:id/cancel`. */
export const adminCancelSubscriptionSchema = z.object({ when: z.enum(["period_end", "now"]) }).strict();

/** `POST /api/v1/admin/subscriptions/:id/change-plan` (up or down; the proration and the credits are support's choice). */
export const adminChangePlanSchema = z
  .object({
    plan: z.enum(["LITE", "STANDARD", "PRO"]),
    interval: z.enum(["month", "year"]),
    proration: z.enum(["charge_immediately", "charge_next_invoice", "none"]),
    creditsAction: z.union([
      z.literal("none"),
      z.literal("set_to_plan"),
      // At most ±5,000 (`PLAN_CHANGE_MAX_ADJUST`): more is a credit adjustment, with four eyes.
      z.object({ adjust: z.number().int().min(-5000).max(5000).refine((n) => n !== 0, "Must not be 0") }).strict(),
    ]),
  })
  .strict();

/** `POST /api/v1/admin/subscriptions/:id/clear-dispute`: the status the dispute ended with. */
export const adminClearDisputeSchema = z.object({ status: z.enum(["ACTIVE", "CANCELED", "EXPIRED"]) }).strict();

/** `POST /api/v1/admin/refund-approvals`: who approved a refund (issued in Creem's dashboard). Amount in cents. */
export const adminRefundApprovalSchema = z
  .object({
    subscriptionId: z.string().trim().min(1).max(64),
    amountCents: z.number().int().min(1).max(1_000_000),
    note: z.string().trim().min(3).max(1000),
  })
  .strict();

/** Backoffice Step 5.4: `GET /api/v1/admin/subscriptions/:id/dispute-evidence?paymentId=`. */
export const adminDisputeEvidenceQuerySchema = z.object({
  paymentId: z.string().trim().min(1).max(128).optional(),
});

/** Backoffice Step 5.5: `GET /api/v1/admin/billing-drifts`. */
export const adminBillingDriftsQuerySchema = z.object({
  state: z.enum(["open", "resolved"]).optional(),
  cursor: z.string().trim().min(1).max(64).optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
});

/** Backoffice Step 5.5: `POST /api/v1/admin/billing-drifts/:id/dismiss`. */
export const adminDismissBillingDriftSchema = z.object({ reason: z.string().trim().min(3).max(500) }).strict();

/** Backoffice Step 6.5: `GET /api/v1/admin/speech-cache?key&voice&model&cursor&limit`. */
export const adminSpeechCacheQuerySchema = z.object({
  key: z.string().trim().min(1).max(128).optional(),
  voice: z.string().trim().min(1).max(64).optional(),
  model: z.string().trim().min(1).max(128).optional(),
  cursor: z.string().trim().min(1).max(64).optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
});

/** Backoffice Step 6.3: `GET /api/v1/admin/alerts`. */
export const adminAlertListQuery = z.object({
  state: z.enum(["open", "acknowledged", "snoozed", "cleared"]).optional(),
  cursor: z.string().min(1).max(64).optional(),
  limit: z.coerce.number().int().min(1).max(200).optional(),
});

/** Backoffice Step 6.3: `POST /api/v1/admin/alerts/:id/acknowledge`. */
export const adminAcknowledgeAlertSchema = z.object({ note: z.string().trim().min(3).max(500) }).strict();

/** Backoffice Step 6.3: `POST /api/v1/admin/alerts/:id/snooze`. */
export const adminSnoozeAlertSchema = z
  .object({ hours: z.number().int().min(1).max(72), reason: z.string().trim().min(3).max(500) })
  .strict();
