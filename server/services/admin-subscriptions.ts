import "server-only";
import { randomUUID } from "node:crypto";
import { db } from "@/server/db/client";
import { Errors } from "@/server/http/errors";
import { adminAuditData, requireAdminPermission, type AdminActor, type AdminCaller } from "@/server/admin/actor";
import { resolveSubscriptionPlan } from "@/server/billing/entitlements";
import { PLANS, type PlanKey } from "@/server/billing/plans";
import { getRefundEligibility, FIRST_PURCHASE_DAYS, FIRST_PURCHASE_MAX_USED_PCT, RENEWAL_DAYS } from "@/server/billing/refunds";
import type { BillingInterval, PaidPlanKey, PlanChangeProration } from "@/server/billing/provider";
import {
  cancelSubscription,
  cancelSubscriptionNow,
  changeSubscriptionPlanBySupport,
  clearDispute,
  type DisputeResolution,
  type SupportPlanChangeCredits,
} from "@/server/services/billing";
import type { Prisma, SubStatus } from "@/server/db/generated/client";

/**
 * Backoffice Step 5.1 — subscriptions and their actions (`ADMIN_CONSOLE.md`
 * §1, §5, §6, §12). Reads need `billing.read`; actions need `billing.manage`
 * and a reason (the token's `reason` claim), and write an `audit_logs` row on
 * the person. The billing rules themselves live in `server/services/billing.ts`.
 *
 * `:id` in `/subscriptions/:id/…` is our `Subscription.id` (not Creem's).
 */

export const ADMIN_SUBSCRIPTIONS_PAGE = 50;
const RECENT_REFUND_APPROVALS = 20;
const LIVE = new Set<SubStatus>(["ACTIVE", "TRIALING"]);
const CANCELLABLE = new Set<SubStatus>(["ACTIVE", "TRIALING", "PAST_DUE", "PAUSED"]);

/** Writes change a person's money: the backoffice must send a reason (guide A7.5). The dev-cookie path has none. */
function requireReason(admin: AdminActor) {
  if (admin.source === "token" && !admin.reason?.trim()) {
    throw Errors.badRequest("A reason is required", "reason_required");
  }
}

const subSelect = {
  id: true,
  userId: true,
  plan: true,
  interval: true,
  status: true,
  providerCustomerId: true,
  providerSubscriptionId: true,
  currentPeriodStart: true,
  currentPeriodEnd: true,
  cancelAtPeriodEnd: true,
  lastEventAt: true,
  createdAt: true,
  updatedAt: true,
} satisfies Prisma.SubscriptionSelect;

type SubRow = Prisma.SubscriptionGetPayload<{ select: typeof subSelect }>;

function subscriptionView(sub: SubRow, now: Date) {
  const periodOver = sub.currentPeriodEnd !== null && sub.currentPeriodEnd <= now;
  const effective = resolveSubscriptionPlan(sub, now).plan;
  const hasProvider = sub.providerSubscriptionId !== null;
  return {
    id: sub.id,
    userId: sub.userId,
    plan: sub.plan,
    interval: sub.interval === "year" ? ("year" as const) : ("month" as const),
    status: sub.status,
    currentPeriodStart: sub.currentPeriodStart?.toISOString() ?? null,
    currentPeriodEnd: sub.currentPeriodEnd?.toISOString() ?? null,
    cancelAtPeriodEnd: sub.cancelAtPeriodEnd,
    providerCustomerId: sub.providerCustomerId,
    providerSubscriptionId: sub.providerSubscriptionId,
    lastEventAt: sub.lastEventAt?.toISOString() ?? null,
    createdAt: sub.createdAt.toISOString(),
    updatedAt: sub.updatedAt.toISOString(),
    /** What `billing.manage` can do now; the server checks again. */
    actions: {
      cancelAtPeriodEnd: hasProvider && CANCELLABLE.has(sub.status) && !sub.cancelAtPeriodEnd && !periodOver,
      cancelNow: hasProvider && (CANCELLABLE.has(sub.status) || sub.status === "DISPUTED"),
      changePlan: hasProvider && LIVE.has(sub.status) && effective !== "FREE" && !sub.cancelAtPeriodEnd,
      clearDispute: sub.status === "DISPUTED",
    },
  };
}

async function refundApprovals(userId: string) {
  const rows = await db.auditLog.findMany({
    where: { targetId: userId, action: "ADMIN_REFUND_APPROVED" },
    orderBy: { createdAt: "desc" },
    take: RECENT_REFUND_APPROVALS,
    select: { id: true, adminId: true, adminEmail: true, metadata: true, createdAt: true },
  });
  return rows.map((r) => {
    const m = (r.metadata ?? {}) as Record<string, unknown>;
    return {
      id: r.id,
      subscriptionId: typeof m.subscriptionId === "string" ? m.subscriptionId : null,
      amountCents: typeof m.amountCents === "number" ? m.amountCents : null,
      note: typeof m.note === "string" ? m.note : null,
      eligibleAtApproval: typeof m.eligible === "boolean" ? m.eligible : null,
      ruleAtApproval: typeof m.rule === "string" ? m.rule : null,
      adminId: r.adminId,
      adminEmail: r.adminEmail,
      createdAt: r.createdAt.toISOString(),
    };
  });
}

async function refundView(subscriptionId: string) {
  const r = await getRefundEligibility(subscriptionId);
  return {
    eligible: r.eligible,
    rule: r.rule,
    creditsUsedPct: r.creditsUsedPct,
    daysSincePayment: r.daysSincePayment,
    paymentNumber: r.paymentNumber,
    previousRefunds: r.previousRefunds,
    paidAt: r.paidAt?.toISOString() ?? null,
  };
}

/** The refund policy's numbers, so the backoffice states the policy it checks against. */
const REFUND_POLICY = {
  firstPurchaseDays: FIRST_PURCHASE_DAYS,
  firstPurchaseMaxUsedPct: FIRST_PURCHASE_MAX_USED_PCT,
  renewalDays: RENEWAL_DAYS,
};

/** Each plan's monthly allowance and collaborator limit, for the change-plan preview. */
function planCatalog() {
  return (Object.keys(PLANS) as PlanKey[]).map((key) => ({
    key,
    credits: PLANS[key].credits,
    members: PLANS[key].limits.members,
  }));
}

// ── Read ───────────────────────────────────────────────────────────────────

/** `GET /api/v1/admin/users/:id/subscription` (`billing.read`). Read-only: no lazy credit grant. */
export async function getAdminUserSubscription(caller: AdminCaller, userId: string) {
  requireAdminPermission(caller, "billing.read");
  const user = await db.user.findUnique({ where: { id: userId }, select: { id: true } });
  if (!user) throw Errors.notFound("User");
  const now = new Date();
  const [sub, account, approvals] = await Promise.all([
    db.subscription.findUnique({ where: { userId }, select: subSelect }),
    db.creditAccount.findUnique({
      where: { userId },
      select: { planBalance: true, topupBalance: true, allowancePlan: true, frozenAt: true },
    }),
    refundApprovals(userId),
  ]);
  return {
    userId,
    effectivePlan: resolveSubscriptionPlan(sub, now).plan,
    generationBlocked: resolveSubscriptionPlan(sub, now).generationBlocked,
    subscription: sub ? subscriptionView(sub, now) : null,
    credits: account
      ? {
          planBalance: account.planBalance,
          topupBalance: account.topupBalance,
          allowancePlan: account.allowancePlan,
          frozen: account.frozenAt !== null,
        }
      : null,
    refund: sub ? await refundView(sub.id) : null,
    refundPolicy: REFUND_POLICY,
    refundApprovals: approvals,
    plans: planCatalog(),
  };
}

/** `GET /api/v1/admin/subscriptions?status&cursor` (`billing.read`): Billing → Disputes lists `status=DISPUTED`. */
export async function listAdminSubscriptions(
  caller: AdminCaller,
  query: { status?: SubStatus; cursor?: string; limit?: number } = {}
) {
  requireAdminPermission(caller, "billing.read");
  const take = Math.min(Math.max(query.limit ?? ADMIN_SUBSCRIPTIONS_PAGE, 1), 100);
  const where: Prisma.SubscriptionWhereInput = query.status ? { status: query.status } : {};
  if (query.cursor) {
    const at = await db.subscription.findFirst({ where: { id: query.cursor, ...where }, select: { id: true } });
    if (!at) throw Errors.badRequest("Unknown cursor", "invalid_cursor");
  }
  const [rows, total] = await Promise.all([
    db.subscription.findMany({
      where,
      // Newest change first; the id breaks ties so pages never overlap.
      orderBy: [{ updatedAt: "desc" }, { id: "desc" }],
      take: take + 1,
      ...(query.cursor ? { cursor: { id: query.cursor }, skip: 1 } : {}),
      select: subSelect,
    }),
    db.subscription.count({ where }),
  ]);
  const page = rows.slice(0, take);
  // When each disputed subscription's dispute arrived (the newest `dispute.created` of that person).
  const disputed = page.filter((s) => s.status === "DISPUTED").map((s) => s.userId);
  const events = disputed.length
    ? await db.billingEvent.groupBy({
        by: ["userId"],
        where: { userId: { in: disputed }, type: "dispute.created" },
        _max: { receivedAt: true },
      })
    : [];
  const disputedAt = new Map(events.map((e) => [e.userId, e._max.receivedAt]));
  const now = new Date();
  return {
    items: page.map((s) => ({
      ...subscriptionView(s, now),
      effectivePlan: resolveSubscriptionPlan(s, now).plan,
      disputedAt: disputedAt.get(s.userId)?.toISOString() ?? null,
    })),
    nextCursor: rows.length > take ? page[page.length - 1]!.id : null,
    total,
  };
}

// ── Actions ────────────────────────────────────────────────────────────────

async function loadById(subscriptionId: string) {
  const sub = await db.subscription.findUnique({ where: { id: subscriptionId }, select: subSelect });
  if (!sub) throw Errors.notFound("Subscription");
  return sub;
}

function requestIdOf(admin: AdminActor) {
  return admin.requestId ?? randomUUID();
}

/** `POST /api/v1/admin/subscriptions/:id/cancel { when }` (`billing.manage`). */
export async function cancelAdminSubscription(
  caller: AdminCaller,
  subscriptionId: string,
  input: { when: "period_end" | "now" }
) {
  const admin = requireAdminPermission(caller, "billing.manage");
  requireReason(admin);
  const sub = await loadById(subscriptionId);
  const requestId = requestIdOf(admin);
  const planBefore = resolveSubscriptionPlan(sub).plan;
  let changed = true;
  if (input.when === "period_end") {
    if (!sub.providerSubscriptionId || !CANCELLABLE.has(sub.status)) {
      throw Errors.conflict("This subscription can't be cancelled at the period end", "not_cancellable");
    }
    changed = !sub.cancelAtPeriodEnd;
    // The person's own cancellation: Creem schedules it, they are told (notification + email).
    await cancelSubscription(sub.userId, requestId);
  } else {
    await cancelSubscriptionNow(sub.userId, requestId);
  }
  const after = await loadById(subscriptionId);
  const planAfter = resolveSubscriptionPlan(after).plan;
  await db.auditLog.create({
    data: adminAuditData(admin, "ADMIN_CANCEL_SUBSCRIPTION", sub.userId, {
      subscriptionId,
      when: input.when,
      previousStatus: sub.status,
      status: after.status,
      planBefore,
      planAfter,
    }),
  });
  return { subscription: subscriptionView(after, new Date()), changed, planBefore, planAfter };
}

/** `POST /api/v1/admin/subscriptions/:id/change-plan` (`billing.manage`). */
export async function changeAdminSubscriptionPlan(
  caller: AdminCaller,
  subscriptionId: string,
  input: {
    plan: PaidPlanKey;
    interval: BillingInterval;
    proration: PlanChangeProration;
    creditsAction: SupportPlanChangeCredits;
  }
) {
  const admin = requireAdminPermission(caller, "billing.manage");
  requireReason(admin);
  const sub = await loadById(subscriptionId);
  const requestId = requestIdOf(admin);
  const result = await changeSubscriptionPlanBySupport(
    sub.userId,
    { plan: input.plan, interval: input.interval, proration: input.proration, credits: input.creditsAction },
    {
      requestId,
      key: `admin-plan-change:${admin.idempotencyKey ?? requestId}`,
      actorId: admin.adminId ?? admin.userId ?? null,
    }
  );
  const after = await loadById(subscriptionId);
  await db.auditLog.create({
    data: adminAuditData(admin, "ADMIN_CHANGE_PLAN", sub.userId, {
      subscriptionId,
      fromPlan: result.from.plan,
      fromInterval: result.from.interval,
      toPlan: result.to.plan,
      toInterval: result.to.interval,
      kind: result.kind,
      proration: input.proration,
      creditsAction: typeof input.creditsAction === "object" ? "adjust" : input.creditsAction,
      creditsDelta: result.creditsDelta,
      ...(result.creditsError ? { creditsError: result.creditsError } : {}),
    }),
  });
  return {
    subscription: subscriptionView(after, new Date()),
    kind: result.kind,
    planBefore: result.planBefore,
    planAfter: result.planAfter,
    creditsDelta: result.creditsDelta,
    creditsError: result.creditsError,
    balance: result.balance,
  };
}

/** `POST /api/v1/admin/subscriptions/:id/clear-dispute { status }` (`billing.manage`). */
export async function clearAdminDispute(
  caller: AdminCaller,
  subscriptionId: string,
  input: { status: DisputeResolution }
) {
  const admin = requireAdminPermission(caller, "billing.manage");
  requireReason(admin);
  const sub = await loadById(subscriptionId);
  const result = await clearDispute(sub.userId, input.status, requestIdOf(admin));
  await db.auditLog.create({
    data: adminAuditData(admin, "ADMIN_CLEAR_DISPUTE", sub.userId, {
      subscriptionId,
      previousStatus: result.previousStatus,
      status: result.status,
      planBefore: result.planBefore,
      planAfter: result.planAfter,
    }),
  });
  const after = await loadById(subscriptionId);
  return { subscription: subscriptionView(after, new Date()), planBefore: result.planBefore, planAfter: result.planAfter };
}

/**
 * `POST /api/v1/admin/refund-approvals { subscriptionId, amountCents, note }`
 * (`billing.manage`, `ADMIN_CONSOLE.md` §6): records who approved a refund and
 * the policy check at that moment. The refund itself is issued in Creem's
 * dashboard; its `refund.created` webhook does the rest. Stored as an
 * `audit_logs` row (`ADMIN_REFUND_APPROVED`) on the person.
 */
export async function recordRefundApproval(
  caller: AdminCaller,
  input: { subscriptionId: string; amountCents: number; note: string }
) {
  const admin = requireAdminPermission(caller, "billing.manage");
  requireReason(admin);
  const sub = await loadById(input.subscriptionId);
  const refund = await refundView(sub.id);
  const row = await db.auditLog.create({
    data: adminAuditData(admin, "ADMIN_REFUND_APPROVED", sub.userId, {
      subscriptionId: sub.id,
      providerSubscriptionId: sub.providerSubscriptionId,
      amountCents: input.amountCents,
      note: input.note,
      eligible: refund.eligible,
      rule: refund.rule,
    }),
    select: { id: true, createdAt: true },
  });
  return { id: row.id, createdAt: row.createdAt.toISOString(), refund };
}
