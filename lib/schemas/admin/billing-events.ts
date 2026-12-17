import { z } from "zod";

/**
 * Backoffice Step 5.3 — billing events inbox, re-run and checkouts
 * (`server/services/admin-billing-events.ts`). Inputs and the allow-listed answers.
 */

const iso = z.string();
const eventStatus = z.enum(["RECEIVED", "PROCESSED", "IGNORED", "FAILED"]);
const plan = z.enum(["FREE", "LITE", "STANDARD", "PRO"]);
const interval = z.enum(["month", "year"]);

// ── Inputs ─────────────────────────────────────────────────────────────────

/** `GET /api/v1/admin/billing-events?attention&status&type&reason&userId&cursor&limit`. */
export const adminBillingEventsQuerySchema = z.object({
  /** `1`/`true`: only events needing a person (FAILED, the ignore reasons of `attentionReasons`, stuck RECEIVED). */
  attention: z
    .enum(["1", "true", "0", "false"])
    .optional()
    .transform((v) => v === "1" || v === "true"),
  status: eventStatus.optional(),
  type: z.string().trim().min(1).max(100).optional(),
  reason: z.string().trim().min(1).max(100).optional(),
  userId: z.string().trim().min(1).max(128).optional(),
  cursor: z.string().trim().min(1).max(64).optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
});

/** `POST /api/v1/admin/billing-events/:id/rerun`: `userId` only for an event that matched nobody. */
export const adminRerunBillingEventSchema = z
  .object({ userId: z.string().trim().min(1).max(128).optional() })
  .strict();

// ── Answers ────────────────────────────────────────────────────────────────

export const adminBillingEventDto = z.object({
  id: z.string(),
  provider: z.string(),
  providerEventId: z.string(),
  type: z.string(),
  status: eventStatus,
  reason: z.string().nullable(),
  error: z.string().nullable(),
  userId: z.string().nullable(),
  receivedAt: iso,
  processedAt: iso.nullable(),
  requestId: z.string().nullable(),
  providerCustomerId: z.string().nullable(),
  providerSubscriptionId: z.string().nullable(),
  transactionId: z.string().nullable(),
  needsAttention: z.boolean(),
  actions: z.object({ rerun: z.boolean(), rerunForPerson: z.boolean() }),
});

export const adminBillingEventListDto = z.object({
  items: z.array(adminBillingEventDto),
  nextCursor: z.string().nullable(),
  attentionCount: z.number().int(),
  attentionReasons: z.array(z.string()),
  types: z.array(z.string()),
});

export const adminBillingEventDetailDto = adminBillingEventDto.extend({
  /** The stored webhook body; the buyer's email masked and name/address hidden without `users.pii`. */
  payload: z.unknown(),
  payloadMasked: z.boolean(),
  checkout: z
    .object({ id: z.string(), userId: z.string(), plan, interval, createdAt: iso })
    .nullable(),
  suggestedUsers: z.array(z.object({ userId: z.string(), email: z.string(), emailMasked: z.boolean() })),
  reruns: z.array(
    z.object({
      id: z.string(),
      adminId: z.string().nullable(),
      adminEmail: z.string().nullable(),
      previousStatus: z.string().nullable(),
      status: z.string().nullable(),
      outcomeReason: z.string().nullable(),
      forUserId: z.string().nullable(),
      createdAt: iso,
    })
  ),
});

export const adminRerunBillingEventDto = z.object({
  event: adminBillingEventDto,
  previousStatus: eventStatus,
  previousReason: z.string().nullable(),
  status: eventStatus,
  outcomeReason: z.string().nullable(),
  changed: z.boolean(),
  /** The same Idempotency-Key was used before: this is that call's result, nothing was run. */
  repeated: z.boolean(),
});

export const adminUserCheckoutsDto = z.object({
  userId: z.string(),
  checkouts: z.array(
    z.object({
      id: z.string(),
      plan,
      interval,
      providerCheckoutId: z.string().nullable(),
      createdAt: iso,
      consent: z.object({ version: z.string(), createdAt: iso }).nullable(),
      state: z.enum(["active", "needs_attention", "received", "pending", "no_payment"]),
      events: z.array(adminBillingEventDto),
    })
  ),
  unmatchedEvents: z.array(adminBillingEventDto),
});
