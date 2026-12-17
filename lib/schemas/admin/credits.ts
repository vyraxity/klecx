import { z } from "zod";
import { CREDIT_HISTORY_TYPES } from "@/lib/usage/types";

/**
 * Backoffice Step 5.2 — a person's credits from the admin side
 * (`ADMIN_CONSOLE.md` §3, §7, §16): request inputs and the response
 * allow-lists (Backoffice guide A4: no workspace titles, no content; member
 * names only with `users.pii`). Kept apart from `inputs.ts` / `responses.ts`
 * so the billing steps can grow those files without touching this one.
 */

const iso = z.string();
const utcDay = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "YYYY-MM-DD");

/** Why an admin added or removed credits (guide Step 5.2). */
export const ADMIN_CREDIT_CATEGORIES = [
  "lost_payment",
  "outage_compensation",
  "support_gesture",
  "correction",
  "other",
] as const;
export type AdminCreditCategory = (typeof ADMIN_CREDIT_CATEGORIES)[number];

/** Every adjustment above this needs a second staff member's approval, whoever asks (guide A3). */
export const CREDIT_ADJUST_HARD_LIMIT = 5000;
/** Largest single adjustment either way (a typo guard; bigger needs several). */
export const CREDIT_ADJUST_MAX = 1_000_000;

// ── inputs ──────────────────────────────────────────────────────────────────

/** `POST /api/v1/admin/users/:id/credits/adjust`. */
export const adminAdjustCreditsSchema = z
  .object({
    delta: z
      .number()
      .int()
      .min(-CREDIT_ADJUST_MAX)
      .max(CREDIT_ADJUST_MAX)
      .refine((n) => n !== 0, "Must not be 0"),
    reason: z.string().trim().min(3).max(500),
    category: z.enum(ADMIN_CREDIT_CATEGORIES),
  })
  .strict();

/** `GET /api/v1/admin/users/:id/credit-history?cursor&type&limit` (limit ≤ 5,000 for a CSV). */
export const adminCreditHistoryQuerySchema = z.object({
  cursor: z.string().max(200).optional(),
  type: z.enum(CREDIT_HISTORY_TYPES).default("all"),
  limit: z.coerce.number().int().min(1).max(5000).optional(),
});

/** `GET /api/v1/admin/users/:id/usage/summary|by-member?period`. */
export const adminUsagePeriodQuerySchema = z.object({
  period: z.enum(["current", "prev"]).default("current"),
});

/** `GET /api/v1/admin/users/:id/usage/timeseries?from&to` (UTC days, default the last 30, ≤ 366). */
export const adminUsageTimeseriesQuerySchema = z.object({
  from: utcDay.optional(),
  to: utcDay.optional(),
});

// ── responses ───────────────────────────────────────────────────────────────

const ledgerType = z.enum(["GRANT", "EXPIRE", "REFUND", "ADJUST", "RESERVE", "SETTLE", "RELEASE"]);

/** `GET /api/v1/admin/users/:id/credits`: "why do I have N credits?". */
export const adminUserCreditsDto = z.object({
  userId: z.string(),
  hasAccount: z.boolean(),
  balance: z.object({ plan: z.number(), topup: z.number(), total: z.number() }),
  frozen: z.object({ at: iso, reason: z.string().nullable() }).nullable(),
  effectivePlan: z.string(),
  allowance: z.object({
    plan: z.string(),
    /** The plan's monthly credits. */
    credits: z.number(),
    /** Ledger key of the current allowance (null = not stamped yet). */
    key: z.string().nullable(),
    /** When the current allowance started (its grant), if found. */
    since: iso.nullable(),
  }),
  nextGrant: z.object({
    /** `decideGrant()`'s decision if the person were seen now. */
    kind: z.enum(["none", "stamp", "free_monthly", "yearly_monthly", "plan_ended"]),
    /** Credits it would set (null = none or unknown). */
    amount: z.number().nullable(),
    /** When the next allowance starts (null = with a renewal that can't be dated). */
    resetsAt: iso.nullable(),
    /** A plain-English explanation for support. */
    explanation: z.string(),
  }),
  /** The last grants, expiries, refunds and adjustments, newest first. */
  recent: z.array(
    z.object({
      id: z.string(),
      at: iso,
      type: ledgerType,
      /** The ledger's reason code (e.g. `subscription.paid`, `admin_adjust:correction`). */
      reason: z.string().nullable(),
      planDelta: z.number(),
      topupDelta: z.number(),
      planAfter: z.number(),
      topupAfter: z.number(),
    })
  ),
});

/** `GET /api/v1/admin/users/:id/credit-history`: the person's own history, without workspace titles or names. */
export const adminCreditHistoryDto = z.object({
  entries: z.array(
    z.object({
      id: z.string(),
      at: iso,
      type: z.enum(["usage", "grant", "expire", "refund", "adjust"]),
      /** A usage kind for usage rows, else a reason key. */
      label: z.string(),
      amount: z.number(),
      balanceAfter: z.number(),
      modelKey: z.string().nullable(),
      /** The call was made by someone else in the person's workspace. */
      byOther: z.boolean(),
    })
  ),
  nextCursor: z.string().nullable(),
});

/** `GET /api/v1/admin/users/:id/usage/summary`. `byKind` is a list (a `text` key would read as content). */
export const adminUsageSummaryDto = z.object({
  period: z.enum(["current", "prev"]),
  periodStart: iso.nullable(),
  periodEnd: iso.nullable(),
  hasPreviousPeriod: z.boolean(),
  plan: z.string(),
  allowance: z.number(),
  used: z.number(),
  remaining: z.number(),
  topup: z.number(),
  resetsAt: iso.nullable(),
  byKind: z.array(z.object({ kind: z.string(), credits: z.number() })),
  webSearch: z.object({ credits: z.number(), searches: z.number() }),
  transcriptionSeconds: z.number(),
  byModel: z.array(z.object({ modelKey: z.string(), credits: z.number() })),
  generations: z.number(),
  dailyCap: z.object({ used: z.number(), cap: z.number() }),
});

export const adminUsageTimeseriesDto = z.object({
  points: z.array(z.object({ day: z.string(), credits: z.number(), generations: z.number() })),
});

/** `GET /api/v1/admin/users/:id/usage/by-member`: ids always, name and username only with `users.pii`. */
export const adminUsageByMemberDto = z.object({
  members: z.array(
    z.object({
      userId: z.string(),
      name: z.string().nullable(),
      username: z.string().nullable(),
      isAccountOwner: z.boolean(),
      prompts: z.number(),
      asks: z.number(),
      other: z.number(),
      total: z.number(),
    })
  ),
});

/** `POST /api/v1/admin/users/:id/credits/adjust`. */
export const adminAdjustCreditsDto = z.object({
  ledgerId: z.string(),
  delta: z.number(),
  category: z.enum(ADMIN_CREDIT_CATEGORIES),
  balance: z.object({ plan: z.number(), topup: z.number(), total: z.number() }),
  /** True when this idempotency key (or approval) had already run: nothing changed this time. */
  replayed: z.boolean(),
  approvalId: z.string().nullable(),
});
