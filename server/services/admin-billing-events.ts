import "server-only";
import { randomUUID } from "node:crypto";
import { db } from "@/server/db/client";
import { ApiError, Errors } from "@/server/http/errors";
import { log } from "@/server/log";
import { adminAuditData, requireAdminPermission, type AdminActor, type AdminCaller } from "@/server/admin/actor";
import { getBillingProvider } from "@/server/billing/get-provider";
import { readCreemEventData } from "@/server/billing/creem";
import { applyBillingEvent, type EventOutcome } from "@/server/billing/handlers";
import type { BillingEventData, NormalizedEvent } from "@/server/billing/provider";
import { runEffects } from "@/server/services/billing-webhook";
import { maskEmailForAdmin } from "@/server/services/admin-users";
import type { Prisma } from "@/server/db/generated/client";

/**
 * Backoffice Step 5.3 — the billing events inbox, re-run and checkout
 * troubleshooting (`ADMIN_CONSOLE.md` §4, §13). Reads need `billing.read`; a
 * re-run needs `billing.manage` and a reason (the token's `reason` claim).
 *
 * A re-run processes the **stored** event again through the same state
 * machine and in the same kind of transaction as the webhook
 * (`server/services/billing-webhook.ts`), so every idempotency rule holds: a
 * payment is granted once (ledger key `creem:paid:<transaction id>`), stale
 * events don't change the subscription, DISPUTED stays. PROCESSED events are
 * never re-run.
 *
 * An event that matched nobody (`user_not_found`) can be re-run **for a
 * person** the admin names, after comparing it with that person's checkouts:
 * the state machine uses that person only because the event's own ids
 * (checkout id, metadata, provider subscription / customer id) find nobody.
 *
 * Payloads leave Klecx with the buyer's email masked and their name and
 * address hidden unless the admin holds `users.pii`.
 */

export const ADMIN_BILLING_EVENTS_PAGE = 50;
const MAX_PAGE = 100;
const RERUN_TX_TIMEOUT_MS = 12_000;
/** A RECEIVED event older than this was never finished (the delivery died before it was marked). */
export const STUCK_RECEIVED_MS = 10 * 60 * 1000;
const CHECKOUTS_SHOWN = 50;
/** A checkout without any event this long after it started is shown as "no payment received". */
const CHECKOUT_PENDING_MS = 24 * 60 * 60 * 1000;

/**
 * Ignore reasons that need a person (`ADMIN_CONSOLE.md` §4): the webhook
 * couldn't apply the event as Creem meant it. The others (`stale_event`,
 * `no_change`, `mid_period_payment`, `unhandled_event_type`, `no_subscription`)
 * are normal.
 */
export const ATTENTION_REASONS = [
  "user_not_found",
  "unknown_product",
  "other_subscription",
  "refund_without_grant",
  "refunded_before_paid",
  "malformed_refund",
] as const;

export const BILLING_EVENT_STATUSES = ["RECEIVED", "PROCESSED", "IGNORED", "FAILED"] as const;
export type BillingEventStatus = (typeof BILLING_EVENT_STATUSES)[number];

/** Events whose processing means the plan started (or renewed). */
const ACTIVATING_TYPES = new Set(["checkout.completed", "subscription.active", "subscription.trialing", "subscription.paid"]);

function requireReason(admin: AdminActor) {
  if (admin.source === "token" && !admin.reason?.trim()) {
    throw Errors.badRequest("A reason is required", "reason_required");
  }
}

function attentionWhere(now: Date): Prisma.BillingEventWhereInput {
  return {
    OR: [
      { status: "FAILED" },
      { status: "IGNORED", error: { in: [...ATTENTION_REASONS] } },
      { status: "RECEIVED", receivedAt: { lt: new Date(now.getTime() - STUCK_RECEIVED_MS) } },
    ],
  };
}

type EventRow = {
  id: string;
  provider: string;
  providerEventId: string;
  type: string;
  payload: Prisma.JsonValue;
  status: string;
  error: string | null;
  userId: string | null;
  receivedAt: Date;
  processedAt: Date | null;
};

const eventSelect = {
  id: true,
  provider: true,
  providerEventId: true,
  type: true,
  payload: true,
  status: true,
  error: true,
  userId: true,
  receivedAt: true,
  processedAt: true,
} satisfies Prisma.BillingEventSelect;

/** What the stored payload says, read like the webhook reads it (null fields when it can't be read). */
function eventData(row: Pick<EventRow, "provider" | "type" | "payload">): BillingEventData | null {
  if (row.provider !== "creem") return null;
  const p = (row.payload ?? {}) as { object?: unknown };
  try {
    return readCreemEventData(row.type, p.object);
  } catch {
    return null;
  }
}

function needsAttention(row: Pick<EventRow, "status" | "error" | "receivedAt">, now: Date): boolean {
  if (row.status === "FAILED") return true;
  if (row.status === "IGNORED") return (ATTENTION_REASONS as readonly string[]).includes(row.error ?? "");
  if (row.status === "RECEIVED") return row.receivedAt.getTime() < now.getTime() - STUCK_RECEIVED_MS;
  return false;
}

function eventView(row: EventRow, now: Date) {
  const data = eventData(row);
  return {
    id: row.id,
    provider: row.provider,
    providerEventId: row.providerEventId,
    type: row.type,
    status: row.status as BillingEventStatus,
    /** Why it was ignored (a code), for IGNORED events. */
    reason: row.status === "IGNORED" ? row.error : null,
    /** The handler's error (name and message, ≤ 500 characters), for FAILED events. */
    error: row.status === "FAILED" ? row.error : null,
    userId: row.userId,
    receivedAt: row.receivedAt.toISOString(),
    processedAt: row.processedAt?.toISOString() ?? null,
    requestId: data?.requestId ?? null,
    providerCustomerId: data?.customerId ?? null,
    providerSubscriptionId: data?.subscription?.id ?? null,
    transactionId: data?.transaction?.id ?? null,
    needsAttention: needsAttention(row, now),
    /** What `billing.manage` can do; the server checks again. */
    actions: {
      rerun: row.status !== "PROCESSED",
      rerunForPerson: row.status === "IGNORED" && row.error === "user_not_found",
    },
  };
}

// ── Payload redaction ──────────────────────────────────────────────────────

const PERSON_NAME_KEYS = new Set(["name", "first_name", "last_name", "full_name", "phone", "phone_number"]);
const PERSON_PARENTS = /customer|billing|shipping|buyer/i;
const HIDDEN = "•••";

/**
 * The payload as stored, with the buyer's personal details masked unless the
 * admin holds `users.pii`: every `*email*` string masked like the account page,
 * names and phone numbers of a customer / billing object hidden, every
 * `*address*` value hidden.
 */
export function redactBillingPayload(value: unknown, pii: boolean, parentKey = ""): unknown {
  if (pii) return value;
  if (Array.isArray(value)) return value.map((v) => redactBillingPayload(v, pii, parentKey));
  if (!value || typeof value !== "object") return value;
  const obj = value as Record<string, unknown>;
  const personObject = PERSON_PARENTS.test(parentKey) || Object.keys(obj).some((k) => /email/i.test(k));
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    const lower = k.toLowerCase();
    if (lower.includes("email") && typeof v === "string") out[k] = maskEmailForAdmin(v);
    else if (lower.includes("address") && v !== null && v !== undefined) out[k] = HIDDEN;
    else if (personObject && PERSON_NAME_KEYS.has(lower) && typeof v === "string") out[k] = HIDDEN;
    else out[k] = redactBillingPayload(v, pii, k);
  }
  return out;
}

function customerEmailOf(payload: Prisma.JsonValue): string | null {
  const o = (payload as { object?: Record<string, unknown> } | null)?.object;
  const customer = o && typeof o === "object" ? (o.customer as Record<string, unknown> | undefined) : undefined;
  const email = customer && typeof customer === "object" ? customer.email : undefined;
  return typeof email === "string" && email.includes("@") ? email.trim().toLowerCase() : null;
}

// ── Read ───────────────────────────────────────────────────────────────────

export type BillingEventsQuery = {
  attention?: boolean;
  status?: BillingEventStatus;
  type?: string;
  reason?: string;
  userId?: string;
  cursor?: string;
  limit?: number;
};

/** `GET /api/v1/admin/billing-events` (`billing.read`): newest first. */
export async function listAdminBillingEvents(caller: AdminCaller, query: BillingEventsQuery = {}) {
  requireAdminPermission(caller, "billing.read");
  const now = new Date();
  const take = Math.min(Math.max(query.limit ?? ADMIN_BILLING_EVENTS_PAGE, 1), MAX_PAGE);
  const and: Prisma.BillingEventWhereInput[] = [];
  if (query.attention) and.push(attentionWhere(now));
  if (query.status) and.push({ status: query.status });
  if (query.type) and.push({ type: query.type });
  if (query.reason) and.push({ error: query.reason });
  if (query.userId) and.push({ userId: query.userId });
  const where: Prisma.BillingEventWhereInput = and.length ? { AND: and } : {};
  if (query.cursor) {
    const at = await db.billingEvent.findFirst({ where: { id: query.cursor, ...where }, select: { id: true } });
    if (!at) throw Errors.badRequest("Unknown cursor", "invalid_cursor");
  }
  const [rows, attentionCount, types] = await Promise.all([
    db.billingEvent.findMany({
      where,
      orderBy: [{ receivedAt: "desc" }, { id: "desc" }],
      take: take + 1,
      ...(query.cursor ? { cursor: { id: query.cursor }, skip: 1 } : {}),
      select: eventSelect,
    }),
    db.billingEvent.count({ where: attentionWhere(now) }),
    db.billingEvent.groupBy({ by: ["type"], _count: { _all: true }, orderBy: { type: "asc" } }),
  ]);
  const page = rows.slice(0, take);
  return {
    items: page.map((r) => eventView(r, now)),
    nextCursor: rows.length > take ? page[page.length - 1]!.id : null,
    /** Events needing a person, whatever the filter (the Overview card). */
    attentionCount,
    attentionReasons: [...ATTENTION_REASONS],
    /** Every event type stored, for the type filter. */
    types: types.map((t) => t.type),
  };
}

async function reruns(eventId: string) {
  const rows = await db.auditLog.findMany({
    where: { action: "ADMIN_RERUN_BILLING_EVENT", metadata: { path: ["eventId"], equals: eventId } },
    orderBy: { createdAt: "desc" },
    take: 20,
    select: { id: true, adminId: true, adminEmail: true, metadata: true, createdAt: true },
  });
  return rows.map((r) => {
    const m = (r.metadata ?? {}) as Record<string, unknown>;
    const s = (k: string) => (typeof m[k] === "string" ? (m[k] as string) : null);
    return {
      id: r.id,
      adminId: r.adminId,
      adminEmail: r.adminEmail,
      previousStatus: s("previousStatus"),
      status: s("status"),
      outcomeReason: s("outcomeReason"),
      forUserId: s("forUserId"),
      createdAt: r.createdAt.toISOString(),
    };
  });
}

/** `GET /api/v1/admin/billing-events/:id` (`billing.read`): the event, its (redacted) payload, its checkout and re-runs. */
export async function getAdminBillingEvent(caller: AdminCaller, eventId: string) {
  const admin = requireAdminPermission(caller, "billing.read");
  const pii = admin.perms.has("users.pii");
  const row = await db.billingEvent.findUnique({ where: { id: eventId }, select: eventSelect });
  if (!row) throw Errors.notFound("Billing event");
  const now = new Date();
  const view = eventView(row, now);
  const checkout = view.requestId
    ? await db.billingCheckout.findUnique({
        where: { id: view.requestId },
        select: { id: true, userId: true, plan: true, interval: true, createdAt: true },
      })
    : null;

  // For an event that matched nobody: accounts whose email equals the buyer's
  // (a suggestion only; the webhook never matches by email).
  let suggestedUsers: { userId: string; email: string; emailMasked: boolean }[] = [];
  if (view.actions.rerunForPerson) {
    const email = customerEmailOf(row.payload);
    if (email) {
      const users = await db.user.findMany({
        where: { email: { equals: email, mode: "insensitive" }, deletedAt: null },
        select: { id: true, email: true },
        take: 3,
      });
      suggestedUsers = users.map((u) => ({ userId: u.id, email: pii ? u.email : maskEmailForAdmin(u.email), emailMasked: !pii }));
    }
  }

  return {
    ...view,
    payload: redactBillingPayload(row.payload, pii),
    payloadMasked: !pii,
    checkout: checkout
      ? {
          id: checkout.id,
          userId: checkout.userId,
          plan: checkout.plan,
          interval: checkout.interval === "year" ? ("year" as const) : ("month" as const),
          createdAt: checkout.createdAt.toISOString(),
        }
      : null,
    suggestedUsers,
    reruns: await reruns(row.id),
  };
}

// ── Re-run ─────────────────────────────────────────────────────────────────

type RerunResult = {
  previousStatus: BillingEventStatus;
  previousReason: string | null;
  status: BillingEventStatus;
  outcomeReason: string | null;
  userId: string | null;
  forUserId: string | null;
};

/**
 * `POST /api/v1/admin/billing-events/:id/rerun { userId? }` (`billing.manage`).
 * Answers with the event after the re-run; a handler failure is recorded on
 * the event (FAILED) and answered, not thrown.
 */
export async function rerunAdminBillingEvent(caller: AdminCaller, eventId: string, input: { userId?: string } = {}) {
  const admin = requireAdminPermission(caller, "billing.manage");
  requireReason(admin);

  const stored = await db.billingEvent.findUnique({ where: { id: eventId }, select: eventSelect });
  if (!stored) throw Errors.notFound("Billing event");

  // A retried request (same Idempotency-Key) answers what the first one did.
  if (admin.idempotencyKey) {
    const earlier = await db.auditLog.findFirst({
      where: {
        action: "ADMIN_RERUN_BILLING_EVENT",
        AND: [
          { metadata: { path: ["eventId"], equals: eventId } },
          { metadata: { path: ["idempotencyKey"], equals: admin.idempotencyKey } },
        ],
      },
      select: { metadata: true },
    });
    if (earlier) {
      const m = (earlier.metadata ?? {}) as Record<string, unknown>;
      const s = (k: string) => (typeof m[k] === "string" ? (m[k] as string) : null);
      return {
        event: eventView(stored, new Date()),
        previousStatus: (s("previousStatus") ?? stored.status) as BillingEventStatus,
        previousReason: s("previousReason"),
        status: (s("status") ?? stored.status) as BillingEventStatus,
        outcomeReason: s("outcomeReason"),
        changed: s("status") !== s("previousStatus"),
        repeated: true,
      };
    }
  }

  const provider = getBillingProvider();
  if (!provider) throw new ApiError(503, "billing_unavailable", "Billing is unavailable right now");
  if (stored.provider !== provider.name) {
    throw Errors.conflict("This event came from another billing provider", "provider_mismatch");
  }
  const event = provider.parseStoredEvent(stored.payload);
  if (!event || event.id !== stored.providerEventId) {
    throw Errors.conflict("The stored payload can't be read as an event", "payload_unreadable");
  }

  let forUserId: string | null = null;
  if (input.userId) {
    const person = await db.user.findUnique({ where: { id: input.userId }, select: { id: true, deletedAt: true } });
    if (!person) throw Errors.notFound("User");
    if (person.deletedAt) throw Errors.conflict("This account is deleted", "account_deleted");
    forUserId = person.id;
  }

  const requestId = admin.requestId ?? randomUUID();
  const fields = { requestId, billing: "admin_rerun", provider: event.provider, eventId: event.id, type: event.type };
  let outcome: EventOutcome | null = null;
  let result: RerunResult;
  try {
    result = await db.$transaction(
      async (tx) => {
        const rows = await tx.$queryRaw<{ status: string; error: string | null }[]>`
          SELECT status, error FROM billing_events WHERE id = ${stored.id} FOR UPDATE
        `;
        const now = rows[0];
        if (!now) throw Errors.notFound("Billing event");
        if (now.status === "PROCESSED") {
          throw new ApiError(409, "event_already_processed", "This event was already applied");
        }
        if (forUserId && !(now.status === "IGNORED" && now.error === "user_not_found")) {
          throw new ApiError(409, "event_already_matched", "Only an event that matched nobody can be applied to a person");
        }
        outcome = await applyBillingEvent(tx, event, provider, forUserId ? { userId: forUserId } : {});
        await tx.billingEvent.update({
          where: { id: stored.id },
          data: { status: outcome.status, userId: outcome.userId, error: outcome.note, processedAt: new Date() },
        });
        const r: RerunResult = {
          previousStatus: now.status as BillingEventStatus,
          previousReason: now.error,
          status: outcome.status,
          outcomeReason: outcome.note,
          userId: outcome.userId,
          forUserId: forUserId && outcome.userId === forUserId ? forUserId : null,
        };
        await tx.auditLog.create({ data: auditRow(admin, stored, r) });
        return r;
      },
      { timeout: RERUN_TX_TIMEOUT_MS, maxWait: 5_000 }
    );
  } catch (e) {
    outcome = null; // rolled back: no side effects
    if (e instanceof ApiError) throw e;
    // The handler failed: recorded like a failed delivery, answered to the admin.
    const message = e instanceof Error ? `${e.name}: ${e.message}` : "unknown error";
    log.error({ ...fields, err: message });
    await db.billingEvent
      .updateMany({ where: { id: stored.id, status: { not: "PROCESSED" } }, data: { status: "FAILED", error: message.slice(0, 500) } })
      .catch(() => {});
    result = {
      previousStatus: stored.status as BillingEventStatus,
      previousReason: stored.error,
      status: "FAILED",
      outcomeReason: null,
      userId: stored.userId,
      forUserId: null,
    };
    await db.auditLog.create({ data: auditRow(admin, stored, result) }).catch(() => {});
  }

  if (outcome) {
    log.info({ ...fields, outcome: (outcome as EventOutcome).status, note: (outcome as EventOutcome).note });
    await runEffects(outcome, event as NormalizedEvent, provider, fields, { skipAlerts: true });
  }

  const after = await db.billingEvent.findUniqueOrThrow({ where: { id: stored.id }, select: eventSelect });
  return {
    event: eventView(after, new Date()),
    previousStatus: result.previousStatus,
    previousReason: result.previousReason,
    status: result.status,
    outcomeReason: result.outcomeReason,
    changed: result.status !== result.previousStatus || result.outcomeReason !== result.previousReason,
    repeated: false,
  };
}

function auditRow(admin: AdminActor, stored: EventRow, r: RerunResult) {
  // On the person when there is one, so it shows in their History; else on the event.
  return adminAuditData(admin, "ADMIN_RERUN_BILLING_EVENT", r.userId ?? stored.id, {
    eventId: stored.id,
    providerEventId: stored.providerEventId,
    eventType: stored.type,
    previousStatus: r.previousStatus,
    previousReason: r.previousReason,
    status: r.status,
    outcomeReason: r.outcomeReason,
    ...(r.forUserId ? { forUserId: r.forUserId } : {}),
  });
}

// ── Checkouts ──────────────────────────────────────────────────────────────

export type CheckoutState = "active" | "needs_attention" | "received" | "pending" | "no_payment";

function checkoutState(events: EventRow[], createdAt: Date, now: Date): CheckoutState {
  if (events.some((e) => e.status === "PROCESSED" && ACTIVATING_TYPES.has(e.type))) return "active";
  if (events.some((e) => needsAttention(e, now))) return "needs_attention";
  if (events.length > 0) return "received";
  return now.getTime() - createdAt.getTime() < CHECKOUT_PENDING_MS ? "pending" : "no_payment";
}

/**
 * `GET /api/v1/admin/users/:id/checkouts` (`billing.read`, `ADMIN_CONSOLE.md`
 * §13): the person's checkouts (newest first) with the events that carry each
 * checkout's id, and the events that matched nobody but name the person's
 * email as the buyer (for "I paid but my plan isn't active").
 */
export async function getAdminUserCheckouts(caller: AdminCaller, userId: string) {
  requireAdminPermission(caller, "billing.read");
  const user = await db.user.findUnique({ where: { id: userId }, select: { id: true, email: true } });
  if (!user) throw Errors.notFound("User");
  const now = new Date();

  const [checkouts, consents] = await Promise.all([
    db.billingCheckout.findMany({
      where: { userId },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: CHECKOUTS_SHOWN,
      select: { id: true, plan: true, interval: true, providerCheckoutId: true, createdAt: true },
    }),
    db.billingConsent.findMany({
      where: { userId, checkoutId: { not: null } },
      select: { checkoutId: true, version: true, createdAt: true },
    }),
  ]);
  const ids = checkouts.map((c) => c.id);

  const byRequestId = ids.length
    ? await db.$queryRaw<{ id: string }[]>`
        SELECT id FROM billing_events
        WHERE payload->'object'->>'request_id' = ANY(${ids}::text[])
           OR payload->'object'->'checkout'->>'request_id' = ANY(${ids}::text[])
        LIMIT 500
      `
    : [];
  const email = user.email.trim().toLowerCase();
  const byEmail = email.includes("@")
    ? await db.$queryRaw<{ id: string }[]>`
        SELECT id FROM billing_events
        WHERE status = 'IGNORED' AND error = 'user_not_found'
          AND lower(payload->'object'->'customer'->>'email') = ${email}
        ORDER BY received_at DESC
        LIMIT 50
      `
    : [];
  const eventIds = [...new Set([...byRequestId, ...byEmail].map((r) => r.id))];
  const events = eventIds.length
    ? await db.billingEvent.findMany({ where: { id: { in: eventIds } }, orderBy: { receivedAt: "asc" }, select: eventSelect })
    : [];

  const linked = new Set<string>();
  const consentOf = new Map(consents.map((c) => [c.checkoutId!, c]));
  const items = checkouts.map((c) => {
    const mine = events.filter((e) => eventData(e)?.requestId === c.id);
    mine.forEach((e) => linked.add(e.id));
    const consent = consentOf.get(c.id);
    return {
      id: c.id,
      plan: c.plan,
      interval: c.interval === "year" ? ("year" as const) : ("month" as const),
      providerCheckoutId: c.providerCheckoutId,
      createdAt: c.createdAt.toISOString(),
      consent: consent ? { version: consent.version, createdAt: consent.createdAt.toISOString() } : null,
      state: checkoutState(mine, c.createdAt, now),
      events: mine.map((e) => eventView(e, now)),
    };
  });

  return {
    userId,
    checkouts: items,
    /** Events that matched nobody and name this person's email as the buyer (a suggestion: re-run them for this person). */
    unmatchedEvents: events
      .filter((e) => !linked.has(e.id) && e.status === "IGNORED" && e.error === "user_not_found")
      .reverse()
      .map((e) => eventView(e, now)),
  };
}
