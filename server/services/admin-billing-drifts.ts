import "server-only";
import { db } from "@/server/db/client";
import { ApiError, Errors } from "@/server/http/errors";
import { log, errInfo } from "@/server/log";
import { adminAuditData, requireAdminPermission, type AdminActor, type AdminCaller } from "@/server/admin/actor";
import { getBillingProvider } from "@/server/billing/get-provider";
import { applyBillingEvent } from "@/server/billing/handlers";
import { driftReasons, remotePlan, type RemoteSubscription } from "@/server/billing/drift";
import { BillingProviderError, type NormalizedEvent, type ProviderSubscriptionStatus } from "@/server/billing/provider";
import { runEffects } from "@/server/services/billing-webhook";
import type { Prisma } from "@/server/db/generated/client";

/**
 * Backoffice Step 5.5 — subscriptions out of step with the billing provider
 * (`ADMIN_CONSOLE.md` §23). The daily `reconcile-billing` job writes
 * `billing_drifts`; here an admin lists them (`billing.read`), re-syncs one
 * from the provider or dismisses it (`billing.manage`, with a reason).
 *
 * **Re-sync** reads the subscription from the provider now and runs the
 * state-machine transition its status matches (`applyBillingEvent()`, the
 * webhooks' own code, under the same user-row lock), as if the missed webhook
 * had arrived. It never grants credits: only `subscription.paid` does, and a
 * re-sync never sends one. A missed payment is fixed with a credit adjustment
 * (Step 5.2). DISPUTED stays DISPUTED (the state machine's rule). No
 * `billing_events` row is written: nothing came from the provider's webhooks.
 */

export const ADMIN_BILLING_DRIFTS_PAGE = 50;

/** The webhook event whose transition matches a provider status. */
const RESYNC_EVENT: Partial<Record<ProviderSubscriptionStatus, string>> = {
  active: "subscription.update",
  scheduled_cancel: "subscription.update",
  trialing: "subscription.update",
  past_due: "subscription.past_due",
  unpaid: "subscription.past_due",
  paused: "subscription.paused",
  canceled: "subscription.canceled",
  expired: "subscription.expired",
};

/** Writes change a person's plan: the backoffice must send a reason (guide A7.5). The dev-cookie path has none. */
function requireReason(admin: AdminActor) {
  if (admin.source === "token" && !admin.reason?.trim()) {
    throw Errors.badRequest("A reason is required", "reason_required");
  }
}

const driftSelect = {
  id: true,
  subscriptionId: true,
  userId: true,
  providerSubscriptionId: true,
  reasons: true,
  localStatus: true,
  localPlan: true,
  localInterval: true,
  localCancelAtPeriodEnd: true,
  localPeriodEnd: true,
  providerStatus: true,
  providerPlan: true,
  providerInterval: true,
  providerPeriodEnd: true,
  detectedAt: true,
  lastSeenAt: true,
  resolvedAt: true,
  resolution: true,
  resolvedByAdminId: true,
  resolveReason: true,
} satisfies Prisma.BillingDriftSelect;

type DriftRow = Prisma.BillingDriftGetPayload<{ select: typeof driftSelect }>;

const subSelect = {
  id: true,
  userId: true,
  status: true,
  plan: true,
  interval: true,
  cancelAtPeriodEnd: true,
  currentPeriodEnd: true,
  providerSubscriptionId: true,
  lastEventAt: true,
} satisfies Prisma.SubscriptionSelect;

type SubRow = Prisma.SubscriptionGetPayload<{ select: typeof subSelect }>;

const interval = (v: string | null) => (v === null ? null : v === "year" ? ("year" as const) : ("month" as const));

function currentView(sub: SubRow | null) {
  if (!sub) return null;
  return {
    status: sub.status,
    plan: sub.plan,
    interval: interval(sub.interval)!,
    cancelAtPeriodEnd: sub.cancelAtPeriodEnd,
    currentPeriodEnd: sub.currentPeriodEnd?.toISOString() ?? null,
    lastEventAt: sub.lastEventAt?.toISOString() ?? null,
  };
}

function driftView(d: DriftRow, sub: SubRow | null) {
  return {
    id: d.id,
    subscriptionId: d.subscriptionId,
    userId: d.userId,
    providerSubscriptionId: d.providerSubscriptionId,
    reasons: d.reasons,
    local: {
      status: d.localStatus,
      plan: d.localPlan,
      interval: interval(d.localInterval)!,
      cancelAtPeriodEnd: d.localCancelAtPeriodEnd,
      currentPeriodEnd: d.localPeriodEnd?.toISOString() ?? null,
    },
    provider: {
      /** null = the provider has no such subscription. */
      status: d.providerStatus,
      plan: d.providerPlan,
      interval: interval(d.providerInterval),
      currentPeriodEnd: d.providerPeriodEnd?.toISOString() ?? null,
    },
    /** Our subscription row as it is now (it may have changed since the job saw it). */
    current: currentView(sub),
    detectedAt: d.detectedAt.toISOString(),
    lastSeenAt: d.lastSeenAt.toISOString(),
    resolvedAt: d.resolvedAt?.toISOString() ?? null,
    resolution: (d.resolution ?? null) as "cleared" | "resynced" | "dismissed" | null,
    resolvedByAdminId: d.resolvedByAdminId,
    resolveReason: d.resolveReason,
    /** What `billing.manage` can do now; the server checks again. */
    actions: {
      resync: d.resolvedAt === null && sub !== null && sub.providerSubscriptionId === d.providerSubscriptionId,
      dismiss: d.resolvedAt === null,
    },
  };
}

// ── Read ───────────────────────────────────────────────────────────────────

/** `GET /api/v1/admin/billing-drifts?state=open|resolved&cursor&limit` (`billing.read`). Newest first. */
export async function listAdminBillingDrifts(
  caller: AdminCaller,
  query: { state?: "open" | "resolved"; cursor?: string; limit?: number } = {}
) {
  requireAdminPermission(caller, "billing.read");
  const state = query.state ?? "open";
  const take = Math.min(Math.max(query.limit ?? ADMIN_BILLING_DRIFTS_PAGE, 1), 100);
  const where: Prisma.BillingDriftWhereInput = state === "open" ? { resolvedAt: null } : { resolvedAt: { not: null } };
  if (query.cursor) {
    const at = await db.billingDrift.findFirst({ where: { id: query.cursor, ...where }, select: { id: true } });
    if (!at) throw Errors.badRequest("Unknown cursor", "invalid_cursor");
  }
  const [rows, open, resolved] = await Promise.all([
    db.billingDrift.findMany({
      where,
      orderBy: state === "open" ? [{ detectedAt: "desc" }, { id: "desc" }] : [{ resolvedAt: "desc" }, { id: "desc" }],
      take: take + 1,
      ...(query.cursor ? { cursor: { id: query.cursor }, skip: 1 } : {}),
      select: driftSelect,
    }),
    db.billingDrift.count({ where: { resolvedAt: null } }),
    db.billingDrift.count({ where: { resolvedAt: { not: null } } }),
  ]);
  const page = rows.slice(0, take);
  const subs = await db.subscription.findMany({
    where: { id: { in: [...new Set(page.map((d) => d.subscriptionId))] } },
    select: subSelect,
  });
  const byId = new Map(subs.map((s) => [s.id, s]));
  return {
    items: page.map((d) => driftView(d, byId.get(d.subscriptionId) ?? null)),
    nextCursor: rows.length > take ? page[page.length - 1]!.id : null,
    counts: { open, resolved },
  };
}

// ── Actions ────────────────────────────────────────────────────────────────

async function loadOpenDrift(driftId: string) {
  const drift = await db.billingDrift.findUnique({ where: { id: driftId }, select: driftSelect });
  if (!drift) throw Errors.notFound("Billing drift");
  if (drift.resolvedAt) throw Errors.conflict("This drift is already resolved", "drift_resolved");
  return drift;
}

/** Closes an open drift; 409 when someone (or the job) closed it meanwhile. */
async function closeDrift(
  tx: Prisma.TransactionClient,
  driftId: string,
  resolution: "resynced" | "dismissed",
  admin: AdminActor,
  reason: string | null
) {
  const closed = await tx.billingDrift.updateMany({
    where: { id: driftId, resolvedAt: null },
    data: {
      resolvedAt: new Date(),
      resolution,
      resolvedByAdminId: admin.adminId ?? admin.userId ?? null,
      resolveReason: reason?.slice(0, 500) ?? null,
    },
  });
  if (closed.count === 0) throw Errors.conflict("This drift is already resolved", "drift_resolved");
}

/**
 * `POST /api/v1/admin/billing-drifts/:id/resync` (`billing.manage`). Answers
 * the subscription before and after, and `remainingReasons` (what still
 * differs after the transition, which should be nothing); the drift is
 * closed (`resynced`) only when nothing does. 409 `subscription_replaced`
 * when the person has another subscription now (dismiss it). 409 `missing_at_provider` when
 * the provider has no such subscription (dismiss it, or cancel in Billing),
 * 409 `unknown_provider_status` for a status we can't map, 503
 * `billing_unavailable` when the provider isn't configured or doesn't answer.
 */
export async function resyncBillingDrift(caller: AdminCaller, driftId: string) {
  const admin = requireAdminPermission(caller, "billing.manage");
  requireReason(admin);
  const drift = await loadOpenDrift(driftId);
  const provider = getBillingProvider();
  if (!provider) throw billingUnavailable();
  const before = await db.subscription.findUnique({ where: { id: drift.subscriptionId }, select: subSelect });
  if (!before?.providerSubscriptionId) throw Errors.notFound("Subscription");
  if (before.providerSubscriptionId !== drift.providerSubscriptionId) {
    // The person has another subscription now: this drift is history.
    throw Errors.conflict("The person's subscription changed since this drift was found", "subscription_replaced");
  }

  let remote: RemoteSubscription | null;
  try {
    remote = await provider.getSubscription(before.providerSubscriptionId);
  } catch (e) {
    if (e instanceof BillingProviderError) {
      log.error({ admin: "billing-drift-resync", driftId, err: errInfo(e) });
      throw billingUnavailable();
    }
    throw e;
  }
  if (!remote) {
    throw Errors.conflict("The billing provider has no such subscription", "missing_at_provider");
  }
  const type = RESYNC_EVENT[remote.status];
  if (!type) throw Errors.conflict("The provider's status can't be applied", "unknown_provider_status");

  const now = new Date();
  // The webhook the provider would have sent: its current subscription, nothing else
  // (no transaction, refund or dispute), dated now so it is never "stale".
  const event: NormalizedEvent = {
    provider: provider.name,
    id: `resync:${drift.id}`,
    type,
    createdAt: now,
    object: null,
    payload: null,
    data: {
      requestId: null,
      metadataUserId: before.userId,
      metadataPlan: null,
      metadataInterval: null,
      customerId: null,
      subscription: remote,
      transaction: null,
      refund: null,
      dispute: null,
    },
  };

  const { outcome, after, remainingReasons } = await db.$transaction(
    async (tx) => {
      const result = await applyBillingEvent(tx, event, provider);
      const updated = await tx.subscription.findUnique({ where: { id: before.id }, select: subSelect });
      const remaining = updated ? driftReasons(updated, remote, provider) : ["missing_at_provider" as const];
      if (remaining.length === 0) {
        await closeDrift(tx, drift.id, "resynced", admin, admin.reason ?? null);
      } else {
        // Still out of step: keep it open with the new picture.
        const plan = remotePlan(remote, provider);
        await tx.billingDrift.update({
          where: { id: drift.id },
          data: {
            reasons: remaining,
            ...(updated
              ? {
                  localStatus: updated.status,
                  localPlan: updated.plan,
                  localInterval: updated.interval,
                  localCancelAtPeriodEnd: updated.cancelAtPeriodEnd,
                  localPeriodEnd: updated.currentPeriodEnd,
                }
              : {}),
            providerStatus: remote.status,
            providerPlan: plan?.plan ?? null,
            providerInterval: plan?.interval ?? null,
            providerPeriodEnd: remote.currentPeriodEnd,
            lastSeenAt: now,
          },
        });
      }
      await tx.auditLog.create({
        data: adminAuditData(admin, "ADMIN_RESYNC_BILLING_DRIFT", before.userId, {
          driftId: drift.id,
          subscriptionId: before.id,
          event: type,
          previousStatus: before.status,
          status: updated?.status ?? null,
          providerStatus: remote.status,
          resolved: remaining.length === 0,
        }),
      });
      return { outcome: result, after: updated, remainingReasons: remaining };
    },
    { timeout: 15_000, maxWait: 5_000 }
  );

  // Notifications and collaborator limits, as after the webhook.
  await runEffects(outcome, event, provider, { admin: "billing-drift-resync", driftId: drift.id }, { skipAlerts: true });

  return {
    driftId: drift.id,
    resolved: remainingReasons.length === 0,
    remainingReasons,
    event: type,
    applied: outcome.status === "PROCESSED",
    before: currentView(before)!,
    after: currentView(after),
  };
}

/** `POST /api/v1/admin/billing-drifts/:id/dismiss { reason }` (`billing.manage`): nothing changes but the drift. */
export async function dismissBillingDrift(caller: AdminCaller, driftId: string, input: { reason: string }) {
  const admin = requireAdminPermission(caller, "billing.manage");
  const drift = await loadOpenDrift(driftId);
  await db.$transaction(async (tx) => {
    await closeDrift(tx, drift.id, "dismissed", admin, input.reason);
    await tx.auditLog.create({
      data: adminAuditData(admin, "ADMIN_DISMISS_BILLING_DRIFT", drift.userId, {
        driftId: drift.id,
        subscriptionId: drift.subscriptionId,
        reason: input.reason,
      }),
    });
  });
  return { driftId: drift.id, resolution: "dismissed" as const };
}

function billingUnavailable() {
  return new ApiError(503, "billing_unavailable", "The billing provider isn't available");
}
